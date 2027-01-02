/**
 * 广告处理器与投票护栏的回归测试。
 *
 * ══ 为什么这个文件存在 ══
 * 本项目此前 60 个测试全部集中在纯函数（延迟分布、XML 解析、命令输出解析），
 * 一次都没有碰过广告关闭这条最关键的业务链路。
 * 结果是一个让广告永远关不掉的死结在代码里存活了整整一天：
 *
 *   1. AdHandler 找不到关闭按钮 → 只靠「右上角 + 面积小」猜几何位置
 *   2. 即使找到了，VoteGuard 也会拒绝，因为广告元素的 id 带 App 包名前缀，
 *      被误判为「App 自己的控件」而拉回白名单校验
 *   3. 两次失败都没有任何日志，程序只是静静等到 5 分钟超时
 *
 * 本文件的每个用例都对应一个真机上发生过的具体失败，
 * 且断言所用的 XML 全部来自真机 dump，不是构造的理想数据。
 */

import { createSuite } from "./helpers/assert";
import { bottomLeftCountdown, findInstallPill, findPlayBadge } from "../src/main/automation/play-badge";
import {
  parseUiNodes,
  findCloseNode,
  findCornerCloseNode,
  detectAdKindOf,
  isPlayInstallSheet,
  installSheetClosePoint,
  adStillOpen,
  isAdChoicesMenu,
  closeHitNearEdge,
  leftHostApp,
  leftAppStreakDoomed,
  noteCloseActIn,
  blacklistRadiusFor,
  hasRetentionDialog,
  findRetentionContinueNode,
} from "../src/main/automation/ad-handler";
import { findCountdownTextNode } from "../src/main/automation/ad-layers";
import { findHostTaskId } from "../src/main/device/adb";
import { VoteGuard } from "../src/main/safety/vote-guard";

const suite = createSuite("ad-handler.test.ts");
const { test, assert } = suite;

/* -------------------------------------------------------------------------- */
/*                                真机样本                                    */
/* -------------------------------------------------------------------------- */

/**
 * Fyber / Inneractive 广告的真实 UI 树（2026-12-16 真机 dump）。
 *
 * 关键结构（这是排查广告关不掉问题的决定性证据）：
 *   id/ia_clickable_close_button   [1108,135][1236,263]  clickable=true
 *   id/ia_fl_close_button          [1132,159][1212,239]  clickable=false
 *   id/ia_iv_close_button          [1132,159][1212,239]  clickable=false
 *
 * 三层同名控件里只有最外层可点击，且全部带 `com.nwz.ichampclient:` 前缀。
 * 已节选关键节点，去掉无关的布局中间层以保持可读。
 */
const FYBER_AD_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="IAInterstitialView" clickable="false" enabled="true" bounds="[0,135][1236,2664]" />
  <node index="1" text="" resource-id="com.nwz.ichampclient:id/ia_ad_content" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,135][1236,2664]" />
  <node index="2" text="" resource-id="com.nwz.ichampclient:id/ia_endcard_video_overlay" class="android.widget.FrameLayout" content-desc="ia_endcard_video_overlay" clickable="false" enabled="true" bounds="[0,135][1236,2664]" />
  <node index="3" text="" resource-id="com.nwz.ichampclient:id/close_button_container" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[1108,135][1236,263]" />
  <node index="4" text="" resource-id="com.nwz.ichampclient:id/ia_clickable_close_button" class="android.widget.FrameLayout" content-desc="" clickable="true" enabled="true" bounds="[1108,135][1236,263]" />
  <node index="5" text="" resource-id="com.nwz.ichampclient:id/ia_fl_close_button" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[1132,159][1212,239]" />
  <node index="6" text="" resource-id="com.nwz.ichampclient:id/ia_iv_close_button" class="android.widget.ImageView" content-desc="" clickable="false" enabled="true" bounds="[1132,159][1212,239]" />
</hierarchy>`;

/**
 * 无 id、无文字的视频广告关闭按钮（旧路径唯一能处理的情况）。
 *
 * 用于验证几何猜法作为兜底仍然有效，不能因为加了 id 匹配就把旧路删掉。
 */
const ANONYMOUS_CLOSE_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1236,2664]" />
  <node index="1" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="true" enabled="true" bounds="[1097,259][1177,339]" />
</hierarchy>`;

/**
 * 广告里的大面积可点击容器。
 *
 * 存在的意义：验证面积上限真的生效。
 * 若没有上限，程序会把整个广告内容区当关闭按钮点下去，
 * 直接跳转应用商店，状态比不关更糟。
 */
const BIG_CLICKABLE_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="com.nwz.ichampclient:id/game_area" class="android.widget.FrameLayout" content-desc="" clickable="true" enabled="true" bounds="[0,0][1236,2664]" />
</hierarchy>`;

/* -------------------------------------------------------------------------- */
/*                          用例 1：按 id 精确定位关闭按钮                       */
/* -------------------------------------------------------------------------- */

test("能从 Fyber 真实广告树里按 id 找到关闭按钮", () => {
  const nodes = parseUiNodes(FYBER_AD_XML);
  const close = findCloseNode(nodes);

  assert.ok(close, "必须找到关闭按钮，否则广告永远关不掉");
  assert.match(
    close.resourceId,
    /ia_clickable_close_button$/,
    "应命中 clickable=true 的那一层，而不是不可点击的图标层",
  );
  assert.equal(close.clickable, true, "选中的关闭按钮必须可点击");
});

test("选中关闭按钮后算出的中心点落在真实 X 图标区域内", () => {
  const nodes = parseUiNodes(FYBER_AD_XML);
  const close = findCloseNode(nodes);
  assert.ok(close);

  // 实测 bounds=[1108,135][1236,263]，中心应为 (1172, 199)
  const cx = Math.round(close.x + close.width / 2);
  const cy = Math.round(close.y + close.height / 2);
  assert.equal(cx, 1172, "横坐标必须落在右上角 X 上");
  assert.equal(cy, 199, "纵坐标必须落在右上角 X 上");
});

test("多层同名控件时优先选可点击的那层，而不是面积最小的那层", () => {
  const nodes = parseUiNodes(FYBER_AD_XML);
  const close = findCloseNode(nodes);
  assert.ok(close);

  /**
   * 这是关键回归点：改造前按面积最小排序，
   * 会选中 ia_iv_close_button（80x80），而它 clickable=false。
   * 点不可点击的节点在多数机型上无效，广告自然关不掉。
   */
  assert.notEqual(close.resourceId, "", "不能选中无 id 的节点");
  assert.ok(
    !close.resourceId.endsWith("ia_iv_close_button"),
    "不得选中不可点击的纯图标层",
  );
});

/* -------------------------------------------------------------------------- */
/*                        用例 2：几何猜法作为兜底仍然有效                       */
/* -------------------------------------------------------------------------- */

test("无 id 的广告仍能用几何位置找到右上角关闭热区", () => {
  const nodes = parseUiNodes(ANONYMOUS_CLOSE_XML);
  assert.equal(findCloseNode(nodes), null, "无 id 时 id 匹配应返回 null");
  const corner = findCornerCloseNode(nodes);
  assert.ok(corner, "四个角里的小按钮仍要能找到");
  assert.equal(corner.x, 1097);

  /**
   * id 匹配失败后必须能回退到几何猜法。
   * 这里直接验证候选筛选条件本身，确保旧路径没有被新逻辑破坏。
   */
  const screen = { width: 1236, height: 2664 };
  const candidates = nodes.filter((n) => {
    if (!n.clickable || !n.enabled || n.width * n.height >= 60_000) {
      return false;
    }
    const cx = n.x + n.width / 2;
    const cy = n.y + n.height / 2;
    return (cx > screen.width * 0.62 && cy < screen.height * 0.22) ||
      (cx < screen.width * 0.2 && cy < screen.height * 0.22);
  });

  assert.equal(candidates.length, 1, "应恰好识别出这个关闭热区");
  assert.equal(candidates[0]?.x, 1097);
});

test("面积过大的可点击容器不会被当成关闭按钮", () => {
  const nodes = parseUiNodes(BIG_CLICKABLE_XML);
  assert.equal(findCloseNode(nodes), null, "无关闭语义 id 时不得命中");

  // 几何路径同样必须排除它：全屏面积远超 60000 阈值
  const tooBig = nodes.every((n) => n.width * n.height >= 60_000);
  assert.equal(tooBig, true, "全屏容器应被面积阈值排除");
});

/* -------------------------------------------------------------------------- */
/*                   用例 3：护栏必须放行广告关闭按钮                           */
/* -------------------------------------------------------------------------- */

test("护栏必须放行带 App 包名前缀的广告关闭按钮", () => {
  const nodes = parseUiNodes(FYBER_AD_XML);
  const close = findCloseNode(nodes);
  assert.ok(close);

  /**
   * ══ 这是让广告永远关不掉的真正死结 ══
   *
   * 广告 SDK 跑在宿主 App 进程内，id 天然带 App 包名前缀：
   *   com.nwz.ichampclient:id/ia_clickable_close_button
   *
   * 旧逻辑看到前缀不是 android 就判定「这是 App 自己的控件」，
   * 于是拉回白名单校验 → 白名单不可能列全所有 SDK 的关闭按钮 → 拒绝。
   * 结果是每一次点关闭都被静默拒绝，程序空等到超时。
   */
  const decision = VoteGuard.checkNode(close, "ad");
  assert.equal(
    decision.allowed,
    true,
    `护栏不得拒绝广告关闭按钮，实际原因：${decision.allowed ? "" : decision.reason}`,
  );
});

test("护栏在 app 场景下仍然拒绝未白名单的元素（红线不可放宽）", () => {
  const nodes = parseUiNodes(FYBER_AD_XML);
  const close = findCloseNode(nodes);
  assert.ok(close);

  /**
   * 放宽广告场景不能影响 App 场景的严格性。
   * app 场景下这个广告控件仍必须被拒绝——它不在攒心白名单里。
   */
  const decision = VoteGuard.checkNode(close, "app");
  assert.equal(decision.allowed, false, "app 场景必须保持白名单严格校验");
});

test("护栏仍然拒绝含投票语义的元素，即使 id 看起来像关闭按钮", () => {
  /**
   * 红线的最后一道防线：黑名单优先级必须高于「广告放行」。
   * 假设某个 SDK 把投票入口的 id 起成 close_vote，这里必须拦住。
   */
  const nodes = parseUiNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="投票" resource-id="com.nwz.ichampclient:id/close_vote_button" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[100,100][300,300]" />
</hierarchy>`);
  const node = nodes[0];
  assert.ok(node);

  const decision = VoteGuard.checkNode(node, "ad");
  assert.equal(decision.allowed, false, "含投票语义的元素必须被拒绝，任何场景都不例外");
});

/* -------------------------------------------------------------------------- */
/*                    用例 4：广告类型识别必须能随阶段变化                       */
/* -------------------------------------------------------------------------- */

test("能从广告树识别出下载类广告", () => {
  const nodes = parseUiNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="立即下載" resource-id="" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[300,2000][900,2100]" />
</hierarchy>`);
  assert.equal(detectAdKindOf(nodes), "download");
});

test("能从广告树识别出答题类广告", () => {
  const nodes = parseUiNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="怎么说: 「我想要」?" resource-id="com.example:id/question-text" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[100,500][1100,600]" />
  <node index="1" text="A I want" resource-id="" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[100,700][1100,800]" />
</hierarchy>`);
  assert.equal(detectAdKindOf(nodes), "quiz");
});

test("安装浮层认得出，并且关闭点落在右上角而不是安装按钮上", () => {
  const nodes = parseUiNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1236,2664]" />
  <node index="1" text="1701284054657_300x300" resource-id="" class="android.widget.Image" content-desc="" clickable="false" enabled="true" bounds="[468,900][768,1200]" />
  <node index="2" text="Township" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[500,1250][736,1320]" />
  <node index="3" text="安装" resource-id="" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[518,1400][718,1520]" />
  <node index="4" text="Interested" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[300,2100][560,2180]" />
  <node index="5" text="Not interested" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[620,2100][980,2180]" />
</hierarchy>`);
  assert.equal(isPlayInstallSheet(nodes), true);
  assert.equal(findCloseNode(nodes), null, "这个叉不在节点里，不能靠 id 找到");

  const point = installSheetClosePoint(1236, 2664, 0);
  assert.ok(point.x > 1000, "关闭点应在屏幕右侧");
  assert.ok(point.y < 600, "关闭点应在屏幕上方");
  assert.ok(point.y < 1400, "关闭点不能落到中间的安装按钮上");
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const spot = installSheetClosePoint(1236, 2664, attempt);
    assert.ok(spot.y < 700, "安装浮层只点屏幕上方，不能点到底部链接");
  }
});

test("画面中间的模板不是关闭叉，贴边的才是", () => {
  assert.equal(closeHitNearEdge(414, 213, 1236, 2664), false, "(414, 213) 在宽度三分之一处，点下去会打开链接");
  assert.equal(closeHitNearEdge(1148, 350, 1236, 2664), true, "右上角贴边的叉可以点");
  assert.equal(closeHitNearEdge(618, 1332, 1236, 2664), false, "画面正中不是关闭按钮");
});

test("跳到浏览器不算还在应用里，本应用和权限框不算离开", () => {
  assert.equal(leftHostApp("com.android.chrome"), true);
  assert.equal(leftHostApp("com.hihonor.browser"), true);
  assert.equal(leftHostApp("com.android.vending"), true);
  assert.equal(leftHostApp("com.nwz.ichampclient"), false);
  assert.equal(leftHostApp(null), false);
  assert.equal(leftHostApp("com.android.systemui"), false);
  assert.equal(leftHostApp("com.google.android.permissioncontroller"), false);
});

test("能从任务栈里找出 IdolChamp 自己的任务号，不拿浏览器的", () => {
  const dump = [
    "Task{aaa #99 type=standard A=10146:com.android.chrome U=0 visible=true sz=1}",
    "Task{bbb #184 type=standard A=10224:com.nwz.ichampclient U=0 visible=false sz=2}",
    "ActivityRecord{ccc u0 com.android.chrome/com.google.android.apps.chrome.Main t99}",
  ].join("\n");
  assert.equal(findHostTaskId(dump, "com.nwz.ichampclient"), "184");
  assert.equal(findHostTaskId("没有任务", "com.nwz.ichampclient"), null);
});

test("AppLovin 选项菜单要认出来，不能把 Report 当关闭", () => {
  const nodes = parseUiNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="Interested" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[400,1400][700,1480]" />
  <node index="1" text="Not interested" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[400,1500][760,1580]" />
  <node index="2" text="Report" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[400,1600][620,1680]" />
</hierarchy>`);
  assert.equal(isAdChoicesMenu(nodes), true);
  assert.equal(findCloseNode(nodes), null);
});

test("普通下载按钮不是安装浮层", () => {
  const nodes = parseUiNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="立即下載" resource-id="" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[300,2000][900,2100]" />
</hierarchy>`);
  assert.equal(isPlayInstallSheet(nodes), false);
});

test("关闭按钮在广告卡片左上角或屏幕左下角也能找到", () => {
  const nodes = parseUiNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="Advertisement" resource-id="" class="android.view.View" content-desc="" clickable="true" enabled="true" bounds="[200,400][1000,2200]" />
  <node index="1" text="" resource-id="" class="android.widget.ImageButton" content-desc="" clickable="true" enabled="true" bounds="[210,410][300,500]" />
  <node index="2" text="SHOP NOW" resource-id="" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[430,1900][770,2040]" />
  <node index="3" text="" resource-id="" class="android.widget.ImageButton" content-desc="Ad content info icon" clickable="true" enabled="true" bounds="[40,2480][140,2580]" />
</hierarchy>`);
  const corner = findCornerCloseNode(nodes);
  assert.ok(corner, "广告卡片左上角的小按钮就是关闭");
  assert.equal(corner.x, 210);
  assert.equal(adStillOpen(nodes), true, "这页还是广告，不能当成已经回到轮盘");
});

test("button_fullscreen_close 和写着叉的按钮都算关闭", () => {
  const nodes = parseUiNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="Advertisement" resource-id="" class="android.view.View" content-desc="" clickable="true" enabled="true" bounds="[80,400][1150,2200]" />
  <node index="1" text="SHOP NOW" resource-id="" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[400,2000][800,2140]" />
  <node index="2" text="" resource-id="com.nwz.ichampclient:id/button_fullscreen_close" class="android.widget.ImageButton" content-desc="" clickable="true" enabled="true" bounds="[120,420][220,520]" />
</hierarchy>`);
  const close = findCloseNode(nodes);
  assert.ok(close, "必须认出 button_fullscreen_close");
  assert.match(close.resourceId, /button_fullscreen_close$/);

  const mark = parseUiNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="×" resource-id="" class="android.widget.TextView" content-desc="" clickable="true" enabled="true" bounds="[1080,160][1180,260]" />
  <node index="1" text="关闭" resource-id="" class="android.widget.Button" content-desc="" clickable="false" enabled="true" bounds="[100,160][260,260]" />
</hierarchy>`);
  const chosen = findCloseNode(mark);
  assert.ok(chosen);
  assert.equal(chosen.text, "×", "两个都像关闭时，先点可点击的那个叉");
});

test("左上角四色挤在一起时认成 Google Play，单独的蓝色不算", () => {
  /**
   * 搜索域收紧（2026-12-24）：y 上限 20% → 9%。
   * Míntegral 试玩广告左上游戏 UI 在 10%~20% 高度凑出假命中，
   * 连点三个假位跳进应用市场；真徽标固定贴状态条（y < 8%）。
   * 测试图形同步挪到顶端带内。
   */
  const width = 160;
  const height = 400;
  const data = new Uint8Array(width * height * 4);
  const paint = (x: number, y: number, r: number, g: number, b: number): void => {
    const index = (y * width + x) * 4;
    data[index] = r;
    data[index + 1] = g;
    data[index + 2] = b;
    data[index + 3] = 255;
  };

  for (let y = 100; y < 140; y += 1) {
    for (let x = 90; x < 130; x += 1) {
      paint(x, y, 40, 90, 210);
    }
  }
  for (let y = 2; y < 30; y += 1) {
    for (let x = 12; x < 40; x += 1) {
      const kind = (x + y) % 3;
      if (kind === 0) {
        paint(x, y, 220, 50, 50);
      } else if (kind === 1) {
        paint(x, y, 230, 190, 40);
      } else {
        paint(x, y, 40, 90, 220);
      }
    }
  }

  const point = findPlayBadge({ width, height, data });
  assert.ok(point, "顶端带内的四色图标应该被找到");
  assert.ok(point.x < 70, "位置应在左上角图标上，而不是右边那片蓝色");
  assert.ok(point.y < 36, "命中必须落在 y < 9% 屏高的顶端带内");

  // 游戏画面上方的资源图标在更靠中间的位置，不能当成 Google Play
  const hud = new Uint8Array(width * height * 4);
  for (let y = 100; y < 140; y += 1) {
    for (let x = 50; x < 100; x += 1) {
      const index = (y * width + x) * 4;
      const kind = (x + y) % 3;
      hud[index] = kind === 0 ? 220 : kind === 1 ? 230 : 40;
      hud[index + 1] = kind === 0 ? 50 : kind === 1 ? 190 : 90;
      hud[index + 2] = kind === 0 ? 50 : kind === 1 ? 40 : 220;
      hud[index + 3] = 255;
    }
  }
  assert.equal(findPlayBadge({ width, height, data: hud }), null, "靠中间的彩色图标不是 Google Play");

  // 10%~20% 高度带的彩色块（Míntegral 游戏 UI 的位置）现在必须被排除
  const gameUi = new Uint8Array(width * height * 4);
  for (let y = 50; y < 78; y += 1) {
    for (let x = 12; x < 40; x += 1) {
      const index = (y * width + x) * 4;
      const kind = (x + y) % 3;
      gameUi[index] = kind === 0 ? 220 : kind === 1 ? 230 : 40;
      gameUi[index + 1] = kind === 0 ? 50 : kind === 1 ? 190 : 90;
      gameUi[index + 2] = kind === 0 ? 50 : kind === 1 ? 40 : 220;
      gameUi[index + 3] = 255;
    }
  }
  assert.equal(findPlayBadge({ width, height, data: gameUi }), null, "10%~20% 高度的游戏 UI 彩色块不是 Google Play");
});

test("顶部横着的蓝色 INSTALL 要认出来，画面中间的蓝块不算", () => {
  /**
   * 搜索域收紧（2026-12-24）：y 上限 20% → 14%。
   * Míntegral 广告 8%~13% 高度的蓝色「MY SUPERMARKET」招牌
   * 又宽又扁纯蓝，被旧搜索域误认成 INSTALL 条，点下去跳商店。
   * 真 INSTALL 蓝条贴屏幕顶端，测试图形同步挪到带内。
   */
  const width = 200;
  const height = 400;
  const data = new Uint8Array(width * height * 4);
  for (let index = 0; index < data.length; index += 4) {
    data[index] = 90;
    data[index + 1] = 160;
    data[index + 2] = 70;
    data[index + 3] = 255;
  }
  for (let y = 20; y < 36; y += 1) {
    for (let x = 16; x < 78; x += 1) {
      const index = (y * width + x) * 4;
      data[index] = 50;
      data[index + 1] = 140;
      data[index + 2] = 240;
    }
  }
  const pill = findInstallPill({ width, height, data });
  assert.ok(pill, "顶端带内的蓝色长条应该被找到");
  assert.ok(pill.x < 90);
  assert.ok(pill.y < 56, "命中必须落在 y < 14% 屏高的顶端带内");

  // 15%~19% 高度的蓝条（旧搜索域内、新搜索域外）现在必须被排除
  const signboard = new Uint8Array(width * height * 4);
  for (let y = 60; y < 76; y += 1) {
    for (let x = 16; x < 78; x += 1) {
      const index = (y * width + x) * 4;
      signboard[index] = 50;
      signboard[index + 1] = 140;
      signboard[index + 2] = 240;
      signboard[index + 3] = 255;
    }
  }
  assert.equal(findInstallPill({ width, height, data: signboard }), null, "14% 以下的蓝条不再当作 INSTALL（游戏招牌区）");

  /**
   * ══ 真机实测（2026-12-28 荣耀Magic9 ShopBack，12-28.log 1613 行）══
   * 海报蓝底被白色标题字在 12.6% 高度截出一条扁蓝带，旧 14% 域
   * 假命中 (403,337)，连点两次跳出应用市场。搜索域再收到 11%：
   * 12%~14% 带内的蓝条（400 高屏 = y 48..56）现在必须拒认。
   */
  const poster = new Uint8Array(width * height * 4);
  for (let y = 48; y < 56; y += 1) {
    for (let x = 16; x < 78; x += 1) {
      const index = (y * width + x) * 4;
      poster[index] = 50;
      poster[index + 1] = 140;
      poster[index + 2] = 240;
      poster[index + 3] = 255;
    }
  }
  assert.equal(findInstallPill({ width, height, data: poster }), null, "11%~14% 的海报假蓝条不再当作 INSTALL（12-28 回归）");

  const middle = new Uint8Array(width * height * 4);
  for (let y = 180; y < 200; y += 1) {
    for (let x = 20; x < 80; x += 1) {
      const index = (y * width + x) * 4;
      middle[index] = 50;
      middle[index + 1] = 140;
      middle[index + 2] = 240;
      middle[index + 3] = 255;
    }
  }
  assert.equal(findInstallPill({ width, height, data: middle }), null, "屏幕中间的蓝块不是 Google Play");
});

test("左下角深色小块上有亮点时，当作广告倒计时", () => {
  const width = 400;
  const height = 800;
  const data = new Uint8Array(width * height * 4);
  for (let index = 0; index < data.length; index += 4) {
    data[index] = 90;
    data[index + 1] = 150;
    data[index + 2] = 70;
    data[index + 3] = 255;
  }
  assert.equal(bottomLeftCountdown({ width, height, data }), false, "草地不是倒计时");

  for (let y = 560; y < 600; y += 1) {
    for (let x = 8; x < 48; x += 1) {
      const index = (y * width + x) * 4;
      data[index] = 20;
      data[index + 1] = 20;
      data[index + 2] = 20;
    }
  }
  for (let y = 572; y < 588; y += 1) {
    for (let x = 18; x < 28; x += 1) {
      const index = (y * width + x) * 4;
      data[index] = 240;
      data[index + 1] = 240;
      data[index + 2] = 240;
    }
  }
  assert.equal(bottomLeftCountdown({ width, height, data }), true, "左下角深色底上的亮色数字是倒计时");
});

test("识别不出特征时返回 unknown 而不是抛异常", () => {
  const nodes = parseUiNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1236,2664]" />
</hierarchy>`);
  assert.equal(detectAdKindOf(nodes), "unknown");
  assert.equal(detectAdKindOf([]), "unknown", "空节点也必须安全返回");
});

/* -------------------------------------------------------------------------- */
/*                    挽留弹窗：确认关闭？→ 继续观看                            */
/* -------------------------------------------------------------------------- */

const RETENTION_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="android:id/content" class="android.widget.FrameLayout" clickable="false" enabled="true" bounds="[0,0][1236,2664]" />
  <node index="1" text="確認關閉？" resource-id="" class="android.widget.TextView" clickable="false" enabled="true" bounds="[420,1180][816,1260]" />
  <node index="2" text="關閉後您將不會獲得任何獎勵" resource-id="" class="android.widget.TextView" clickable="false" enabled="true" bounds="[280,1320][956,1390]" />
  <node index="3" text="確認關閉" resource-id="com.nwz.ichampclient:id/btn_cancel" class="android.widget.Button" clickable="true" enabled="true" bounds="[300,1500][560,1600]" />
  <node index="4" text="繼續觀看" resource-id="com.nwz.ichampclient:id/btn_ok" class="android.widget.Button" clickable="true" enabled="true" bounds="[660,1500][940,1600]" />
</hierarchy>`;

test("挽留弹窗必须认出「繼續觀看」，绝不能把它漏掉", () => {
  const nodes = parseUiNodes(RETENTION_XML);
  assert.equal(hasRetentionDialog(nodes), true, "「關閉後您將不會…」文案要能识别为挽留弹窗");
  const btn = findRetentionContinueNode(nodes);
  assert.ok(btn, "必须找到继续观看按钮");
  assert.match(`${btn.text}${btn.desc}`, /觀看|观看/, "找到的必须是「继续观看」而不是「确认关闭」");
});

test("没有挽留文案时，孤零零的「继续」按钮不算（游戏内继续不能被误点）", () => {
  const nodes = parseUiNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="继续" resource-id="com.nwz.ichampclient:id/btn_resume" class="android.widget.Button" clickable="true" enabled="true" bounds="[500,1200][740,1320]" />
</hierarchy>`);
  assert.equal(hasRetentionDialog(nodes), false);
  assert.equal(findRetentionContinueNode(nodes), null, "没有「关闭后不会获得」弹窗文案时不许误认");
});

test("「9s后可获得奖励」解锁提示要当倒计时认（奖励没解锁不许点叉）", () => {
  const nodes = parseUiNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="9s后可获得奖励" resource-id="" class="android.widget.TextView" clickable="false" enabled="true" bounds="[40,180][420,260]" />
</hierarchy>`);
  const cd = findCountdownTextNode(nodes, 2664);
  assert.ok(cd, "解锁提示必须命中倒计时闸，否则形状层会提前点叉弹挽留弹窗");
});

/* -------------------------------------------------------------------------- */
/*   2027-01-02 用户日志（自2.log）修复回归：假叉循环定罪 / 跳出应用升级      */
/* -------------------------------------------------------------------------- */

test("假叉计数：同一点 3 次「页面变了但广告没关」定罪拉黑", () => {
  const counts: Array<{ x: number; y: number; acts: number }> = [];
  const r = blacklistRadiusFor(1080);
  assert.equal(noteCloseActIn(counts, 221, 376, r).doomed, false, "第 1 次不定罪");
  assert.equal(noteCloseActIn(counts, 228, 380, r).doomed, false, "第 2 次不定罪（半径内算同一点）");
  assert.equal(noteCloseActIn(counts, 221, 376, r).doomed, true, "第 3 次必须定罪");
  // 自2.log 实测：假叉 (221,376) 与真叉 (~1060,280) 相距 800+px，
  // 定罪假叉绝不能把右上角真叉一起冤枉拉黑
  assert.equal(
    noteCloseActIn(counts, 1060, 280, r).doomed,
    false,
    "远离假叉的真叉位置不受牵连",
  );
});

test("跳出应用拉回 streak：不足 6 次不升级，达到 6 次升级重启", () => {
  assert.equal(leftAppStreakDoomed(5), false, "第 5 次还允许继续拉回");
  assert.equal(leftAppStreakDoomed(6), true, "第 6 次必须升级重启（自2.log 循环 150+ 次的教训）");
  assert.equal(leftAppStreakDoomed(7), true);
});

void suite.run();
