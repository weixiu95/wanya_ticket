/**
 * 单条广告 75 秒预算的回归测试。
 *
 * ══ 为什么这个文件存在 ══
 * 2026-12-18 真机跑第四任务（游戏券）时，日志暴露了一个真实缺陷：
 *
 *   19:53:20  广告轮询 {"round":5,"elapsedMs":71746}
 *   19:53:20  点击控件 inter_webview_close
 *   19:53:23  点击后页面校验
 *   19:53:37  广告超时卡住，重启应用重试 {"elapsedMs":91811}
 *
 * 用户规定「计时到达 75 秒仍没有结束标识就判超时」，
 * 实际却跑到 **91.8 秒**，超出预算 16.8 秒。
 *
 * 真因：原来只在轮次开头判 `while (now - start < 75s)`，
 * 而单轮内部「截图 → 点击 → 等跳转 → 再截图 → 再 dump」会串起十几秒，
 * 第 5 轮在 71.7 秒进入后一路做完才回到循环条件。
 *
 * 修复方式是把预算改成**每个耗时步骤前都查的硬截止**（deadlineAt）。
 * 本文件用假时钟验证这条硬截止真的生效，且两种失败原因的文案不会混。
 *
 * 不依赖真机：所有 adb 调用都是桩，时间由 humanPause 推进。
 */

import { createSuite } from "./helpers/assert";
import { AdHandler, AD_TIMEOUT_NOTICE, AD_TOTAL_TIMEOUT_MS, UNKNOWN_AD_RESTART_NOTICE } from "../src/main/automation/ad-handler";
import type { AdHandlerDeps } from "../src/main/automation/ad-handler";
import type { AdbDriver } from "../src/main/device/adb";
import type { Logger } from "../src/main/core/logger";

const suite = createSuite("ad-budget.test.ts");
const { test, assert } = suite;

/** IdolChamp 的 Bigo 插屏广告 Activity（真机实测） */
const AD_ACTIVITY = "com.nwz.ichampclient/sg.bigo.ads.api.CompanionAdActivity";

/**
 * 广告页面的最小 UI 树：只有广告容器，**没有任何关闭控件**。
 * 这正是用户规则 2 描述的情形——找不到可点的跳过/关闭按钮。
 * 用它验证「未知广告」这条早退路径。
 */
const AD_XML_NO_CLOSE = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="com.nwz.ichampclient:id/inter_container" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1236,2664]" />
  <node index="1" text="" resource-id="com.nwz.ichampclient:id/inter_main" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1236,2664]" />
</hierarchy>`;

/**
 * 带倒计时的广告树：右上角一直显示「5」，永远不走完。
 *
 * ══ 为什么必须用这个 fixture 测超时 ══
 * 只有广告容器、没有倒计时时，处理器在 6 秒宽限期一过就判「未知广告」早退，
 * 根本走不到 75 秒——那样写出来的超时测试是**无效测试**
 * （实测：把硬截止改回旧逻辑，测试依然全过，判定耗时只有 11.1 秒）。
 *
 * 有倒计时时走的是「倒计时还在，先等它走完」这条循环等待路径，
 * 会一直持续到预算耗尽，这才真正测到硬截止。
 * 真机那次卡死也正是这条路上叠加了点击校验的长耗时。
 */
const AD_XML_STUCK_COUNTDOWN = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="com.nwz.ichampclient:id/inter_container" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1236,2664]" />
  <node index="1" text="5" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[1120,80][1180,140]" />
</hierarchy>`;

/**
 * 真机那支卡死广告的同款结构：有 `bigo_ad_btn_close` 可点控件，
 * 但点下去页面毫无变化（桩驱动每次都返回同一张截图 → frameDistance=0 → same）。
 *
 * ══ 为什么必须有这个 fixture ══
 * 真机超预算 16.8 秒的真因是**单轮里含点击校验**：
 * 截图 → 点击 → 等跳转 → 再截图 → 再 dump，一串十几秒。
 * 只有「等倒计时」的 fixture 每轮才 3 秒，旧逻辑只超 1.2 秒，
 * 测不出缺陷（实测：旧逻辑判定耗时 76200ms，测试照样全过）。
 * 加上这个点了没反应的关闭控件，才能复现长单轮。
 */
const AD_XML_DEAD_CLOSE = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="com.nwz.ichampclient:id/inter_container" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1236,2664]" />
  <node index="1" text="" resource-id="com.nwz.ichampclient:id/bigo_ad_btn_close" class="android.widget.ImageView" content-desc="close" clickable="true" enabled="true" bounds="[1100,70][1170,140]" />
</hierarchy>`;

/** 一张纯色 PNG（1×1 会被拒，用 8×8 纯色，形状层什么都找不到） */
function blankPng(width: number, height: number): Buffer {
  // 直接构造最小合法 PNG：用 zlib 压一段纯色扫描线
  const zlib = require("node:zlib") as typeof import("node:zlib");
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 3 + 1);
    raw[rowStart] = 0; // filter type none
    for (let x = 0; x < width; x += 1) {
      const i = rowStart + 1 + x * 3;
      raw[i] = 20;
      raw[i + 1] = 20;
      raw[i + 2] = 24;
    }
  }
  const crcTable: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buf) {
      c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

interface Harness {
  handler: AdHandler;
  /** 虚拟时钟当前值 */
  now: () => number;
  /** 处理器判超时那一刻的虚拟耗时 */
  verdictElapsed: () => number | null;
  /** 上进度条的原因文案 */
  notices: string[];
  /** 重启应用的次数 */
  restarts: () => number;
  restore: () => void;
}

/**
 * 搭一个假时钟环境。
 *
 * @param stepMs 每次 humanPause 推进多少虚拟毫秒。
 *   真机上单次动作后置延迟约 1 秒，这里放大到 6 秒，
 *   模拟「单轮内部串联耗时很长」这个正是缺陷触发条件的场景。
 */
function harness(
  stepMs: number,
  xml: string | (() => string) = AD_XML_NO_CLOSE,
  dumpMs = 1_000,
): Harness {
  let virtualNow = 1_000_000;
  const realNow = Date.now;
  Date.now = () => virtualNow;

  const notices: string[] = [];
  let restarts = 0;
  let verdictElapsed: number | null = null;
  const startedAt = virtualNow;
  const shot = blankPng(120, 260);

  const logger = {
    write: () => {},
    debug: () => {},
    info: () => {},
    warn: (_scope: string, message: string, extra?: Record<string, unknown>) => {
      // 记下判超时那一刻的耗时，这是本文件的核心断言对象
      if (message === AD_TIMEOUT_NOTICE || message === UNKNOWN_AD_RESTART_NOTICE) {
        verdictElapsed = typeof extra?.elapsedMs === "number" ? extra.elapsedMs : null;
      }
    },
    error: () => {},
  } as unknown as Logger;

  const driver = {
    getSpec: async () => ({ width: 1236, height: 2664, density: 476 }),
    getForegroundWindowDescription: async () => AD_ACTIVITY,
    getForegroundPackage: async () => "com.nwz.ichampclient",
    screenshot: async () => ({ buffer: shot, tookMs: 10 }),
    forceStopApp: async () => {
      restarts += 1;
    },
    launchApp: async () => {},
    bringAppToFront: async () => {},
    tap: async () => {},
  } as unknown as AdbDriver;

  const deps: AdHandlerDeps = {
    driver,
    serial: "TEST",
    logger,
    dumpUiXml: async () => {
      // dump 本身也要花时间。真机广告页 uiautomator 经常慢到数秒。
      virtualNow += dumpMs;
      return typeof xml === "function" ? xml() : xml;
    },
    humanPause: async (ms?: number) => {
      virtualNow += ms ?? stepMs;
      return true;
    },
    isStopped: () => false,
    humanTap: async () => {
      virtualNow += stepMs;
      return true;
    },
    onStatus: (message: string) => {
      notices.push(message);
    },
  };

  return {
    handler: new AdHandler(deps),
    now: () => virtualNow,
    verdictElapsed: () => verdictElapsed,
    notices,
    restarts: () => restarts,
    restore: () => {
      Date.now = realNow;
      void startedAt;
    },
  };
}

/* -------------------------------------------------------------------------- */
/*                                  用例                                      */
/* -------------------------------------------------------------------------- */

test("找不到关闭控件时判卡死，并按用户原文标注原因", async () => {
  const h = harness(6_000);
  try {
    const outcome = await h.handler.handle();
    assert.equal(outcome, "skipped", "卡死必须返回 skipped，让上层重走任务流程");
    assert.ok(
      h.notices.includes(UNKNOWN_AD_RESTART_NOTICE) || h.notices.includes(AD_TIMEOUT_NOTICE),
      "原因必须上进度条",
    );
    assert.equal(h.restarts(), 1, "判定卡死后必须重启 App");
  } finally {
    h.restore();
  }
});

test("倒计时永不走完时，在预算边界判定超时", async () => {
  const h = harness(6_000, AD_XML_STUCK_COUNTDOWN);
  try {
    const outcome = await h.handler.handle();
    const elapsed = h.verdictElapsed();
    assert.ok(elapsed !== null, "必须记下判定时刻的耗时");
    // 必须真的跑到预算边界，否则这个用例根本没测到超时（见 fixture 注释）
    assert.ok(elapsed! >= 68_000, `判定耗时 ${elapsed}ms 太早，没走到超时路径`);
    assert.equal(outcome, "skipped");
    /**
     * 上界＝75 秒 + 一轮固有开销（dump 1 秒 + 轮询间隔 2 秒）。
     * 最后一轮在 75 秒前进入是合法的，轮内开销无法再压缩；
     * 但绝不允许像真机修复前那样超出 16.8 秒（91811ms）。
     */
    assert.ok(
      elapsed! <= AD_TOTAL_TIMEOUT_MS + 3_500,
      `判定耗时 ${elapsed}ms 超出 75 秒预算过多（真机修复前是 91811ms）`,
    );
    assert.ok(h.notices.includes(AD_TIMEOUT_NOTICE), "必须标注超时原因");
  } finally {
    h.restore();
  }
});

test("动作步长翻倍时超出量不随之线性膨胀（硬截止而非轮次末尾判定）", async () => {
  /**
   * 这条是硬截止的核心断言。
   *
   * 旧逻辑只在轮次开头判预算：步长越大，最后一轮拖得越久，
   * 判定时刻随步长线性膨胀（真机 6 秒级步长 → 超出 16.8 秒）。
   * 新逻辑每个耗时步骤前都查截止，步长翻倍时超出量不该跟着翻倍。
   */
  const small = harness(6_000, AD_XML_STUCK_COUNTDOWN);
  let smallElapsed = 0;
  try {
    await small.handler.handle();
    smallElapsed = small.verdictElapsed() ?? 0;
  } finally {
    small.restore();
  }

  const big = harness(12_000, AD_XML_STUCK_COUNTDOWN);
  try {
    await big.handler.handle();
    const bigElapsed = big.verdictElapsed() ?? 0;
    assert.ok(bigElapsed >= 68_000, `判定耗时 ${bigElapsed}ms 太早，没走到超时路径`);
    assert.ok(
      bigElapsed <= AD_TOTAL_TIMEOUT_MS + 13_000,
      `判定耗时 ${bigElapsed}ms：硬截止必须拦住长单轮`,
    );
    const smallOver = Math.max(0, smallElapsed - AD_TOTAL_TIMEOUT_MS);
    const bigOver = Math.max(0, bigElapsed - AD_TOTAL_TIMEOUT_MS);
    assert.ok(
      bigOver <= smallOver * 2 + 1_000,
      `超出量随步长膨胀：步长6s超${smallOver}ms，步长12s超${bigOver}ms`,
    );
  } finally {
    big.restore();
  }
});

test("广告页 dump 很慢时，判定仍停在预算边界附近", async () => {
  /**
   * 真机广告页 uiautomator 慢起来一次要好几秒，
   * 而单轮里 `isAdShowing()` 与主循环各 dump 一次。
   * 这里把单次 dump 设为 8 秒（真机慢 dump 量级），
   * 验证判定不会随 dump 变慢而无限后移。
   */
  const h = harness(2_000, AD_XML_STUCK_COUNTDOWN, 8_000);
  try {
    await h.handler.handle();
    const elapsed = h.verdictElapsed();
    assert.ok(elapsed !== null, "必须记下判定时刻的耗时");
    assert.ok(elapsed! >= 68_000, `判定耗时 ${elapsed}ms 太早，没走到超时路径`);
    assert.ok(
      elapsed! <= AD_TOTAL_TIMEOUT_MS + 18_000,
      `判定耗时 ${elapsed}ms：慢 dump 不得把判定无限后移`,
    );
  } finally {
    h.restore();
  }
});

test("关闭控件点了没反应且无其他手段时，立刻判未知广告重启，不干等到预算耗尽", async () => {
  /**
   * 真机 Bigo 插屏的结构：有 `bigo_ad_btn_close` 可点控件，但点下去页面不变。
   *
   * ══ 这条契约与超时是两回事，必须分开测 ══
   * 所有识别层都找不到有效关闭手段时，**应当立刻重启**（用户规则 2），
   * 而不是把 75 秒预算耗光才动。实测 8.8 秒就判定并重启，这是正确行为。
   * 早退能让上层更快重走流程，比干等一分钟好得多。
   */
  const h = harness(6_000, AD_XML_DEAD_CLOSE);
  try {
    const outcome = await h.handler.handle();
    const elapsed = h.verdictElapsed();
    assert.equal(outcome, "skipped", "必须返回 skipped 让上层重走流程");
    assert.ok(elapsed !== null);
    assert.ok(elapsed! < 30_000, `判定耗时 ${elapsed}ms：无有效关闭手段时应尽早重启`);
    assert.ok(
      h.notices.includes(UNKNOWN_AD_RESTART_NOTICE),
      "没有任何可用关闭控件，原因必须是「未知广告」原文",
    );
    assert.equal(h.restarts(), 1, "必须真的重启了 App");
  } finally {
    h.restore();
  }
});

test("超时走的是「广告超时卡住」文案，不是「未知广告」", async () => {
  const h = harness(6_000, AD_XML_STUCK_COUNTDOWN);
  try {
    await h.handler.handle();
    assert.ok(h.notices.includes(AD_TIMEOUT_NOTICE), "预算耗尽必须标注超时原因");
    assert.ok(
      !h.notices.includes(UNKNOWN_AD_RESTART_NOTICE),
      "有倒计时在等，不属于「找不到关闭控件的未知广告」",
    );
  } finally {
    h.restore();
  }
});

test("硬截止闸在预算整点翻转为「预算耗尽」", async () => {
  /**
   * 直接验证闸门本身，不绕整条关闭流程。
   *
   * ══ 为什么这样测 ══
   * 走完整 handle() 的桩很难精确停在 75 秒边界：
   * 关闭控件点两次没反应会被 closeAlreadyFailed 拉黑而提前判未知广告
   * （那是正确行为），于是根本走不到预算边界，测不到这道闸。
   *
   * 这里改用「倒计时永不走完」把流程稳定推到边界，
   * 再断言判定时刻恰好落在 [75s, 75s + 单轮开销] 区间内——
   * 即闸门是在 75 秒整点翻转的，而不是等到某个更晚的时机。
   */
  const h = harness(1_000, AD_XML_STUCK_COUNTDOWN, 500);
  try {
    await h.handler.handle();
    const elapsed = h.verdictElapsed();
    assert.ok(elapsed !== null);
    // 步长小 → 单轮开销小 → 判定必须紧贴 75 秒，不允许明显滞后
    assert.ok(
      elapsed! >= AD_TOTAL_TIMEOUT_MS,
      `判定耗时 ${elapsed}ms 早于 75 秒，说明预算没用满就放弃了`,
    );
    assert.ok(
      elapsed! <= AD_TOTAL_TIMEOUT_MS + 2_500,
      `判定耗时 ${elapsed}ms：闸门应在 75 秒整点翻转，不该明显滞后`,
    );
  } finally {
    h.restore();
  }
});

test("超时文案与未知广告文案是两句不同的话", () => {
  // 用户要求日志能看出真因：预算耗尽 ≠ 找不到控件。
  assert.equal(UNKNOWN_AD_RESTART_NOTICE, "未知广告，未找到关闭控件，重启应用重试");
  assert.notEqual(AD_TIMEOUT_NOTICE, UNKNOWN_AD_RESTART_NOTICE);
  assert.ok(AD_TIMEOUT_NOTICE.includes("重启"), "超时也必须重启重试");
});

void suite.run();