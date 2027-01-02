/**
 * 首页弹层清理测试：用截图像素判断「今日任務」三个图标是否可见，
 * 图标不全就点顶部蒙层，连点最多 3 次；干净后不再乱点。
 */

import assert from "node:assert/strict";
import { createSuite } from "./helpers/assert";
import { cleanHome, homeLooksClean, pickRouletteBlob, recoverHome, scanTaskIcons } from "../src/main/automation/home-cleaner";
import { encodePngRgba, type RgbaImage } from "../src/main/automation/image-util";
import type { Logger } from "../src/main/core/logger";

const suite = createSuite("home-cleaner.test.ts");
const { test } = suite;

const WIDTH = 300;
const HEIGHT = 600;

/** 画一张首页截图：blueIcons 为 true 时在 62%~75% 高度画三个蓝色任务图标 */
function homeShot(blueIcons: boolean): Buffer {
  const image: RgbaImage = {
    width: WIDTH,
    height: HEIGHT,
    data: new Uint8Array(WIDTH * HEIGHT * 4).fill(245),
  };
  for (let i = 3; i < image.data.length; i += 4) {
    image.data[i] = 255;
  }
  if (blueIcons) {
    // 三个 60px 宽的蓝色块，中心分别位于 约 23% / 50% / 77% 宽度处
    paint(image, 40, 380, 100, 430, 60, 120, 230);
    paint(image, 120, 380, 180, 430, 60, 120, 230);
    paint(image, 200, 380, 260, 430, 60, 120, 230);
  }
  return encodePngRgba(image);
}

function paint(
  image: RgbaImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: number,
  g: number,
  b: number,
): void {
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * image.width + x) * 4;
      image.data[i] = r;
      image.data[i + 1] = g;
      image.data[i + 2] = b;
      image.data[i + 3] = 255;
    }
  }
}

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as Logger;

test("干净首页能扫到三个蓝色任务图标，蒙层遮挡时一个都扫不到", () => {
  const clean = scanTaskIcons(homeShot(true));
  assert.equal(clean.blobs.length, 3);
  assert.equal(clean.width, WIDTH);
  assert.equal(clean.height, HEIGHT);
  assert.equal(homeLooksClean(clean), true);

  const blocked = scanTaskIcons(homeShot(false));
  assert.equal(blocked.blobs.length, 0);
  assert.equal(homeLooksClean(blocked), false);
});

test("干净首页不点任何位置，直接用 0 次点击返回", async () => {
  let taps = 0;
  const result = await cleanHome({
    screenshot: async () => homeShot(true),
    humanTap: async () => {
      taps += 1;
      return true;
    },
    humanPause: async () => true,
    isStopped: () => false,
    logger: silentLogger,
  });
  assert.equal(result.clean, true);
  assert.equal(result.taps, 0);
  assert.equal(taps, 0);
});

test("有弹层时点击顶部蒙层区域，点掉后看到三个图标即判定干净", async () => {
  let current = homeShot(false);
  const points: Array<{ x: number; y: number; purpose: string }> = [];
  const statuses: string[] = [];
  const result = await cleanHome(
    {
      screenshot: async () => current,
      humanTap: async (x, y, purpose) => {
        points.push({ x, y, purpose });
        current = homeShot(true);
        return true;
      },
      humanPause: async () => true,
      isStopped: () => false,
      logger: silentLogger,
    },
    { onStatus: (message) => statuses.push(message) },
  );
  assert.equal(result.clean, true);
  assert.equal(result.taps, 1);
  assert.equal(points.length, 1);
  const point = points[0];
  assert.ok(point);
  assert.equal(point.purpose, "dismiss-popup");
  // 点的是顶部蒙层区域：水平 40%~60%，垂直 8%~10%
  assert.ok(point.x >= WIDTH * 0.39 && point.x <= WIDTH * 0.61, `x=${point.x}`);
  assert.ok(point.y >= HEIGHT * 0.07 && point.y <= HEIGHT * 0.11, `y=${point.y}`);
  assert.equal(statuses[0], "清理首页弹层（第 1 次）");
});

test("连续多个弹层：最多点三次，每次都重新检查画面", async () => {
  let shots = 0;
  let taps = 0;
  const result = await cleanHome({
    screenshot: async () => {
      shots += 1;
      return homeShot(false);
    },
    humanTap: async () => {
      taps += 1;
      return true;
    },
    humanPause: async () => true,
    isStopped: () => false,
    logger: silentLogger,
  });
  assert.equal(result.clean, false);
  assert.equal(result.taps, 3);
  assert.equal(taps, 3);
  assert.equal(shots, 4, "初始检查 1 次 + 每次点击后各检查 1 次");
});

test("第二个弹层点掉后变干净也能成功，不要求一次点完", async () => {
  let shotCount = 0;
  const result = await cleanHome({
    screenshot: async () => {
      shotCount += 1;
      // 第 1 次：被第一个弹层挡住；第 2 次：还有第二个；第 3 次：干净
      return homeShot(shotCount >= 3);
    },
    humanTap: async () => true,
    humanPause: async () => true,
    isStopped: () => false,
    logger: silentLogger,
  });
  assert.equal(result.clean, true);
  assert.equal(result.taps, 2);
});

test("重启恢复：应用未回前台时先等，回到前台且图标可见即成功，不乱点", async () => {
  let clock = 0;
  let foreground = "com.android.launcher";
  const taps: Array<{ x: number; y: number }> = [];
  const result = await recoverHome(
    {
      foregroundPackage: async () => {
        if (clock >= 2_000) {
          foreground = "com.nwz.ichampclient";
        }
        return foreground;
      },
      screenshot: async () => homeShot(true),
      humanTap: async (x, y) => {
        taps.push({ x, y });
        return true;
      },
      humanPause: async (ms?: number) => {
        clock += ms ?? 800;
        return true;
      },
      isStopped: () => false,
      logger: silentLogger,
      now: () => clock,
      maxWaitMs: 30_000,
    },
  );
  assert.equal(result, "ok");
  assert.equal(taps.length, 0);
});

test("重启恢复：冷启动初期不盲点，超过 4 秒仍被弹层挡住才点顶部蒙层", async () => {
  let clock = 0;
  let tapped = false;
  const taps: Array<{ x: number; y: number; at: number }> = [];
  const result = await recoverHome(
    {
      foregroundPackage: async () => "com.nwz.ichampclient",
      screenshot: async () => homeShot(tapped),
      humanTap: async (x, y) => {
        taps.push({ x, y, at: clock });
        tapped = true;
        return true;
      },
      humanPause: async (ms?: number) => {
        clock += ms ?? 800;
        return true;
      },
      isStopped: () => false,
      logger: silentLogger,
      now: () => clock,
      maxWaitMs: 30_000,
    },
  );
  assert.equal(result, "ok");
  assert.equal(taps.length, 1);
  const point = taps[0];
  assert.ok(point);
  assert.ok(point.at >= 4_000, `应等冷启动几秒后才点，实际 ${point.at}ms`);
  assert.ok(point.x >= WIDTH * 0.39 && point.x <= WIDTH * 0.61);
  assert.ok(point.y >= HEIGHT * 0.07 && point.y <= HEIGHT * 0.11);
});

test("重启恢复：一直停在非目标应用，超时返回 timeout", async () => {
  let clock = 0;
  const result = await recoverHome(
    {
      foregroundPackage: async () => "com.android.launcher",
      screenshot: async () => homeShot(false),
      humanTap: async () => true,
      humanPause: async (ms?: number) => {
        clock += ms ?? 800;
        return true;
      },
      isStopped: () => false,
      logger: silentLogger,
      now: () => clock,
      maxWaitMs: 5_000,
    },
  );
  assert.equal(result, "timeout");
});

/**
 * 轮盘簇挑选。
 *
 * ══ 真机回归（2026-12-21）══
 * 首页活动横幅的文字笔画被扫成第 4 个簇（x=688，屏宽 1236），
 * 旧规则「取中间下标」在偶数簇时选中假簇，点下去拉起浏览器。
 * 新规则取离屏幕中线最近的簇：假簇 688 距中线 618 差 70，
 * 真轮盘 621 差 3，必须选 621。
 */
test("轮盘挑选：偶数个簇时取离中线最近的，不取中间下标", () => {
  const blobs = [
    { cx: 189, cy: 1889 },
    { cx: 621, cy: 1889 },
    { cx: 688, cy: 1825 },
    { cx: 1047, cy: 1889 },
  ];
  const picked = pickRouletteBlob(blobs, 1236);
  assert.ok(picked);
  assert.equal(picked.cx, 621);
});

test("轮盘挑选：三个标准簇取中间", () => {
  const blobs = [
    { cx: 189, cy: 1889 },
    { cx: 618, cy: 1889 },
    { cx: 1047, cy: 1889 },
  ];
  const picked = pickRouletteBlob(blobs, 1236);
  assert.ok(picked);
  assert.equal(picked.cx, 618);
});

test("轮盘挑选：唯一簇偏离中线时放弃，不点出勤", () => {
  const picked = pickRouletteBlob([{ cx: 189, cy: 1889 }], 1236);
  assert.equal(picked, null);
});

test("轮盘挑选：两个簇时仍要求有居中的候选", () => {
  const picked = pickRouletteBlob(
    [
      { cx: 189, cy: 1889 },
      { cx: 1047, cy: 1889 },
    ],
    1236,
  );
  assert.equal(picked, null);
});

test("重启恢复：残留广告页压屏直接强启，不烧蒙层和错误弹窗配额", async () => {
  let clock = 0;
  let adOnScreen = true;
  let restarts = 0;
  let taps = 0;
  const result = await recoverHome(
    {
      foregroundPackage: async () => "com.nwz.ichampclient",
      foregroundWindow: async () =>
        adOnScreen
          ? "Window{u0 com.nwz.ichampclient/com.bytedance.sdk.openadsdk.activity.TTRewardWebActivity}"
          : "Window{u0 com.nwz.ichampclient/com.nwz.ichampclient.ui.xml.main.MainActivity}",
      restartApp: async () => {
        restarts += 1;
        adOnScreen = false;
      },
      screenshot: async () => homeShot(!adOnScreen),
      humanTap: async () => {
        taps += 1;
        return true;
      },
      humanPause: async (ms?: number) => {
        clock += ms ?? 800;
        return true;
      },
      isStopped: () => false,
      logger: silentLogger,
      now: () => clock,
      maxWaitMs: 30_000,
    },
  );
  assert.equal(result, "ok");
  assert.equal(restarts, 1, "应强启一次清掉广告页");
  assert.equal(taps, 0, "广告页上不该浪费蒙层点击");
});

test("重启恢复：MainActivity 窗口不误触发广告重启", async () => {
  let clock = 0;
  let restarts = 0;
  const result = await recoverHome(
    {
      foregroundPackage: async () => "com.nwz.ichampclient",
      foregroundWindow: async () =>
        "Window{u0 com.nwz.ichampclient/com.nwz.ichampclient.ui.xml.main.MainActivity}",
      restartApp: async () => {
        restarts += 1;
      },
      screenshot: async () => homeShot(true),
      humanTap: async () => true,
      humanPause: async (ms?: number) => {
        clock += ms ?? 800;
        return true;
      },
      isStopped: () => false,
      logger: silentLogger,
      now: () => clock,
      maxWaitMs: 30_000,
    },
  );
  assert.equal(result, "ok");
  assert.equal(restarts, 0);
});

/* ---------------- 「抱歉，发生了错误」弹窗（节点/网络异常） ---------------- */

/** 拼一段含错误弹窗的 uiautomator XML（带再试一次按钮） */
function errorDialogXml(withButton = true): string {
  const button = withButton
    ? '<node text="再试一次" clickable="true" bounds="[620,1030][920,1150]" />'
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node text="抱歉，发生了错误。请再试一次。" clickable="false" bounds="[180,800][900,980]" />
  ${button}
</hierarchy>`;
}

test("重启恢复：错误弹窗第一帧点「再试一次」，节点恢复后正常收尾", async () => {
  let clock = 0;
  let dialogOnScreen = true;
  const taps: Array<{ x: number; y: number }> = [];
  let restarts = 0;
  const result = await recoverHome(
    {
      foregroundPackage: async () => "com.nwz.ichampclient",
      foregroundWindow: async () =>
        "Window{u0 com.nwz.ichampclient/com.nwz.ichampclient.ui.xml.main.MainActivity}",
      restartApp: async () => {
        restarts += 1;
      },
      dumpUiXml: async () => (dialogOnScreen ? errorDialogXml() : ""),
      screenshot: async () => homeShot(!dialogOnScreen),
      humanTap: async (x, y) => {
        taps.push({ x, y });
        dialogOnScreen = false; // 点「再试一次」后节点恢复，弹窗消失
        return true;
      },
      humanPause: async (ms?: number) => {
        clock += ms ?? 800;
        return true;
      },
      isStopped: () => false,
      logger: silentLogger,
      now: () => clock,
      maxWaitMs: 30_000,
    },
  );
  assert.equal(result, "ok");
  assert.equal(restarts, 0, "一次重试就恢复，不该动用冷启动");
  assert.equal(taps.length, 1);
  assert.deepEqual(taps[0], { x: 770, y: 1090 }, "点的是再试一次按钮中心");
});

test("重启恢复：错误弹窗连续两帧 → 立刻冷启动，不等 14 秒+4 次盲点启发式", async () => {
  let clock = 0;
  let restarts = 0;
  let restartAt = -1;
  let retryTaps = 0;
  let blindTaps = 0;
  /** 弹窗在第一次冷启动后消失 */
  let dialogGone = false;
  const result = await recoverHome(
    {
      foregroundPackage: async () => "com.nwz.ichampclient",
      foregroundWindow: async () =>
        "Window{u0 com.nwz.ichampclient/com.nwz.ichampclient.ui.xml.main.MainActivity}",
      restartApp: async () => {
        restarts += 1;
        restartAt = clock;
        dialogGone = true;
      },
      dumpUiXml: async () => (dialogGone ? "" : errorDialogXml()),
      screenshot: async () => homeShot(dialogGone),
      humanTap: async (x, y) => {
        if (x === 770 && y === 1090) {
          retryTaps += 1; // 点的是「再试一次」按钮
        } else {
          blindTaps += 1; // 顶部蒙层盲点
        }
        return true;
      },
      humanPause: async (ms?: number) => {
        clock += ms ?? 800;
        return true;
      },
      isStopped: () => false,
      logger: silentLogger,
      now: () => clock,
      maxWaitMs: 60_000,
    },
  );
  assert.equal(result, "ok");
  assert.equal(retryTaps, 1, "第一帧只点一次再试一次");
  assert.ok(restarts >= 1, "第二帧仍在时应立刻冷启动");
  /** 旧启发式要 14 秒+4 次盲点才定罪；新逻辑 ~9 秒内冷启动，盲点≤2 */
  assert.ok(blindTaps <= 2, `不该走满 4 次蒙层盲点，实际 ${blindTaps} 次`);
  assert.ok(restartAt >= 0 && restartAt < 14_000, `冷启动不该等到 14 秒启发式，实际 ${restartAt}ms`);
});

test("任务起点：首页挂着错误弹窗时 cleanHome 点再试一次后恢复", async () => {
  let dialogOnScreen = true;
  const taps: Array<{ x: number; y: number }> = [];
  const result = await cleanHome(
    {
      screenshot: async () => homeShot(!dialogOnScreen),
      humanTap: async (x, y) => {
        taps.push({ x, y });
        dialogOnScreen = false;
        return true;
      },
      humanPause: async () => true,
      isStopped: () => false,
      logger: silentLogger,
      dumpUiXml: async () => (dialogOnScreen ? errorDialogXml() : ""),
    },
    // 蒙层盲点先禁用：直接考察 dumpUiXml 兜底段的错误弹窗识别
    { maxTaps: 0 },
  );
  assert.equal(result.clean, true);
  assert.equal(taps.length, 1, "只点再试一次按钮，不烧蒙层盲点");
  assert.deepEqual(taps[0], { x: 770, y: 1090 });
});

/* ---------------- 「您在哪一年出生？」年龄验证弹窗（2027-01-02 第十七轮实测） ---------------- */

/** 拼一段含年龄验证弹窗的 uiautomator XML（第十七轮真机 dump 简化） */
function ageVerifyXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node text="您在哪一年出生？" clickable="false" bounds="[44,333][1036,419]" />
  <node text="出生日期仅用于确认是否适合使用本服务。" clickable="false" bounds="[44,502][1036,630]" />
  <node text="2013" clickable="false" bounds="[221,949][397,1081]" />
</hierarchy>`;
}

test("任务起点：首页卡在年龄验证弹窗时 cleanHome 识别并返回 ageVerify，不乱点蒙层", async () => {
  let taps = 0;
  const result = await cleanHome(
    {
      screenshot: async () => homeShot(false),
      humanTap: async () => {
        taps += 1;
        return true;
      },
      humanPause: async () => true,
      isStopped: () => false,
      logger: silentLogger,
      dumpUiXml: async () => ageVerifyXml(),
    },
    { maxTaps: 0 },
  );
  assert.equal(result.clean, false);
  assert.equal(result.ageVerify, true, "必须识别出年龄验证弹窗，否则用户看不出被谁挡住");
  assert.equal(taps, 0, "年龄页不该烧蒙层盲点");
});

test("重启恢复：年龄验证弹窗优先于错误弹窗判据，直接停止不空烧冷启动", async () => {
  let clock = 0;
  let restarts = 0;
  const result = await recoverHome(
    {
      foregroundPackage: async () => "com.nwz.ichampclient",
      foregroundWindow: async () =>
        "Window{u0 com.nwz.ichampclient/com.nwz.ichampclient.ui.xml.main.MainActivity}",
      restartApp: async () => {
        restarts += 1;
      },
      dumpUiXml: async () => ageVerifyXml(),
      screenshot: async () => homeShot(false),
      humanTap: async () => true,
      humanPause: async (ms?: number) => {
        clock += ms ?? 800;
        return true;
      },
      isStopped: () => false,
      logger: silentLogger,
      now: () => clock,
      maxWaitMs: 30_000,
    },
  );
  assert.equal(result, "timeout");
  assert.equal(restarts, 0, "年龄页不是网络错误，冷启动重启解决不了，不该动用重启配额");
});

void suite.run();
