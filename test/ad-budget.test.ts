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
import { AdHandler, AD_TIMEOUT_NOTICE, AD_TOTAL_TIMEOUT_MS, UNKNOWN_AD_RESTART_NOTICE, blacklistRadiusFor } from "../src/main/automation/ad-handler";
import type { AdHandlerDeps } from "../src/main/automation/ad-handler";
import { findInstallPill, findPlayCapsule } from "../src/main/automation/play-badge";
import type { AdbDriver } from "../src/main/device/adb";
import type { Logger } from "../src/main/core/logger";
import { encodePngRgba } from "../src/main/automation/image-util";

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
/**
 * 「倒计时永不走完」fixture。
 *
 * 必须返回**每轮递减且始终 >0** 的数字：
 * 真机上正在走秒的倒计时就是这种形态。若固定同一个数字或写 "0"，
 * 会被 DOM 层的 0 值闸/复读闸判定为「已结束」（2026-12-23 ShopBack
 * 修复新增），直接落入唤醒路径，测不到「等倒计时等到预算耗尽」。
 * 工厂函数每次调用重置秒数，测试之间互不影响。
 */
function stuckCountdownXml(): () => string {
  let seconds = 90;
  return () => {
    const shown = Math.max(1, seconds);
    seconds -= 1;
    return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="com.nwz.ichampclient:id/inter_container" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1236,2664]" />
  <node index="1" text="${shown}" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[1120,80][1180,140]" />
</hierarchy>`;
  };
}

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
function blankPng(width: number, height: number, shade = 20): Buffer {
  // 直接构造最小合法 PNG：用 zlib 压一段纯色扫描线
  const zlib = require("node:zlib") as typeof import("node:zlib");
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 3 + 1);
    raw[rowStart] = 0; // filter type none
    for (let x = 0; x < width; x += 1) {
      const i = rowStart + 1 + x * 3;
      raw[i] = shade;
      raw[i + 1] = shade;
      raw[i + 2] = shade + 4;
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
  /** 按返回键的次数 */
  backs: () => number;
  /** bringAppToFront 拉回应用的次数 */
  brings: () => number;
  /** 每次按返回键那一刻已发生的点击数（验证「盲点 2 次后才按返回」这类顺序） */
  backTapSnapshots: number[];
  /** 所有原生 tap 的坐标（按点击顺序） */
  taps: Array<{ x: number; y: number }>;
  /** 记到的 info 日志（scope, message, extra） */
  infos: Array<{ message: string; extra?: Record<string, unknown> }>;
  /** 记到的 warn 日志 */
  warns: Array<{ message: string; extra?: Record<string, unknown> }>;
  restore: () => void;
}

interface HarnessOpts {
  /** 入口层视觉确认进入广告（Bug4 双保险闸的开关） */
  adEnteredByVision?: boolean;
  /** 第 3 层视觉模型桩 */
  aiLook?: AdHandlerDeps["aiLook"];
  /** 按过返回键之后，前台变成这个样子（验证「返回键奏效不重启」）。
   *  pkg：返回键后前台包名（默认宿主包；填 com.hihonor.appmarket
   *  即可复现 12-28「返回键落回应用市场」场景）。
   *  bringFails：true = bringAppToFront 拉不动，前台仍停在外部包。 */
  afterBack?: { desc: string; xml: string; pkg?: string; bringFails?: boolean; keepDesc?: boolean };
  /** 前台窗口描述（默认广告 Activity；换成应用页面即可测「不在广告」路径） */
  window?: string;
  /** 前台包名（默认宿主包；填 com.heytap.browser 即测「点偏跳出后谎报结束」闸） */
  foregroundPkg?: string;
  /** 每次 tap 落点回调（供用例按「点过箭头后画面换段」联动截图桩） */
  onTap?: (x: number, y: number) => void;
  /** 按返回键那一刻回调（供用例把「返回键后的画面」切换成指定截图） */
  onBack?: () => void;
}

/**
 * 搭一个假时钟环境。
 *
 * @param stepMs 每次 humanPause 推进多少虚拟毫秒。
 *   真机上单次动作后置延迟约 1 秒，这里放大到 6 秒，
 *   模拟「单轮内部串联耗时很长」这个正是缺陷触发条件的场景。
 * @param shot 单张 = 全程静止；函数 = 按截图调用序号返回不同画面
 *   （`i => i % 2 ? b : a` 即「画面在动」，frameDistance 自然 ≥2）。
 * @param opts adEnteredByVision / aiLook / afterBack 桩开关。
 */
function harness(
  stepMs: number,
  xml: string | ((now: number) => string) = AD_XML_NO_CLOSE,
  dumpMs = 1_000,
  shot: Buffer | ((grabIndex: number) => Buffer) = blankPng(120, 260),
  opts: HarnessOpts = {},
): Harness {
  let virtualNow = 1_000_000;
  const realNow = Date.now;
  Date.now = () => virtualNow;

  const notices: string[] = [];
  const infos: Array<{ message: string; extra?: Record<string, unknown> }> = [];
  const warns: Array<{ message: string; extra?: Record<string, unknown> }> = [];
  const taps: Array<{ x: number; y: number }> = [];
  const backTapSnapshots: number[] = [];
  let restarts = 0;
  let backs = 0;
  let brings = 0;
  let broughtBack = false;
  let shotIndex = 0;
  let verdictElapsed: number | null = null;
  const startedAt = virtualNow;

  const logger = {
    write: () => {},
    debug: () => {},
    info: (_scope: string, message: string, extra?: Record<string, unknown>) => {
      infos.push({ message, extra });
    },
    warn: (_scope: string, message: string, extra?: Record<string, unknown>) => {
      warns.push({ message, extra });
      // 记下判超时那一刻的耗时，这是本文件的核心断言对象
      if (message === AD_TIMEOUT_NOTICE || message === UNKNOWN_AD_RESTART_NOTICE) {
        verdictElapsed = typeof extra?.elapsedMs === "number" ? extra.elapsedMs : null;
      }
    },
    error: () => {},
  } as unknown as Logger;

  const driver = {
    getSpec: async () => ({ width: 1236, height: 2664, density: 476 }),
    getForegroundWindowDescription: async () => {
      if (backs > 0 && opts.afterBack) {
        /**
         * 拉回成功时前台窗口描述会随包名一起切回宿主（真机行为：
         * bringAppToFront 生效后 dumpsys 的 mCurrentFocus 就是宿主页面）；
         * bringFails = 外部应用赖着不走，描述停在原值。
         */
        if (opts.afterBack.pkg && broughtBack) {
          /** keepDesc = 拉回后窗口描述仍停在外部页面（真机上的滞后/假成功） */
          return opts.afterBack.keepDesc ? opts.afterBack.desc : HOST_DESC;
        }
        return opts.afterBack.desc;
      }
      return opts.window ?? AD_ACTIVITY;
    },
    getForegroundPackage: async () =>
      backs > 0 && opts.afterBack?.pkg && !broughtBack
        ? opts.afterBack.pkg
        : opts.foregroundPkg ?? "com.nwz.ichampclient",
    screenshot: async () => ({
      buffer: typeof shot === "function" ? shot(shotIndex++) : shot,
      tookMs: 10,
    }),
    forceStopApp: async () => {
      restarts += 1;
    },
    launchApp: async () => {},
    bringAppToFront: async () => {
      brings += 1;
      // bringFails = 拉回无效（真机上应用市场赖在前台不走），
      // 前台包名保持外部值
      broughtBack = opts.afterBack?.bringFails !== true;
    },
    tap: async (_serial: string, x: number, y: number) => {
      taps.push({ x, y });
      opts.onTap?.(x, y);
    },
    back: async () => {
      backs += 1;
      backTapSnapshots.push(taps.length);
    },
  } as unknown as AdbDriver;

  const deps: AdHandlerDeps = {
    driver,
    serial: "TEST",
    logger,
    dumpUiXml: async () => {
      // dump 本身也要花时间。真机广告页 uiautomator 经常慢到数秒。
      virtualNow += dumpMs;
      if (backs > 0 && opts.afterBack) {
        return opts.afterBack.xml;
      }
      return typeof xml === "function" ? xml(virtualNow) : xml;
    },
    humanPause: async (ms?: number) => {
      virtualNow += ms ?? stepMs;
      return true;
    },
    isStopped: () => false,
    humanTap: async (x: number, y: number) => {
      virtualNow += stepMs;
      taps.push({ x, y });
      return true;
    },
    onStatus: (message: string) => {
      notices.push(message);
    },
    ...(opts.adEnteredByVision ? { adEnteredByVision: true } : {}),
    ...(opts.aiLook ? { aiLook: opts.aiLook } : {}),
  };

  return {
    handler: new AdHandler(deps),
    now: () => virtualNow,
    verdictElapsed: () => verdictElapsed,
    notices,
    restarts: () => restarts,
    backs: () => backs,
    brings: () => brings,
    backTapSnapshots,
    taps,
    infos,
    warns,
    restore: () => {
      Date.now = realNow;
      void startedAt;
    },
  };
}

/**
 * 画一张「右上角有圆框关闭叉」的假广告截图（240×520）。
 *
 * 样式复刻用户 2026-12-24 截图：白色圆角框里一个 X。真机实测
 * 这种样式模板层 miss、形状层 0.98 命中——正是「唤醒循环每轮
 * 抢跑、形状层饿死」场景的最小复现（tmp/try-wake3.ts 验证）。
 */
function crossShot(): Buffer {
  const W = 240;
  const H = 520;
  const data = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i += 1) {
    data[i * 4] = 20;
    data[i * 4 + 1] = 20;
    data[i * 4 + 2] = 24;
    data[i * 4 + 3] = 255;
  }
  const put = (x: number, y: number): void => {
    const i = (y * W + x) * 4;
    data[i] = 255;
    data[i + 1] = 255;
    data[i + 2] = 255;
  };
  const cx = 200;
  const cy = 60;
  const r = 16;
  for (let a = 0; a < 6.28; a += 0.02) {
    const x = Math.round(cx + Math.cos(a) * r);
    const y = Math.round(cy + Math.sin(a) * r);
    put(x, y);
    put(x + 1, y);
  }
  for (let d = -9; d <= 9; d += 1) {
    put(cx + d, cy + d);
    put(cx + d, cy + d + 1);
    put(cx + d, cy - d);
    put(cx + d, cy - d + 1);
  }
  return encodePngRgba({ width: W, height: H, data });
}

/* -------------------------------------------------------------------------- */
/*                                  用例                                      */
/* -------------------------------------------------------------------------- */

/** 宿主 App 的普通页面：Activity 不命中广告名单、控件树没有广告特征 */
const HOST_DESC = "com.nwz.ichampclient/.MainActivity";
const HOST_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="今日任务" resource-id="com.nwz.ichampclient:id/tv_join" class="android.widget.TextView" content-desc="" clickable="true" enabled="true" bounds="[100,200][400,260]" />
</hierarchy>`;

/** Google Play 安装浮层：有「安装」按钮 + interested 文案，关闭叉不在节点里 */
const SHEET_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="com.android.vending:id/container" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,300][1236,2664]" />
  <node index="1" text="Install" resource-id="com.android.vending:id/install_button" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[500,2400][740,2500]" />
  <node index="2" text="" resource-id="" class="android.widget.TextView" content-desc="You'll be interested in this app" clickable="false" enabled="true" bounds="[60,500][900,560]" />
</hierarchy>`;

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
  const h = harness(6_000, stuckCountdownXml());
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
  const small = harness(6_000, stuckCountdownXml());
  let smallElapsed = 0;
  try {
    await small.handler.handle();
    smallElapsed = small.verdictElapsed() ?? 0;
  } finally {
    small.restore();
  }

  const big = harness(12_000, stuckCountdownXml());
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
  const h = harness(2_000, stuckCountdownXml(), 8_000);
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

test("关闭控件点了没反应且无其他手段时，等到 45 秒仍无入口才判未知广告重启", async () => {
  /**
   * 真机 Bigo 插屏的结构：有 `bigo_ad_btn_close` 可点控件，但点下去页面不变。
   *
   * ══ 契约更新（2026-12-24，用户截图取证）══
   * 旧契约是「识别层全空就立刻重启（8.8 秒）」。但真机 klook 视频广告
   * 才播 23.6 秒就被这样判死重启——视频没播完时叉和 Play 徽标
   * 本来就不存在，「找不到」是常态不是异常。
   * 新契约：45 秒前继续轮询等待，45 秒后仍无任何入口才判未知广告，
   * 不干等到 90 秒预算耗尽（早退仍能更快重走流程）。
   */
  const h = harness(6_000, AD_XML_DEAD_CLOSE);
  try {
    const outcome = await h.handler.handle();
    const elapsed = h.verdictElapsed();
    assert.equal(outcome, "skipped", "必须返回 skipped 让上层重走流程");
    assert.ok(elapsed !== null);
    assert.ok(
      elapsed! >= 40_000,
      `判定耗时 ${elapsed}ms：视频广告没播完就重启是误判，必须等过 45 秒线`,
    );
    assert.ok(
      elapsed! < AD_TOTAL_TIMEOUT_MS,
      `判定耗时 ${elapsed}ms：45 秒后确认无入口应尽早重启，不该烧满预算`,
    );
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
  const h = harness(6_000, stuckCountdownXml());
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
  const h = harness(1_000, stuckCountdownXml(), 500);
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

test("SDK 倒计时比预算长（真走秒）→ 预算顺延到倒计时走完再留关窗", async () => {
  /**
   * ══ 真机实测（2026-12-24 15:07 星星第 1 支，用户质疑 135 秒不够）══
   * Míntegral 试玩广告 DOM 倒计时开局就报「107s」——比 90 秒基础
   * 预算还长。旧代码等到 82 秒闸到期就去点叉 → 弹挽留 → 顺延，
   * 等倒计时真归零时预算只剩几秒，眼睁睁看着还在播的广告判超时。
   * 新契约：确认倒计时**按真实时间走秒**后，一次性把预算备足到
   * 「倒计时走完 + 25 秒关窗」，封顶 185 秒。
   */
  const start = 1_000_000 + 1_000;
  const realCountdown = (now: number): string => {
    const seconds = Math.max(0, 107 - Math.floor((now - start) / 1_000));
    return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="com.nwz.ichampclient:id/inter_container" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1236,2664]" />
  <node index="1" text="${seconds}s后即可获得奖励" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[100,120][600,190]" />
</hierarchy>`;
  };
  const h = harness(1_000, realCountdown, 500);
  try {
    await h.handler.handle();
    const extendLog = h.infos.find((i) => i.message === "SDK 倒计时比预算还长，预算顺延到倒计时走完");
    assert.ok(extendLog, "真走秒的长倒计时必须触发预算顺延");
    const budgetMs = Number(extendLog.extra?.budgetMs ?? 0);
    assert.ok(
      budgetMs >= 120_000 && budgetMs <= 185_000,
      `顺延后的预算 ${budgetMs}ms 应覆盖倒计时并封顶 185 秒`,
    );
  } finally {
    h.restore();
  }
});

test("假倒计时（每轮挪一格的慢数字）不得骗走预算顺延", async () => {
  /**
   * 上面用例的另一半：走速闸必须拦住假数字。
   * stuck fixture 每轮（~1.7 秒虚拟时间）只减 1 秒，走速 0.59 < 0.8，
   * 不为它续命——判定仍停在 90 秒预算边界（既有契约的延伸）。
   */
  const h = harness(1_000, stuckCountdownXml(), 500);
  try {
    await h.handler.handle();
    const extendLog = h.infos.find((i) => i.message === "SDK 倒计时比预算还长，预算顺延到倒计时走完");
    assert.ok(!extendLog, "走速不足的假倒计时不得顺延预算");
    const elapsed = h.verdictElapsed() ?? 0;
    assert.ok(
      elapsed <= AD_TOTAL_TIMEOUT_MS + 3_000,
      `判定耗时 ${elapsed}ms：假倒计时不得把预算拖过 90 秒`,
    );
  } finally {
    h.restore();
  }
});

test("当帧上部有可见关闭叉：先点叉，绝不点屏幕中央唤醒 Play", async () => {
  /**
   * ══ 真机实测（2026-12-24 15:19 星星第 5 支，用户截图取证）══
   * 蒙层海报广告：右上角一直亮着关闭叉（用户圈出），程序却每轮
   * 命中「倒计时刚结束→点页面唤醒 Google Play」——点屏幕中央
   * 两次跳出应用，形状层（能 0.93 分找到叉）一轮都没执行，
   * 预算烧穿后叉被「已用尽」闸拒绝，判超时重启。
   * 新契约：唤醒消费前先看当帧有没有可见叉；有 → 直接去点叉。
   */
  // DOM 报 0 → 置唤醒标记；截图右上角画着真叉
  const zeroXml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="com.nwz.ichampclient:id/inter_container" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][240,520]" />
  <node index="1" text="0" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[200,60][220,80]" />
</hierarchy>`;
  const h = harness(1_000, zeroXml, 500, crossShot());
  try {
    await h.handler.handle();
    assert.ok(
      h.infos.some((i) => i.message.includes("有可见的关闭叉")),
      "必须记下「有叉不唤醒」的决策日志",
    );
    const firstTap = h.taps[0];
    assert.ok(firstTap, "必须发生过点击");
    assert.ok(
      Math.abs(firstTap.x - 200) <= 30 && Math.abs(firstTap.y - 60) <= 30,
      `第一次点击必须落在右上角的叉 (200,60)，实际点在 (${firstTap.x},${firstTap.y})`,
    );
    /**
     * 桩的截图是静态的：点叉后画面不变 → 该叉被拉黑 → 后续轮次
     * 退回唤醒路径是**正确行为**。契约只锁「叉可见的第一轮必须先点叉」，
     * 所以只断言第一次点击不是屏幕中央（240×520 的中央 = 120,218）。
     */
    assert.ok(
      !(h.taps[0].x === 120 && h.taps[0].y === 218),
      "叉亮着时第一次点击不得是唤醒用的屏幕中央",
    );
  } finally {
    h.restore();
  }
});

/**
 * 画一张「同高度对称双叉」的假广告截图（240×520）。
 *
 * 复刻 2026-12-25 13:52 ShopBack 安装弹窗：海报上画着一对装饰 X，
 * 形状层各打 0.8 分左右——(40,60) 与 (200,60) 关于屏幕中线镜像。
 * 真 SDK 关闭叉永远只有一颗；成对对称 = 素材装饰，必须整对作废。
 */
function decoyCrossShot(): Buffer {
  const W = 240;
  const H = 520;
  const data = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i += 1) {
    data[i * 4] = 20;
    data[i * 4 + 1] = 20;
    data[i * 4 + 2] = 24;
    data[i * 4 + 3] = 255;
  }
  const put = (x: number, y: number): void => {
    const i = (y * W + x) * 4;
    data[i] = 255;
    data[i + 1] = 255;
    data[i + 2] = 255;
  };
  const drawX = (cx: number, cy: number): void => {
    for (let d = -9; d <= 9; d += 1) {
      put(cx + d, cy + d);
      put(cx + d, cy + d + 1);
      put(cx + d, cy - d);
      put(cx + d, cy - d + 1);
    }
  };
  drawX(40, 60);
  drawX(200, 60);
  return encodePngRgba({ width: W, height: H, data });
}

/**
 * 契约（2026-12-25 13:52 轮盘第 1 支 ShopBack 安装弹窗）：
 * 同一帧里出现两颗关于屏幕中线镜像的叉（同高度、左右对称）=
 * 海报装饰图案，整对拉黑，一颗都不许点。
 * 旧行为：点左叉 changed:false 只拉黑左叉，下一轮选右叉再点，
 * 加上漂移假 Play，30 秒预算全烧光判超时。
 */
suite.test("对称双叉判海报装饰，整对不点", async () => {
  const h = harness(1_000, AD_XML_NO_CLOSE, 500, decoyCrossShot());
  try {
    await h.handler.handle();
    assert.ok(
      h.infos.some((i) => i.message.includes("对称双叉")),
      "必须记下「对称双叉整对跳过」的决策日志",
    );
    for (const tap of h.taps) {
      assert.ok(
        !(Math.abs(tap.x - 40) <= 30 && Math.abs(tap.y - 60) <= 60) &&
          !(Math.abs(tap.x - 200) <= 30 && Math.abs(tap.y - 60) <= 60),
        `不得点击装饰叉位置，实际点在 (${tap.x},${tap.y})`,
      );
    }
  } finally {
    h.restore();
  }
});

/**
 * ══ 真机实测（2026-12-28 荣耀Magic9 轮盘第 2 支 ShopBack，1653→1654 行）══
 * 镜像双叉 (283,633)/(836,633)：右叉 x=836 不满足贴角闸（需 ≥0.7w），
 * 旧代码先过贴角闸再判镜像——右叉在初筛就被筛掉，镜像判据拿不到
 * 配对那颗，形同虚设，左叉被当真叉点了个空（changed:false）。
 * 新契约：镜像对判定必须在贴角闸**之前**做，整对先作废再筛贴角。
 * 本用例把双叉缩到 240×520 同构复现：左叉贴边、右叉在角窗内但不贴边。
 */
function halfEdgeCrossShot(): Buffer {
  const W = 240;
  const H = 520;
  const data = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i += 1) {
    data[i * 4] = 20;
    data[i * 4 + 1] = 20;
    data[i * 4 + 2] = 24;
    data[i * 4 + 3] = 255;
  }
  const put = (x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = 255;
    data[i + 1] = 255;
    data[i + 2] = 255;
  };
  const drawX = (cx: number, cy: number): void => {
    for (let d = -9; d <= 9; d += 1) {
      put(cx + d, cy + d);
      put(cx + d, cy + d + 1);
      put(cx + d, cy - d);
      put(cx + d, cy - d + 1);
    }
  };
  // 左叉 x=60 ≤ 0.3w=72 贴边；右叉 x=167 在右角窗（158..240）内
  // 且完整可见（笔画 158..176），但 < 0.7w=168 不贴边——正是
  // 12-28 真机的 (283,633)/(836,633) 同构（836/1236=0.676 < 0.7）
  drawX(60, 60);
  drawX(167, 60);
  return encodePngRgba({ width: W, height: H, data });
}

suite.test("镜像双叉一颗不贴边：整对仍须作废，贴边那颗不许被点（12-28 回归）", async () => {
  const h = harness(1_000, AD_XML_NO_CLOSE, 500, halfEdgeCrossShot());
  try {
    await h.handler.handle();
    assert.ok(
      h.infos.some((i) => i.message.includes("对称双叉")),
      "右叉不贴边时镜像对判据也必须生效（旧代码在这一步漏判）",
    );
    for (const tap of h.taps) {
      assert.ok(
        !(Math.abs(tap.x - 60) <= 30 && Math.abs(tap.y - 60) <= 60),
        `贴边的左叉是装饰对的一员，不得被点击，实际点在 (${tap.x},${tap.y})`,
      );
    }
  } finally {
    h.restore();
  }
});

/* -------------------------------------------------------------------------- */
/*      2026-12-28 Play 识别「一次到位」修复的契约（12-28.log 1613→1666）      */
/* -------------------------------------------------------------------------- */

/**
 * 同帧画「蓝色海报假条（9.4% 高度）+ 真胶囊」的 1236×2664 截图。
 * 复刻 ShopBack 海报：白色标题字把蓝色背景截出一条又宽又扁的
 * 「蓝条」，findInstallPill 在 (349,265) 假命中——11% 搜索域
 * 拦不住它（真机假命中就在 9.4%）。同帧左上角画一颗真胶囊。
 */
function capsuleOverBluePoster(): { width: number; height: number; data: Uint8Array } {
  const W = 1236;
  const H = 2664;
  const data = new Uint8Array(W * H * 4);
  // 蓝色海报底
  for (let i = 0; i < W * H; i += 1) {
    data[i * 4] = 60;
    data[i * 4 + 1] = 70;
    data[i * 4 + 2] = 220;
    data[i * 4 + 3] = 255;
  }
  // 白色「标题字」把蓝底截出 240..270 一条扁蓝带（假 INSTALL 条）。
  // 白字从 x=500 起：左侧留出 0..500 的蓝列，蓝列宽 500px，
  // 落在 findInstallPill 的 [10%,42%] 屏宽形状闸内 → 必假命中。
  for (let y = 180; y < 240; y += 1) {
    for (let x = 500; x < 1180; x += 1) {
      const i = (y * W + x) * 4;
      data[i] = 245;
      data[i + 1] = 245;
      data[i + 2] = 245;
    }
  }
  for (let y = 270; y < 330; y += 1) {
    for (let x = 500; x < 1180; x += 1) {
      const i = (y * W + x) * 4;
      data[i] = 245;
      data[i + 1] = 245;
      data[i + 2] = 245;
    }
  }
  // 真胶囊：暗底 (30,120) 170×46 + 白三角 + 白字行
  const put = (x: number, y: number, c: [number, number, number]): void => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = c[0];
    data[i + 1] = c[1];
    data[i + 2] = c[2];
  };
  const rect = (x0: number, y0: number, x1: number, y1: number, c: [number, number, number]): void => {
    for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) put(x, y, c);
  };
  rect(30, 120, 200, 166, [58, 58, 64]);
  const cy = 143;
  // ▶ 三角（帐篷形）
  for (let dy = -11; dy <= 11; dy += 1) {
    const rowHalf = Math.round(11 * (1 - Math.abs(dy) / 12) * 1.4);
    for (let dx = -6; dx <= 6; dx += 1) {
      if (dx >= -rowHalf && dx <= rowHalf) put(50 + dx, cy + dy, [250, 250, 250]);
    }
  }
  // 「Google Play」白字行（11 个竖条）
  for (let l = 0; l < 11; l += 1) {
    const lx = 72 + l * 12;
    rect(lx, cy - 13, lx + 8, cy + 13, [250, 250, 250]);
    rect(lx + 2, cy - 8, lx + 5, cy + 8, [58, 58, 64]);
  }
  return { width: W, height: H, data };
}

suite.test("蓝条假命中与真胶囊同帧：locatePlay 必须选胶囊（12-28 候选顺序回归）", () => {
  /**
   * ══ 真机实测（12-28.log 1613→1666 行）══
   * 旧顺序 findInstallPill 排第一：ShopBack 海报蓝条假命中
   * (403,337)/(349,265) 先被返回，「本帧看到 Google Play，立刻点」
   * 连点假条跳出应用市场；真胶囊永远轮不上——用户看到的
   * 「唤起了四五次却不点真按钮」。新契约：胶囊判据严格，排首位。
   */
  const image = capsuleOverBluePoster();
  // 前提 1：这张图上蓝条识别器确实会假命中（否则用例没测到东西）
  const pill = findInstallPill(image);
  assert.ok(pill, "fixture 必须让 findInstallPill 假命中（复刻真机海报）");
  // 前提 2：胶囊识别器确实命中真胶囊
  const capsule = findPlayCapsule(image);
  assert.ok(capsule, "fixture 必须让 findPlayCapsule 命中真胶囊");
  assert.ok(Math.abs(capsule.x - 115) <= 100 && Math.abs(capsule.y - 143) <= 40, `胶囊命中偏了：${JSON.stringify(capsule)}`);
  // 契约：locatePlay 返回的是胶囊，不是蓝条
  const h = harness(1_000, AD_XML_NO_CLOSE, 500, blankPng(120, 260));
  try {
    const found = (h.handler as unknown as { locatePlay: (i: unknown) => { x: number; y: number } | null }).locatePlay(image);
    assert.ok(found, "locatePlay 必须给出 Play 位置");
    assert.ok(
      Math.abs(found.x - capsule.x) <= 60 && Math.abs(found.y - capsule.y) <= 40,
      `必须点真胶囊 (${capsule.x},${capsule.y})，实际给出 (${found.x},${found.y})（蓝条假命中在 (${pill.x},${pill.y})）`,
    );
  } finally {
    h.restore();
  }
});

suite.test("预算顺延两次给满 45 秒、撞 185 秒硬顶后再加被拒", () => {
  /**
   * 用户 2026-12-28 改口径：基础 95 秒，两次顺延各 45 秒都给满，
   * 总硬顶 185（95+45+45）。硬顶截断逻辑仍保留——倒计时自适应
   * 路径可能先把预算垫高，granted≤0 时必须拒绝并落日志。
   */
  const h = harness(1_000, AD_XML_NO_CLOSE, 500, blankPng(120, 260));
  try {
    const handler = h.handler as unknown as {
      adStartedAt: number;
      deadlineAt: number;
      segmentExtensions: number;
      segmentExtendedMs: number;
      sheetPausedMs: number;
      extendBudgetForSegment: (label: string) => void;
    };
    handler.adStartedAt = 1_000_000;
    handler.deadlineAt = 1_000_000 + 95_000;
    handler.extendBudgetForSegment("测试一");
    assert.equal(handler.deadlineAt, 1_000_000 + 140_000, "第一次顺延应给满 45 秒到 140 秒");
    handler.extendBudgetForSegment("测试二");
    assert.equal(handler.deadlineAt, 1_000_000 + 185_000, "第二次顺延应给满 45 秒到 185 秒");
    handler.segmentExtensions = 0; // 绕过次数上限，专测硬顶闸
    handler.extendBudgetForSegment("测试三");
    assert.equal(handler.deadlineAt, 1_000_000 + 185_000, "已到 185 秒硬顶后不得再延长");
    assert.ok(
      h.infos.some((i) => i.message.includes("185 秒硬顶")),
      "撞顶拒绝必须落日志",
    );
  } finally {
    h.restore();
  }
});

/* -------------------------------------------------------------------------- */
/*        2026-12-28 四 bug 修复的契约（用户日志取证：12-25(5)/12-25塔/       */
/*                    12-25Za/12-28Za1 四份日志）                              */
/* -------------------------------------------------------------------------- */

test("Bug4：视觉确认进入的广告，单轮读到「不在广告」+画面在动 → 不采信判闭", async () => {
  /**
   * ══ 真机实测（12-28Za1.log 674-677 行，用户录屏取证）══
   * 入口层视觉连续 2 帧确认广告在播，主循环第 1 轮 Activity 名单
   * 没命中就直接 return closed（elapsedMs 8243, attempts 0），
   * 上层误报「轮盘页面意外关闭」，任务中断——手机还在放视频。
   * 新契约：视觉确认过的进入，「已离开」必须连续 ≥2 轮 **且画面静止**
   * 才采信；画面在动 = 视频还在播，清零重采，最多拖到预算按超时处理。
   */
  const dark = blankPng(120, 260, 20);
  const light = blankPng(120, 260, 200);
  const moving = (i: number): Buffer => (i % 2 === 0 ? dark : light);
  const h = harness(1_000, HOST_XML, 500, moving, {
    adEnteredByVision: true,
    window: HOST_DESC,
  });
  try {
    const outcome = await h.handler.handle();
    const notAdLogs = h.infos.filter((i) => i.message.includes("不采信"));
    assert.ok(
      notAdLogs.length >= 2,
      `单轮「不在广告」必须至少被驳回 2 次（实际 ${notAdLogs.length} 次）`,
    );
    assert.ok(
      notAdLogs.some((i) => i.extra?.frameMoving === true),
      "画面在动时必须记下 frameMoving:true，说明视频还在播",
    );
    assert.equal(
      h.restarts(),
      0,
      "绝不允许在第 1 轮就 return closed 让上层误判「轮盘意外关闭」",
    );
    // 拖到预算耗尽 → 返回键脱困奏效 → closed（不是 skipped，见下一个用例）
    assert.equal(outcome, "closed");
    assert.ok(h.notices.includes(AD_TIMEOUT_NOTICE), "烧满预算必须先上超时文案");
    assert.ok(
      h.infos.some((i) => i.message.includes("返回键奏效")),
      "预算耗尽后返回键把广告页退出，必须按 closed 交还上层",
    );
    assert.equal(h.backs(), 1, "判卡死重启前必须按过 1 次返回键");
  } finally {
    h.restore();
  }
});

test("Bug4 另一半：视觉进入 + 连续两轮不在广告且画面静止 → 采信判闭", async () => {
  const frozenShot = blankPng(120, 260, 20);
  const h = harness(1_000, HOST_XML, 500, frozenShot, {
    adEnteredByVision: true,
    window: HOST_DESC,
  });
  try {
    const outcome = await h.handler.handle();
    assert.equal(outcome, "closed", "两轮静止后必须采信「广告已结束」");
    const closed = h.infos.find(
      (i) => i.message === "广告已结束" && i.extra?.note === "视觉确认进入后连续两轮不在广告页且画面静止",
    );
    assert.ok(closed, "判闭必须带上双保险依据的 note");
    assert.equal(Number(closed.extra?.round), 2, "第 2 轮即应采信，不许拖烧预算");
    assert.equal(h.restarts(), 0);
    assert.equal(h.backs(), 0, "静止判闭走不到返回键/重启");
  } finally {
    h.restore();
  }
});

/**
 * ══ 真机实测（2026-12-28 塔1，用户录屏取证）══
 * 冻结帧上仍挂着换段箭头 » 却判「广告已结束」：整对回归见 ad-glyphs。
 * 这里锁主循环契约：静止两帧 + enteredByVision，但只要当帧形状层还能
 * 认出 »，就不许 closed，必须转入关闭流程（点箭头换段 / 找叉）。
 */
/**
 * ══ 真机实测（2026-12-28 塔1，用户录屏取证）══
 * 冻结帧上仍挂着换段箭头 » 却判「广告已结束」：整对回归见 ad-glyphs。
 * 这里锁主循环契约：静止两帧 + enteredByVision，但只要当帧形状层还能
 * 认出 »，就不许 closed，必须转入关闭流程（点箭头换段 / 找叉）。
 */
/**
 * 右上角 » 双折角假帧工厂：背景 shade 可调，» 恒为白色。
 * splitArrowShot（静止海报帧）与 movingArrowShots（视频在播帧）共用。
 */
function arrowShotWithShade(shade: number): Buffer {
  const W = 1236;
  const H = 2664;
  const data = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i += 1) {
    data[i * 4] = shade;
    data[i * 4 + 1] = shade;
    data[i * 4 + 2] = shade + 2;
    data[i * 4 + 3] = 255;
  }
  const put = (x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = 255;
    data[i + 1] = 255;
    data[i + 2] = 255;
  };
  const stroke = (x0: number, y0: number, x1: number, y1: number, th: number): void => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2;
    const r = Math.max(1, Math.round(th / 2));
    for (let s = 0; s <= steps; s += 1) {
      const t = steps === 0 ? 0 : s / steps;
      const cx = Math.round(x0 + (x1 - x0) * t);
      const cy = Math.round(y0 + (y1 - y0) * t);
      for (let dy = -r; dy <= r; dy += 1)
        for (let dx = -r; dx <= r; dx += 1) if (dx * dx + dy * dy <= r * r) put(cx + dx, cy + dy);
    }
  };
  // 海报底纹抬升右上角窗口 ink 比例（单点 <minSize，findBlobs 全部丢弃）
  for (let k = 0; k < 260; k += 1) {
    put(840 + ((k * 7) % 380), 20 + ((k * 13) % 760));
    put(840 + ((k * 7) % 380) + 1, 20 + ((k * 13) % 760));
  }
  // 塔1 换段箭头：1130,230，双折角各 <minSize、中间留缝
  const scale = W / 1080;
  const off = Math.round(12 * scale);
  const arm = Math.round(11 * scale);
  const half = Math.round(17 * scale);
  const thick = Math.max(3, Math.round(5 * scale));
  for (const o of [-off, off]) {
    const tip = 1130 + o;
    stroke(tip - arm, 230 - half, tip, 230, thick);
    stroke(tip, 230, tip - arm, 230 + half, thick);
  }
  return encodePngRgba({ width: W, height: H, data });
}

function splitArrowShot(): Buffer {
  return arrowShotWithShade(12);
}

/**
 * 背景在两个色调之间逐帧切换（frameDistance ≥2 = 画面在动），
 * 右上角 » 双折角保持不动——复刻 12-29 塔2 那支 Bigo 多段广告：
 * 视频画面一直在播，可换段箭头从第一秒就挂在右上角。
 */
function movingArrowShots(): (i: number) => Buffer {
  const dark = arrowShotWithShade(12);
  const bright = arrowShotWithShade(64);
  return (i: number) => (i % 2 === 0 ? dark : bright);
}

test("Bug4 补：静止帧仍有可见 » —— 绝不判闭，转去点箭头换段", async () => {
  const h = harness(1_000, HOST_XML, 500, splitArrowShot(), {
    adEnteredByVision: true,
    window: HOST_DESC,
  });
  try {
    await h.handler.handle();
    assert.ok(
      !h.infos.some(
        (i) => i.message === "广告已结束" && i.extra?.note === "视觉确认进入后连续两轮不在广告页且画面静止",
      ),
      "画面上还有 » 时不得用「静止双帧」谎报广告已结束",
    );
    assert.ok(
      h.infos.some((i) => i.message.includes("静止但仍有可见")),
      "必须记下「静止但仍有可见入口」的决策",
    );
    // 转进关闭流程：要么点了换段箭头，要么点了叉，总之有针对图标的点击
    assert.ok(
      h.taps.some((t) => t.x > 1236 * 0.7 && t.y < 2664 * 0.35),
      `应点击右上区域的箭头/叉，实际点击 ${JSON.stringify(h.taps)}`,
    );
  } finally {
    h.restore();
  }
});

test("黑名单半径随屏宽缩放（换机兼容审计 12-30）", () => {
  // 基准：测试机 1236 宽 = 旧版写死的 90px，保证既有真机标定不变
  assert.equal(blacklistRadiusFor(1236), 90);
  // 720p 低端机：不再膨胀到屏宽 12.5%，避免右上角真叉被左上假叉冤枉
  assert.equal(blacklistRadiusFor(720), 53);
  // 2K 屏：半径同步放大，漂移假点不会逃出黑名单
  assert.equal(blacklistRadiusFor(1440), 105);
  // 4K 封顶 160px，不让半径吞掉半条边
  assert.equal(blacklistRadiusFor(3840), 160);
  // 读不到屏宽退回旧值
  assert.equal(blacklistRadiusFor(0), 90);
});

test("判「广告结束」时前台在浏览器 → 不谎报 closed，重启交 skipped（12-30 中断根因回归）", async () => {
  /**
   * ══ 多用户反馈（12-30 审计）══
   * 上一刀点偏跳进浏览器（Activity 既不是广告名单也不是宿主），
   * adShowingFrom 判「不在广告」→ 旧代码直接 return closed，
   * 上层回结算页读按钮 ×3 全空 →「页面意外关闭」中断。
   * 新契约：宣布 closed 前必须确认前台在宿主应用；仍在外部
   * 应用 = 误跳出，force-stop 重启返回 skipped 交上层重走流程。
   */
  const h = harness(1_000, HOST_XML, 500, blankPng(120, 260), {
    window: HOST_DESC,
    foregroundPkg: "com.heytap.browser",
  });
  try {
    const outcome = await h.handler.handle();
    assert.equal(outcome, "skipped", "前台还在浏览器时必须 skipped 重启，不得 closed 交还");
    assert.equal(h.restarts(), 1, "必须真的 force-stop 重启，把手机带回应用");
    assert.ok(
      h.warns.some((i) => i.message.includes("前台不在应用里")),
      "必须记下「判广告结束时前台不在应用里」的决策",
    );
  } finally {
    h.restore();
  }
});

test("判「广告结束」且前台确在宿主 → 正常 closed 交还（对照组）", async () => {
  const h = harness(1_000, HOST_XML, 500, blankPng(120, 260), {
    window: HOST_DESC,
  });
  try {
    const outcome = await h.handler.handle();
    assert.equal(outcome, "closed");
    assert.equal(h.restarts(), 0, "真回到宿主应用的正常结束不得多重启一次");
  } finally {
    h.restore();
  }
});

test("塔2：画面在动但 » 已可见 —— 不等静止双帧，立即转入关闭流程点箭头", async () => {
  /**
   * ══ 真机实测（2026-12-29 塔2.log 5111→5122 行，用户录屏取证）══
   * Bigo 多段视频广告从第 1 秒起右上角就挂着 »，可旧代码只在
   * frozen（静止双帧）成立时才检查可见入口；视频画面永远在动，
   * 12 轮全部走「不采信 → continue」，一次箭头没点，烧满预算。
   * 新契约：stillVisible 与 frozen 解耦——当帧认得出可点入口
   * （叉/箭头）就立刻进 advanceClose，画面动不动都一样。
   */
  const h = harness(1_000, HOST_XML, 500, movingArrowShots(), {
    adEnteredByVision: true,
    window: HOST_DESC,
  });
  try {
    await h.handler.handle();
    assert.ok(
      h.infos.some((i) => i.message.includes("画面在动但已出现可见的关闭/换段入口")),
      "画面在动时也必须记下「转入关闭流程」的决策（旧代码只会记「不采信」）",
    );
    assert.ok(
      h.taps.some((t) => t.x > 1236 * 0.7 && t.y < 2664 * 0.35),
      `必须真的点向右上角的 »，实际点击 ${JSON.stringify(h.taps.slice(0, 6))}`,
    );
  } finally {
    h.restore();
  }
});

test("塔3：返回键后屏幕仍亮着 » —— 不许谎报「奏效 closed」，必须重启", async () => {
  /**
   * ══ 真机实测（2026-12-29 塔2/塔3.log，用户日志+录屏取证）══
   * Bigo 系广告 Activity 名不在名单、控件树文字太多不像网页广告，
   * adShowingFrom 全盲；返回键没关掉广告页却被判「广告已结束」
   * closed 交还上层 → 上层重进轮盘时把残留广告页上的蓝色下载
   * 箭头误认成轮盘图标，连点 5 次全跳进浏览器，任务中断。
   * 新契约：宣布返回键奏效前必须再看一眼当帧——还亮着可点的
   * 关闭叉/换段箭头 = 广告页没关，按原路重启返回 skipped。
   */
  const h = harness(1_000, AD_XML_DEAD_CLOSE, 500, splitArrowShot(), {
    afterBack: { desc: HOST_DESC, xml: HOST_XML },
  });
  try {
    const outcome = await h.handler.handle();
    assert.equal(outcome, "skipped", "屏幕上还有 » 时必须按没关掉处理，重启交 skipped");
    assert.equal(h.restarts(), 1, "必须走 force-stop 重启");
    assert.equal(
      h.infos.some((i) => i.message.includes("返回键奏效")),
      false,
      "还亮着换段箭头时绝不允许记「返回键奏效」",
    );
    assert.ok(
      h.warns.some((i) => i.message.includes("仍亮着关闭叉/换段箭头")),
      "必须记下「返回键后画面不像广告但仍有可见入口」的拦截决策",
    );
  } finally {
    h.restore();
  }
});

test("塔1/塔2：返回键后落在 Play 商店，包名拉回但窗口还停在商店 —— 不许谎报奏效，必须重启", async () => {
  /**
   * ══ 真机实测（2026-12-29塔.log 370~387 行，塔用户三次中断同源）══
   * 广告超时 → 进度条写「重启应用重试」→ 返回键后前台落在
   * com.android.vending → bringAppToFront 把包名拉回宿主，可
   * mCurrentFocus 窗口描述还停在 Play 的 Activity 上（拉回假成功/滞后）。
   * 旧判定只看「不在广告页 + 屏幕上没叉/箭头」（Play 页面上当然没有），
   * 谎报「返回键奏效」closed——用户看到的却是：app 没重启、屏幕卡在
   * Play 商店，上层等结算 40 秒读不到按钮 → 报「轮盘页面意外关闭，
   * 且无法重新打开」中断，除非手动按掉商店否则永远卡死。
   * 新契约：宣布奏效必须确认前台页面就是宿主（窗口描述或控件树里
   * 出现宿主包名），否则走真正的 force-stop 重启、返回 skipped。
   */
  const h = harness(1_000, AD_XML_DEAD_CLOSE, 500, blankPng(120, 260), {
    afterBack: {
      desc: "com.android.vending/.BillingActivity",
      xml: "<hierarchy rotation=\"0\"><node text=\"Play Store\" /></hierarchy>",
      pkg: "com.android.vending",
      keepDesc: true,
    },
  });
  try {
    const outcome = await h.handler.handle();
    assert.equal(outcome, "skipped", "窗口还停在 Play 商店时必须按没回到应用处理，重启交 skipped");
    assert.equal(h.brings(), 1, "先拉回一次是对的");
    assert.equal(h.restarts(), 1, "拉回后窗口仍不在宿主，必须 force-stop 重启");
    assert.equal(
      h.infos.some((i) => i.message.includes("返回键奏效")),
      false,
      "窗口描述不在宿主页面时绝不允许记「返回键奏效」",
    );
    assert.ok(
      h.warns.some((i) => i.message.includes("未确认回到宿主应用页面")),
      "必须记下「返回键后未确认回到宿主应用页面，按原路重启」的拦截决策",
    );
  } finally {
    h.restore();
  }
});

test("多段圆形 »：模板层 arrow4 命中贴角箭头时，优先点它，不被形状层左上假叉带偏", async () => {
  /**
   * ══ 真机实测（2026-12-30 游戏券广告，用户三张截图取证）══
   * 进度条走完 → 右上角出现圆形 » 按钮 → 点它进拼图页 → 再点右上 ×。
   * 该帧形状层把左上角韩文字形打成 close@212,231:0.83（假叉），
   * 真 » 只有 arrow@1137,227:0.62；模板层 arrow4.png 以 0.69 精确
   * 命中 (1140,227)。旧顺序形状层先点假叉——点空拉黑一轮，下一轮
   * 又被像素倒计时/唤醒 Play 截走，» 始终轮不到，烧穿预算。
   * 新契约：模板层明确报「贴角箭头」时优先点箭头换段。
   * fixture 是用户截图放大到真机分辨率（1236×2637）的原样帧。
   */
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const shot = readFileSync(join(process.cwd(), "test", "fixtures", "multi-seg-arrow.png"));
  const h = harness(1_000, AD_XML_NO_CLOSE, 500, shot as Buffer);
  try {
    await h.handler.handle().catch(() => "timeout");
    const arrowTap = h.taps.find((t) => Math.abs(t.x - 1140) < 90 && Math.abs(t.y - 227) < 90);
    assert.ok(
      arrowTap,
      `必须点模板层命中的贴角 » 箭头 (1140,227)，实际落点 ${JSON.stringify(h.taps.slice(0, 6))}`,
    );
    const fakeCloseTap = h.taps.find((t) => Math.abs(t.x - 212) < 60 && Math.abs(t.y - 231) < 60);
    assert.ok(
      !fakeCloseTap || h.taps.indexOf(arrowTap!) < h.taps.indexOf(fakeCloseTap!),
      "左上假叉 close@212,231 不得先于 » 箭头被点",
    );
    assert.ok(
      h.infos.some((i) => i.message.includes("点右上角跳转箭头")),
      "必须记下「点右上角跳转箭头，进入下一段广告」决策",
    );
  } finally {
    h.restore();
  }
});

/**
 * ══ 真机实测（12-25(5).log 与 12-25Za.log）══
 */
test("Bug1/3：判卡死重启前先按返回键，奏效就不重启、按 closed 交还", async () => {
  /**
   * ══ 真机实测（12-25(5).log 与 12-25Za.log）══
   * Play 徽标只亮 2~3 秒抓不到 → 唤醒空转烧满预算 → force-stop 重启，
   * 而返回键一步就能关掉广告页。新契约：giveUpAndRestart 里
   * 每支广告限按 1 次返回键，重读屏幕确认离开就直接 closed。
   */
  const h = harness(1_000, AD_XML_DEAD_CLOSE, 500, blankPng(120, 260), {
    afterBack: { desc: HOST_DESC, xml: HOST_XML },
  });
  try {
    const outcome = await h.handler.handle();
    assert.equal(outcome, "closed", "返回键奏效必须按 closed 交还上层");
    assert.equal(h.restarts(), 0, "奏效了就不能再 force-stop");
    assert.equal(h.backs(), 1, "返回键恰好按 1 次");
    assert.ok(
      h.infos.some((i) => i.message.includes("返回键奏效")),
      "必须记下「返回键奏效，无需重启应用」",
    );
  } finally {
    h.restore();
  }
});

test("Bug5：返回键后落在应用市场 → 先拉回复查，确认真回宿主才 closed", async () => {
  /**
   * ══ 真机实测（12-28.log 1129→1212 行，轮盘第 5 支 Míntegral）══
   * 控件树叉点下瞬间 SDK 切 endcard，同坐标是「前往应用市场」→
   * 跳到 com.hihonor.appmarket；烧满预算判卡死，返回键退掉广告页
   * 但落回的还是应用市场。旧判定只看「不在广告页」就谎报
   * closed，上层空等奖励 → 第六轮误报「轮盘页面意外关闭」中断。
   * 新契约：返回键后必须查前台包名；在外部应用先 bringAppToFront
   * 拉回再复查，确认真的回到宿主且不在广告页才 closed。
   */
  const h = harness(1_000, AD_XML_DEAD_CLOSE, 500, blankPng(120, 260), {
    afterBack: {
      desc: "com.hihonor.appmarket/.MainActivity",
      xml: HOST_XML,
      pkg: "com.hihonor.appmarket",
    },
  });
  try {
    const outcome = await h.handler.handle();
    assert.equal(outcome, "closed", "拉回成功且不在广告页，最终仍应 closed 交还");
    assert.equal(h.backs(), 1);
    assert.equal(h.brings(), 1, "返回键后停在应用市场必须先拉回一次");
    assert.equal(h.restarts(), 0, "拉回奏效就不该 force-stop");
    assert.ok(
      h.warns.some((i) => i.message.includes("返回键后前台不在应用里")),
      "必须记下「返回键后前台不在应用里，先拉回再复查」",
    );
    assert.ok(
      h.infos.some((i) => i.message.includes("已回到应用且广告页已关闭")),
      "closed 的日志必须写明「已回到应用」这一前置条件成立",
    );
  } finally {
    h.restore();
  }
});

test("Bug5 另一半：拉不回应用市场（bringAppToFront 无效）→ 按原路重启 skipped", async () => {
  /**
   * 拉回失败说明手机仍停在外部应用，此时「不在广告页」毫无意义，
   * 绝不能按 closed 谎报广告看完——必须走 force-stop 重启，
   * 返回 skipped 让上层重走任务流程。
   */
  const h = harness(1_000, AD_XML_DEAD_CLOSE, 500, blankPng(120, 260), {
    afterBack: {
      desc: "com.hihonor.appmarket/.MainActivity",
      xml: HOST_XML,
      pkg: "com.hihonor.appmarket",
      bringFails: true,
    },
  });
  try {
    const outcome = await h.handler.handle();
    assert.equal(outcome, "skipped", "人还在应用市场，必须按卡死重启处理");
    assert.equal(h.brings(), 1);
    assert.equal(h.restarts(), 1, "拉回失败必须 force-stop 重启");
    assert.equal(
      h.infos.some((i) => i.message.includes("返回键奏效")),
      false,
      "停在外部应用时绝不允许记「返回键奏效」",
    );
  } finally {
    h.restore();
  }
});

test("Bug1：安装浮层盲点 2 次耗尽后按返回键，而不是空转到超时", async () => {
  /**
   * ══ 真机实测（12-25(5).log 5550→5626 行）══
   * 点中 Play → 商店安装浮层弹出 → 右上角盲点 2 次全空 → 旧代码
   * 只剩「点页面唤醒」空转到 91290ms 超时重启。新契约：盲点配额
   * 用尽的当轮就按返回键关浮层（每支广告限 1 次），交回主循环重识别。
   */
  const h = harness(1_000, SHEET_XML, 500, blankPng(120, 260));
  try {
    await h.handler.handle();
    assert.equal(h.backs() >= 1, true, "浮层盲点耗尽后必须按过返回键");
    assert.equal(
      h.backTapSnapshots[0],
      2,
      `第一次返回键必须发生在 2 次盲点之后（实际此前已点 ${h.backTapSnapshots[0]} 次）`,
    );
    assert.ok(
      h.infos.some((i) => i.message.includes("安装浮层盲点两次无效")),
      "必须记下「安装浮层盲点两次无效，按返回键关掉浮层」",
    );
  } finally {
    h.restore();
  }
});

test("Bug2：模型报「下一段快进箭头 »」→ 点它、不判广告结束；点空 3 次拉黑", async () => {
  /**
   * ══ 真机实测（12-25塔.log 3115/3121 行）══
   * Binance 广告右上角 » 被形状层误判成 close@0.68（差 0.02 不过闸），
   * 模型旧 prompt 只问关闭入口 → 「模型没有找到关闭入口」→ 重启。
   * 新契约：aiLook 允许报 kind:"arrow"，命中走箭头逻辑——点击 +
   * 状态条文案「多段广告」；点了没换段与形状层同口径累计，
   * 3 次拉黑，第 4 次直接拒绝（防 CapCut 假箭头那类海报图案）。
   */
  let lookCount = 0;
  const h = harness(1_000, AD_XML_DEAD_CLOSE, 500, blankPng(120, 260), {
    aiLook: async () => {
      lookCount += 1;
      return { region: "top", kind: "arrow", x: 100, y: 10, reason: "右上角 » 双箭头" };
    },
  });
  try {
    await h.handler.handle();
    const arrowTaps = h.taps.filter((t) => Math.abs(t.x - 100) <= 6 && Math.abs(t.y - 15) <= 6);
    assert.ok(
      arrowTaps.length >= 1,
      `模型报箭头后必须真的点击（top 带原点换算 ≈(100,15)，实际点击：${JSON.stringify(h.taps)}）`,
    );
    assert.ok(
      arrowTaps.length <= 3,
      `同一位置点空 3 次必须拉黑，实际点了 ${arrowTaps.length} 次`,
    );
    assert.ok(
      h.infos.some((i) => i.message.includes("模型指出下一段快进箭头")),
      "必须记下模型箭头决策日志",
    );
    assert.ok(
      h.infos.some((i) => i.message.includes("模型报的箭头位置已拉黑")),
      "第 4 次再报同位必须走拉黑闸",
    );
    assert.ok(
      h.notices.includes("多段广告，点箭头进入下一段"),
      "箭头点击必须上进度条「多段广告」文案，绝不能混进「广告结束」",
    );
    assert.equal(
      h.restarts(),
      1,
      "箭头烧到预算后按既有契约仍走「超时→返回键无效→重启」（桩里前台一直是广告 Activity）",
    );
    assert.ok(lookCount >= 4, `模型至少被问过 4 次才有拉黑证据（实际 ${lookCount} 次）`);
  } finally {
    h.restore();
  }
});

test("Bug1(12-28)：见过倒计时+Play 连找 3 帧落空 → 让位模型层，箭头被点", async () => {
  /**
   * ══ 真机实测（12-28.log 531→589 行，荣耀Magic9 ShopBack 第 1 支）══
   * 第 1 轮 DOM 读到倒计时（sawCountdown=true）后倒计时消失；
   * 画面上只有左上角 ▶| 换段圆钮（只有模型层认得），没有 Play 徽标、
   * 没有叉。旧代码：唤醒闸条件 `sawCountdown || elapsed<60s` 恒开 +
   * flashPlay 搜索失败不记配额 → 每轮都掉进 flashPlay 空转，
   * askVision 一轮都没执行，91972ms 超时重启（用户圈出的按钮没被点）。
   * 新契约：连续 3 帧找不到 Play 就让位模型层，箭头必须被点到。
   */
  let firstDump = true;
  const xml = () => {
    if (firstDump) {
      firstDump = false;
      return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="com.nwz.ichampclient:id/inter_container" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1236,2664]" />
  <node index="1" text="30" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[1120,80][1180,140]" />
</hierarchy>`;
    }
    return AD_XML_NO_CLOSE;
  };
  const h = harness(1_000, xml, 500, blankPng(120, 260), {
    aiLook: async () => ({
      region: "top",
      kind: "arrow",
      x: 100,
      y: 10,
      reason: "左上角 ▶| 快进圆钮",
    }),
  });
  try {
    await h.handler.handle();
    assert.ok(
      h.infos.some((i) => i.message.includes("这一帧没有看到 Google Play")),
      "前几轮应先进唤醒路径（保持 12-23 修复的唤醒优先）",
    );
    assert.ok(
      h.infos.some((i) => i.message.includes("模型指出下一段快进箭头")),
      "连续 3 帧找不到 Play 后必须放行进模型层，箭头决策要落日志",
    );
    // 截图桩是 120×260，top 带原点 y = 260×2% = 5 → 模型 (100,10) 换算回整屏 ≈ (100,15)
    const arrowTaps = h.taps.filter((t) => Math.abs(t.x - 100) <= 6 && Math.abs(t.y - 15) <= 6);
    assert.ok(
      arrowTaps.length >= 1,
      `模型报的左上角箭头必须真的被点击，实际点击：${JSON.stringify(h.taps)}`,
    );
  } finally {
    h.restore();
  }
});

test("模型报的假叉跳出应用后拉黑 —— 第二轮同位不再点（12-29 全流程回归）", async () => {
  /**
   * ══ 真机实测（12-29 全流程 15:12/13:49，星星广告两支）══
   * 第3层模型把 endcard 装饰图案报成 close @(928,249)/(918,220)，
   * 一点就跳 com.honor.browser。写入侧（tapChecked 跳出/无变化即
   * push failedClosePoints）本来就有，缺的是 askVision 的读取侧——
   * 模型是独立路径，与形状层不共用黑名单，同一假点会被反复指。
   * 新契约：模型报 close 命中黑名单（±90px）→ 直接 return none，
   * 同位只允许点 1 次；不消耗 visionMisses（黑名单≠模型不可靠）。
   */
  let lookCount = 0;
  const h = harness(1_000, AD_XML_NO_CLOSE, 500, blankPng(120, 260), {
    aiLook: async () => {
      lookCount += 1;
      return { region: "top", kind: "close", x: 100, y: 10, reason: "右上角圆形按钮内含白色叉号" };
    },
  });
  try {
    await h.handler.handle();
    // 截图桩 120×260，top 带原点 y=5 → 模型 (100,10) 换算回整屏 ≈ (100,15)
    const closeTaps = h.taps.filter((t) => Math.abs(t.x - 100) <= 6 && Math.abs(t.y - 15) <= 6);
    assert.equal(
      closeTaps.length,
      1,
      `静止帧第一次点假叉 changed=false 已入黑名单，后续绝不能再点同位，实际 ${closeTaps.length} 次`,
    );
    assert.ok(
      h.infos.some((i) => i.message.includes("模型报的叉位置已拉黑")),
      "第二轮起模型再报同位必须走拉黑闸并落日志",
    );
    assert.ok(lookCount >= 2, `模型至少被问过 2 次才有拦截证据（实际 ${lookCount} 次）`);
    assert.ok(
      h.restarts() >= 1,
      "假叉被拦后该广告按既有契约走超时→返回键→重启脱困",
    );
  } finally {
    h.restore();
  }
});

void suite.run();