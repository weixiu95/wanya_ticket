/**
 * 广告入口等待测试：受 VPN/网络影响时，点了观看并不代表已经进入广告。
 * 覆盖：正在找广告提示、广告不足弹窗、已进入广告 Activity、超时判定。
 */

import assert from "node:assert/strict";
import { createSuite } from "./helpers/assert";
import {
  AD_INSUFFICIENT_WAITS_MS,
  isAdActivityDescription,
  NO_ADS_ERROR_MESSAGE,
  readAdEntryHint,
  waitForAdStart,
  waitForAdStartWithRetry,
  type AdStartDeps,
} from "../src/main/automation/ad-entry";
import { encodePngRgba, type RgbaImage } from "../src/main/automation/image-util";
import type { UiNode } from "../src/shared/api";
import type { Logger } from "../src/main/core/logger";

const suite = createSuite("ad-entry.test.ts");
const { test } = suite;

function node(text: string, x = 100, y = 100, width = 300, height = 80): UiNode {
  return {
    index: 0,
    text,
    desc: "",
    resourceId: "",
    className: "android.widget.TextView",
    clickable: true,
    x,
    y,
    width,
    height,
  };
}

function shot(width = 100, height = 200): Buffer {
  const image: RgbaImage = {
    width,
    height,
    data: new Uint8Array(width * height * 4).fill(255),
  };
  return encodePngRgba(image);
}

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as Logger;

function baseDeps(overrides: Partial<AdStartDeps>): AdStartDeps {
  let clock = 0;
  return {
    isStopped: () => false,
    foregroundDescription: async () => "Window{abc u0 com.nwz.ichampclient/.MainActivity}",
    humanTap: async () => true,
    humanPause: async (ms?: number) => {
      clock += ms ?? 800;
      return true;
    },
    logger: silentLogger,
    now: () => clock,
    maxWaitMs: 30_000,
    ...overrides,
  };
}

test("「正在尋找最佳廣告，請再等一下!」识别为找广告，不是广告不足", () => {
  const hint = readAdEntryHint([node("正在尋找最佳廣告，請再等一下!")]);
  assert.ok(hint);
  assert.equal(hint.state, "searching");
  assert.equal(hint.confirm, null);
});

test("简体「正在寻找最佳广告，请再等一下！」同样识别", () => {
  const hint = readAdEntryHint([node("正在寻找最佳广告，请再等一下！")]);
  assert.ok(hint);
  assert.equal(hint.state, "searching");
});

test("「抱歉。廣告不足。請在幾分鐘後再試一次。」识别为广告不足并带确认按钮", () => {
  const hint = readAdEntryHint([
    node("抱歉。廣告不足。請在幾分鐘後再試一次。"),
    node("確認", 300, 1200, 500, 140),
  ]);
  assert.ok(hint);
  assert.equal(hint.state, "insufficient");
  assert.ok(hint.confirm);
  assert.equal(hint.confirm.text, "確認");
});

test("普通轮盘页面文字不是找广告也不是广告不足", () => {
  assert.equal(
    readAdEntryHint([node("觀看廣告並玩輪盤。"), node("重試：4秒")]),
    null,
  );
});

test("前台是广告 Activity 时立即判定已进入广告，不截图不点击", () => {
  assert.equal(
    isAdActivityDescription("Window{20c5a01 u0 com.nwz.ichampclient/com.fyber.inneractive.sdk.activities.InneractiveFullscreenAdActivity}"),
    true,
  );
  assert.equal(
    isAdActivityDescription("Window{abc u0 com.nwz.ichampclient/.MainActivity}"),
    false,
  );
});

test("Unity 广告页 FullScreenWebViewDisplay 也判为已进入广告", () => {
  assert.equal(
    isAdActivityDescription(
      "Window{a38774c u0 com.nwz.ichampclient/com.unity3d.ads.adplayer.FullScreenWebViewDisplay}",
    ),
    true,
  );
});

/**
 * 真机实测（2026-12-25 小米用户，韩国节点）：Meta Audience Network
 * 全屏视频广告播了 60 秒，Activity 名单没收录 → 误判「无广告」中断。
 */
test("Meta Audience Network 广告 Activity 判为已进入广告", () => {
  assert.equal(
    isAdActivityDescription(
      "Window{9f1c2d3 u0 com.nwz.ichampclient/com.facebook.ads.internal.browserview.BrowserActivity}",
    ),
    true,
  );
  assert.equal(
    isAdActivityDescription(
      "Window{1a2b3c4 u0 com.nwz.ichampclient/com.facebook.ads.AdActivity}",
    ),
    true,
  );
});

test("视觉连续两次判定 ad：确认进入广告（名单外 SDK 兜底）", async () => {
  let call = 0;
  const result = await waitForAdStart(
    baseDeps({
      maxWaitMs: 30_000,
      screenshot: async () => shot(),
      aiClassify: async () => {
        call += 1;
        return { state: "ad", confirm: null };
      },
    }),
  );
  assert.equal(result.state, "ad");
  assert.equal(call, 2, "第一次 ad 只记账，第二次连续确认才放行");
});

test("视觉判 ad 后又回到 searching：连续计数清零，不误开广告", async () => {
  const seq: Array<"ad" | "searching"> = ["ad", "searching", "ad", "searching", "ad", "searching"];
  let call = 0;
  const result = await waitForAdStart(
    baseDeps({
      maxWaitMs: 20_000,
      screenshot: async () => shot(),
      aiClassify: async () => {
        const state = seq[Math.min(call, seq.length - 1)];
        call += 1;
        return { state, confirm: null };
      },
    }),
  );
  assert.equal(result.state, "timeout", "ad 从不连续出现两次，绝不能误判进入广告");
});

test("一直在找广告、从未进广告：超时返回 timeout，不会被当成已进入广告", async () => {
  let taps = 0;
  let visionCalls = 0;
  const result = await waitForAdStart(
    baseDeps({
      maxWaitMs: 5_000,
      screenshot: async () => shot(),
      aiClassify: async () => {
        visionCalls += 1;
        return { state: "searching", confirm: null };
      },
      humanTap: async () => {
        taps += 1;
        return true;
      },
    }),
  );
  assert.equal(result.state, "timeout");
  assert.equal(taps, 0, "找广告阶段不能乱点");
  assert.ok(visionCalls >= 1, "应至少做过一次画面识别");
});

test("画面识别到广告不足：点确认按钮后返回 no-ads，坐标按归一化换算", async () => {
  const taps: Array<{ x: number; y: number }> = [];
  const statuses: string[] = [];
  const result = await waitForAdStart(
    baseDeps({
      screenshot: async () => shot(200, 400),
      aiClassify: async () => ({ state: "insufficient", confirm: [500, 750] }),
      humanTap: async (x, y) => {
        taps.push({ x, y });
        return true;
      },
      onStatus: (message) => statuses.push(message),
    }),
  );
  assert.equal(result.state, "no-ads");
  assert.equal(taps.length, 1);
  assert.deepEqual(taps[0], { x: 100, y: 300 });
  assert.ok(statuses.some((text) => text.includes("没有可播放的广告")));
  assert.equal(NO_ADS_ERROR_MESSAGE, "无广告，建议更换节点再重试");
});

test("先出现找广告提示，随后才弹广告不足：识别为 no-ads 并关掉弹窗", async () => {
  let call = 0;
  const taps: Array<{ x: number; y: number }> = [];
  const result = await waitForAdStart(
    baseDeps({
      screenshot: async () => shot(100, 200),
      aiClassify: async () => {
        call += 1;
        if (call === 1) {
          return { state: "searching", confirm: null };
        }
        return { state: "insufficient", confirm: [500, 500] };
      },
      humanTap: async (x, y) => {
        taps.push({ x, y });
        return true;
      },
    }),
  );
  assert.equal(result.state, "no-ads");
  assert.ok(call >= 2);
  assert.equal(taps.length, 1);
  assert.deepEqual(taps[0], { x: 50, y: 100 });
});

test("未配置视觉模型时改用控件树识别广告不足并点确认", async () => {
  const taps: Array<{ x: number; y: number }> = [];
  const result = await waitForAdStart(
    baseDeps({
      dumpNodes: async () => [node("抱歉。廣告不足。請在幾分鐘後再試一次。"), node("確認", 200, 900, 400, 100)],
      humanTap: async (x, y) => {
        taps.push({ x, y });
        return true;
      },
    }),
  );
  assert.equal(result.state, "no-ads");
  assert.equal(taps.length, 1);
  assert.deepEqual(taps[0], { x: 400, y: 950 });
});

test("视觉模型调用失败（中转超时/报错）时退回控件树，仍能识别广告不足并关弹窗", async () => {
  const taps: Array<{ x: number; y: number }> = [];
  const result = await waitForAdStart(
    baseDeps({
      screenshot: async () => shot(),
      aiClassify: async () => {
        throw new Error("relay timeout");
      },
      dumpNodes: async () => [node("抱歉。廣告不足。請在幾分鐘後再試一次。"), node("確認", 200, 900, 400, 100)],
      humanTap: async (x, y) => {
        taps.push({ x, y });
        return true;
      },
    }),
  );
  assert.equal(result.state, "no-ads");
  assert.equal(taps.length, 1);
  assert.deepEqual(taps[0], { x: 400, y: 950 });
});

test("等待途中进入广告 Activity：返回 ad", async () => {
  let calls = 0;
  const result = await waitForAdStart(
    baseDeps({
      maxWaitMs: 10_000,
      foregroundDescription: async () => {
        calls += 1;
        return calls >= 2
          ? "Window{20c5a01 u0 com.nwz.ichampclient/com.fyber.inneractive.sdk.activities.InneractiveFullscreenAdActivity}"
          : "Window{abc u0 com.nwz.ichampclient/.MainActivity}";
      },
      screenshot: async () => shot(),
      aiClassify: async () => ({ state: "searching", confirm: null }),
    }),
  );
  assert.equal(result.state, "ad");
});

/**
 * ══ 契约（2026-12-25 16:55 游戏券第 3 轮，用户截图取证）══
 * 旧版：retryTap 一次找不到按钮（广告不足弹窗关掉后进入 74 秒冷却，
 * 按钮变灰）就立即中止，红字谎称「五次等待点击尝试均无广告」，
 * 实际只等了 1 次 15 秒。
 * 新版：按钮没点到就不看广告画面（没点按钮不会有新广告），直接换
 * 下一档更长的等待再试；五档 15/30/60/180/300 秒必须全部走完才允许
 * 返回 no-ads。
 */
test("广告不足且按钮一直点不到：五档梯度全部走完才放弃，累计等待≥585秒", async () => {
  let waitedMs = 0;
  let retryCalls = 0;
  const result = await waitForAdStartWithRetry(
    baseDeps({
      screenshot: async () => shot(200, 400),
      aiClassify: async () => ({ state: "insufficient", confirm: [500, 750] }),
      humanPause: async (ms?: number) => {
        waitedMs += ms ?? 800;
        return true;
      },
      // waitForAdStart 的轮询时钟必须跟着 humanPause 走，否则永远不超时
      now: () => waitedMs,
    }),
    async () => {
      retryCalls += 1;
      return false;
    },
  );
  assert.equal(result.state, "no-ads");
  assert.equal(retryCalls, AD_INSUFFICIENT_WAITS_MS.length, "五档每档都要试一次点击");
  assert.ok(
    waitedMs >= AD_INSUFFICIENT_WAITS_MS.reduce((a, b) => a + b, 0),
    `总等待必须走满梯度（≥585秒），实际 ${waitedMs}ms`,
  );
});

test("重试点击第一次失败（冷却中）、第二次成功进广告：返回 ad", async () => {
  let round = 0;
  let retryCalls = 0;
  const result = await waitForAdStartWithRetry(
    baseDeps({
      foregroundDescription: async () =>
        retryCalls >= 2
          ? "Window{20c5a01 u0 com.nwz.ichampclient/com.fyber.inneractive.sdk.activities.InneractiveFullscreenAdActivity}"
          : "Window{abc u0 com.nwz.ichampclient/.MainActivity}",
      screenshot: async () => shot(200, 400),
      aiClassify: async () => {
        round += 1;
        return { state: "insufficient", confirm: [500, 750] };
      },
    }),
    async () => {
      retryCalls += 1;
      // 第 1 次：冷却中按钮变灰，点不到；第 2 次：按钮恢复，点成功
      return retryCalls >= 2;
    },
  );
  assert.equal(result.state, "ad");
  assert.equal(retryCalls, 2);
});

/**
 * ══ 契约（2026-12-28 13:48 荣耀Magic9 轮盘第 2 支，用户截图取证）══
 * 旧外壳把 waitForAdStart 的 timeout 当终局直接返回：关掉「廣告不足」
 * 弹窗后按钮进入「重試：60秒」冷却，retryTap 点到灰按钮没反应，
 * 等待循环盯着一张「既不是广告也不是弹窗」的冷却页空转到 62 秒超时
 * → 上层红字谎称「五次等待点击尝试均无广告」，实际只等了 1 次 15 秒。
 * 新契约：timeout 与 no-ads 同走五档梯度；冷却页在第 2 档等完后
 * 按钮恢复，正常进广告。
 */
test("等待超时（冷却页无广告）也进梯度重试：第 2 档按钮恢复后进广告", async () => {
  let waitedMs = 0;
  let retryCalls = 0;
  const result = await waitForAdStartWithRetry(
    baseDeps({
      // 画面永远「其它」：不弹广告不足、也不进广告 → waitForAdStart 只能超时
      screenshot: async () => shot(200, 400),
      aiClassify: async () => ({ state: "other", confirm: null }),
      maxWaitMs: 8_000,
      humanPause: async (ms?: number) => {
        waitedMs += ms ?? 800;
        return true;
      },
      now: () => waitedMs,
      foregroundDescription: async () =>
        retryCalls >= 2
          ? "Window{20c5a01 u0 com.nwz.ichampclient/com.fyber.inneractive.sdk.activities.InneractiveFullscreenAdActivity}"
          : "Window{abc u0 com.nwz.ichampclient/.MainActivity}",
    }),
    async () => {
      retryCalls += 1;
      // 第 1 次重试点在冷却里的灰按钮（点了没广告），第 2 次按钮恢复
      return true;
    },
  );
  assert.equal(result.state, "ad", "timeout 不再一票终局，梯度走完照样能进广告");
  assert.equal(retryCalls, 2);
  assert.ok(waitedMs >= AD_INSUFFICIENT_WAITS_MS[0], "至少等满第一档 15 秒");
});

test("超时+按钮始终点不到：五档梯度全部走完才放弃，返回的仍是超时态", async () => {
  let waitedMs = 0;
  let retryCalls = 0;
  const result = await waitForAdStartWithRetry(
    baseDeps({
      screenshot: async () => shot(200, 400),
      aiClassify: async () => ({ state: "other", confirm: null }),
      maxWaitMs: 5_000,
      humanPause: async (ms?: number) => {
        waitedMs += ms ?? 800;
        return true;
      },
      now: () => waitedMs,
    }),
    async () => {
      retryCalls += 1;
      return false;
    },
  );
  assert.equal(result.state, "timeout");
  assert.equal(retryCalls, AD_INSUFFICIENT_WAITS_MS.length, "五档每档都要试一次点击");
  assert.ok(
    waitedMs >= AD_INSUFFICIENT_WAITS_MS.reduce((a, b) => a + b, 0),
    `梯度等待必须走满（≥585秒），实际 ${waitedMs}ms`,
  );
});

test("quotaExhausted 钩子：额度用满立刻停止梯度，不再空等", async () => {
  /**
   * ══ 真机实测（2026-12-29 17:45 游戏券第 10 轮，用户录屏取证）══
   * 最后一支到账延迟没弹窗 → 上层回退重打 → 按钮 (10/10) 变灰 →
   * 被当「广告不足」走五档梯度白等约 10 分钟。
   * 新契约：调用方注入 quotaExhausted，每档等待前核对；答 true
   * 立刻返回 exhausted（本阶段正常结束），一次梯度等待都不发生。
   */
  let waitedMs = 0;
  let retryCalls = 0;
  const result = await waitForAdStartWithRetry(
    baseDeps({
      screenshot: async () => shot(200, 400),
      aiClassify: async () => ({ state: "insufficient", confirm: [500, 750] }),
      humanPause: async (ms?: number) => {
        waitedMs += ms ?? 800;
        return true;
      },
      now: () => waitedMs,
      quotaExhausted: async () => true,
    }),
    async () => {
      retryCalls += 1;
      return false;
    },
  );
  assert.equal(result.state, "exhausted");
  assert.equal(retryCalls, 0, "额度用满后一次重试点击都不该发生");
  assert.ok(
    waitedMs < AD_INSUFFICIENT_WAITS_MS[0],
    `不该进入第一档 15 秒等待，实际累计 ${waitedMs}ms`,
  );
});

test("quotaExhausted 答 false：梯度照旧走完（钩子不改变既有行为）", async () => {
  let waitedMs = 0;
  let retryCalls = 0;
  const result = await waitForAdStartWithRetry(
    baseDeps({
      screenshot: async () => shot(200, 400),
      aiClassify: async () => ({ state: "insufficient", confirm: [500, 750] }),
      humanPause: async (ms?: number) => {
        waitedMs += ms ?? 800;
        return true;
      },
      now: () => waitedMs,
      quotaExhausted: async () => false,
    }),
    async () => {
      retryCalls += 1;
      return false;
    },
  );
  assert.equal(result.state, "no-ads");
  assert.equal(retryCalls, AD_INSUFFICIENT_WAITS_MS.length);
});

/* ---------------- 服务器错误弹窗（TLS 握手失败 / 502） ---------------- */

test("「抱歉，发生了错误。请再试一次」识别为 error 并带再试一次按钮", () => {
  const hint = readAdEntryHint([
    node("抱歉，发生了错误。请再试一次。"),
    node("再试一次", 620, 1030, 300, 120),
    node("取消", 260, 1030, 300, 120),
  ]);
  assert.ok(hint);
  assert.equal(hint.state, "error");
  assert.ok(hint.confirm);
  assert.equal(hint.confirm.text, "再试一次");
});

test("繁体 + server error 后缀变体同样识别", () => {
  const hint = readAdEntryHint([
    node("抱歉，發生了錯誤，請再試一次。\n(server error. status code:502)"),
    node("確認", 300, 1200, 500, 140),
  ]);
  assert.ok(hint);
  assert.equal(hint.state, "error");
});

test("单独的「再试一次」按钮不误报错误弹窗（普通轮盘页不受影响）", () => {
  assert.equal(
    readAdEntryHint([node("觀看廣告並玩輪盤。"), node("再试一次", 500, 500)]),
    null,
  );
});

test("视觉连续报 error：第一次点再试一次，第二次立刻返回 server-error", async () => {
  const taps: Array<{ x: number; y: number }> = [];
  let classifyCalls = 0;
  const result = await waitForAdStart(
    baseDeps({
      screenshot: async () => shot(1000, 2000),
      aiClassify: async () => {
        classifyCalls += 1;
        return { state: "error", confirm: [700, 520] };
      },
      humanTap: async (x: number, y: number) => {
        taps.push({ x, y });
        return true;
      },
    }),
  );
  assert.equal(result.state, "server-error");
  assert.equal(classifyCalls, 2, "第二次确认后必须立刻返回，不再空转");
  assert.equal(taps.length, 1, "第一次只点一次再试一次");
  assert.deepEqual(taps[0], { x: 700, y: 1040 }, "归一化坐标按截图尺寸换算");
});

test("无视觉模型时控件树连续两帧报 error：同样返回 server-error", async () => {
  const nodes = [
    node("抱歉，发生了错误。请再试一次。"),
    node("再试一次", 620, 1030, 300, 120),
  ];
  const result = await waitForAdStart(
    baseDeps({
      dumpNodes: async () => nodes,
      humanTap: async () => true,
    }),
  );
  assert.equal(result.state, "server-error");
});

test("server-error 不进广告不足五档梯度：外壳直接放行", async () => {
  let waitedMs = 0;
  let retryCalls = 0;
  const result = await waitForAdStartWithRetry(
    baseDeps({
      screenshot: async () => shot(200, 400),
      aiClassify: async () => ({ state: "error", confirm: null }),
      humanPause: async (ms?: number) => {
        waitedMs += ms ?? 800;
        return true;
      },
      now: () => waitedMs,
    }),
    async () => {
      retryCalls += 1;
      return true;
    },
  );
  assert.equal(result.state, "server-error");
  assert.equal(retryCalls, 0, "服务器错误不该走观看按钮梯度重试");
  assert.ok(
    waitedMs < AD_INSUFFICIENT_WAITS_MS[0],
    `不该进入第一档 15 秒等待，实际累计 ${waitedMs}ms`,
  );
});

test("梯度等待期间广告弹出：立即改判 ad，不再空睡下一档（2027-01-02 自1.log）", async () => {
  let waitedMs = 0;
  let retryCalls = 0;
  const result = await waitForAdStartWithRetry(
    baseDeps({
      // waitForAdStart 先看到「广告不足」返回 no-ads（约 3 秒），进梯度
      // 第一档 15 秒等待后，等待进行到 ≈11 秒时广告才真正弹出
      foregroundDescription: async () =>
        waitedMs >= 10_000
          ? "Window{9f u0 com.nwz.ichampclient/com.applovin.adview.AppLovinFullscreenImmersiveActivity}"
          : "Window{abc u0 com.nwz.ichampclient/.MainActivity}",
      screenshot: async () => shot(200, 400),
      aiClassify: async () => ({ state: "insufficient", confirm: [500, 750] }),
      humanPause: async (ms?: number) => {
        waitedMs += ms ?? 800;
        return true;
      },
      now: () => waitedMs,
    }),
    async () => {
      retryCalls += 1;
      return true;
    },
  );
  assert.equal(result.state, "ad");
  assert.equal(retryCalls, 0, "广告已弹出就不该再点观看按钮");
  assert.ok(
    waitedMs < AD_INSUFFICIENT_WAITS_MS[0] + 10_000,
    `必须在第一档 15 秒睡满前醒来接管广告，实际累计 ${waitedMs}ms`,
  );
});

void suite.run();
