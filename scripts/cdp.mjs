/**
 * CDP 客户端（极简版）。
 *
 * 用途：通过 Chrome DevTools Protocol 直接操作 Electron 页面 DOM，
 * 用于自动化 UI 测试。相比像素级鼠标点击，CDP 的优势是：
 *
 * 1. 精确命中元素（按选择器/文本），不依赖坐标
 * 2. 可读取元素的状态（是否可见、是否禁用、文本内容）
 * 3. 可等待条件满足，而不是固定 sleep
 * 4. 不受窗口遮挡、缩放、多显示器影响
 *
 * 实现要点：
 * - Node 22 内置 WebSocket，无需第三方库
 * - CDP 消息是 JSON，需要按 id 匹配响应
 * - 页面上下文用 Runtime.evaluate 执行 JS
 *
 * 用法：
 *   node scripts/cdp.mjs <command> [args...]
 *
 * 命令：
 *   list                      列出可调试页面
 *   eval "<js>"               在页面执行表达式并返回结果
 *   click "<selector>"        点击匹配的元素
 *   clickText "<文本>"        点击文本匹配的元素
 *   text                      读取页面所有可见文本
 *   wait "<selector>" [ms]    等待元素出现
 *   screenshot <path>         截图保存
 */

/* -------------------------------------------------------------------------- */
/*                                  CDP 通信                                   */
/* -------------------------------------------------------------------------- */

/** CDP 调试端口 */
const CDP_PORT = 9222;

/**
 * 获取可调试的页面列表。
 * Electron 会暴露多个 target，需要挑出 type === "page" 的那个。
 */
async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  const targets = await res.json();
  return targets.filter((t) => t.type === "page");
}

/**
 * 建立到指定页面的 CDP 连接。
 *
 * @param {string} wsUrl WebSocket 调试地址
 * @returns 带 send 方法的连接对象
 */
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();

    ws.addEventListener("open", () => {
      resolve({
        /**
         * 发送 CDP 命令并等待响应。
         * @param {string} method CDP 方法名
         * @param {object} params 参数
         */
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const id = nextId++;
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));

            // 单条命令 30 秒超时，避免永久挂起
            setTimeout(() => {
              if (pending.has(id)) {
                pending.delete(id);
                rej(new Error(`CDP 命令超时: ${method}`));
              }
            }, 30_000);
          });
        },
        close() {
          ws.close();
        },
      });
    });

    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          rej(new Error(msg.error.message ?? JSON.stringify(msg.error)));
        } else {
          res(msg.result);
        }
      }
    });

    ws.addEventListener("error", () => reject(new Error("WebSocket 连接失败")));
  });
}

/**
 * 在页面执行 JS 表达式。
 *
 * @param conn CDP 连接
 * @param expression 要执行的表达式
 * @param awaitPromise 是否等待 Promise（页面里有异步操作时需要）
 */
async function evaluate(conn, expression, awaitPromise = true) {
  const result = await conn.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise,
    // 用户手势标记：部分元素需要它才能触发点击
    userGesture: true,
  });

  if (result.exceptionDetails) {
    const desc = result.exceptionDetails.exception?.description ??
      result.exceptionDetails.text ?? "页面执行异常";
    throw new Error(desc);
  }

  return result.result?.value;
}

/* -------------------------------------------------------------------------- */
/*                                  页面操作                                   */
/* -------------------------------------------------------------------------- */

/**
 * 点击匹配 CSS 选择器的元素。
 *
 * 用 page 内的 element.click() 而不是坐标点击：
 * 前者直接触发 DOM 事件，不受遮挡影响，也不会点偏。
 */
async function clickSelector(conn, selector) {
  const result = await evaluate(
    conn,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok: false, reason: "未找到元素" };
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return { ok: false, reason: "元素不可见" };
      el.click();
      return { ok: true, text: (el.textContent || "").trim().slice(0, 40) };
    })()`,
  );

  if (!result.ok) {
    throw new Error(`点击失败: ${result.reason} (${selector})`);
  }
  return result;
}

/**
 * 点击文本内容匹配的元素。
 *
 * 遍历所有 button / [role=button] / a，找第一个包含指定文本的。
 * 这比选择器更贴近「用户看到什么点什么」的直觉。
 */
async function clickByText(conn, text) {
  const result = await evaluate(
    conn,
    `(() => {
      const target = ${JSON.stringify(text)};
      const candidates = [...document.querySelectorAll('button, [role="button"], a, .app-tile, .chip-button')];
      const el = candidates.find(n => (n.textContent || "").includes(target));
      if (!el) return { ok: false, reason: "未找到含该文本的可点击元素", count: candidates.length };
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return { ok: false, reason: "元素不可见" };
      el.click();
      return { ok: true, text: (el.textContent || "").trim().slice(0, 40) };
    })()`,
  );

  if (!result.ok) {
    throw new Error(`按文本点击失败: ${result.reason} (查找 "${text}")`);
  }
  return result;
}

/**
 * 读取页面所有可见文本。
 * 用于确认当前在哪个页面、有哪些可点目标。
 */
async function readText(conn) {
  return evaluate(
    conn,
    `(() => {
      const out = [];
      // 标题
      document.querySelectorAll('h1,h2,h3,h4,.hero-title,.hero-tagline').forEach(n => {
        const t = (n.textContent || "").trim();
        if (t) out.push("[标题] " + t);
      });
      // 按钮
      document.querySelectorAll('button').forEach(n => {
        const t = (n.textContent || "").trim();
        const r = n.getBoundingClientRect();
        if (t && r.width > 0) out.push("[按钮] " + t + (n.disabled ? " (禁用)" : ""));
      });
      // 卡片标题
      document.querySelectorAll('.card-title,.modal-title,.badge').forEach(n => {
        const t = (n.textContent || "").trim();
        if (t) out.push("[" + (n.className.split(" ")[0] || "元素") + "] " + t);
      });
      return out;
    })()`,
  );
}

/**
 * 等待元素出现。
 * @returns 找到的元素信息
 */
async function waitFor(conn, selector, timeoutMs = 10_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const found = await evaluate(
      conn,
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { visible: r.width > 0 && r.height > 0, text: (el.textContent || "").trim().slice(0, 60) };
      })()`,
    );
    if (found?.visible) {
      return found;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`等待超时: ${selector}`);
}

/* -------------------------------------------------------------------------- */
/*                                  命令分发                                   */
/* -------------------------------------------------------------------------- */

/** 建立到第一个页面的连接 */
async function connectToPage() {
  const targets = await listTargets();
  if (targets.length === 0) {
    throw new Error("没有可调试的页面。请确认 Electron 是用 --remote-debugging-port=9222 启动的");
  }
  const page = targets[0];
  return { conn: await connect(page.webSocketDebuggerUrl), page };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);

  if (!command || command === "list") {
    const targets = await listTargets();
    console.log(`可调试页面 ${targets.length} 个:`);
    for (const t of targets) {
      console.log(`  [${t.type}] ${t.title} — ${t.url}`);
    }
    return;
  }

  const { conn, page } = await connectToPage();
  console.log(`已连接: ${page.title}`);

  try {
    switch (command) {
      case "eval": {
        const result = await evaluate(conn, args[0] ?? "");
        console.log(JSON.stringify(result, null, 2));
        break;
      }

      case "text": {
        const lines = await readText(conn);
        console.log(`\n页面内容 (${lines.length} 项):`);
        for (const line of lines) {
          console.log("  " + line);
        }
        break;
      }

      case "click": {
        const r = await clickSelector(conn, args[0] ?? "");
        console.log(`✓ 已点击: "${r.text}"`);
        break;
      }

      case "clickText": {
        const r = await clickByText(conn, args[0] ?? "");
        console.log(`✓ 已点击: "${r.text}"`);
        break;
      }

      case "wait": {
        const ms = args[1] ? Number(args[1]) : 10_000;
        const r = await waitFor(conn, args[0] ?? "", ms);
        console.log(`✓ 元素已出现: "${r.text}"`);
        break;
      }

      case "screenshot": {
        const shot = await conn.send("Page.captureScreenshot", { format: "png" });
        const { writeFileSync } = await import("node:fs");
        writeFileSync(args[0] ?? "screenshot.png", Buffer.from(shot.data, "base64"));
        console.log(`✓ 截图已保存: ${args[0] ?? "screenshot.png"}`);
        break;
      }

      default:
        console.error(`未知命令: ${command}`);
        console.error("可用: list / eval / text / click / clickText / wait / screenshot");
        process.exitCode = 1;
    }
  } finally {
    conn.close();
  }
}

main()
  .then(() => {
    // WebSocket 关闭后 Node 仍可能因句柄未释放而挂住，
    // 显式退出，避免每条命令都白等 30 秒超时
    process.exit(0);
  })
  .catch((err) => {
    console.error(`[FAIL] ${err.message}`);
    process.exit(1);
  });
