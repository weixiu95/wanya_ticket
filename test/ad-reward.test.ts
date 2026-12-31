/**
 * 广告奖励确认与游戏券页解析。
 *
 * 用例里的控件结构全部来自真机 dump（2026-12-18，HONOR MLY-AN00 / 1236×2664），
 * 不是编造的：
 *   - 商店页 `id/tvStar` = "5" / "7"
 *   - 游戏券页 Compose 文字节点 + 外层可点 View
 *   - 奖励弹窗「广告观看完毕！」「已充值1张游戏券。」「确认」
 */

import { createSuite } from "./helpers/assert";
import {
  adFlowFinished,
  findDelayedCreditDialog,
  findRewardPopup,
  findTicketWatchRow,
  hasTicketDelayNotice,
  isTicketPage,
  readHeartBalance,
  readStarBalance,
  readTicketProgress,
  ticketQuotaExhausted,
} from "../src/main/automation/ad-reward";
import { AD_ACTIVITY_PATTERN } from "../src/main/automation/ad-layers";
import { isAdActivityDescription } from "../src/main/automation/ad-entry";
import type { UiNode } from "../src/shared/api";

const suite = createSuite("ad-reward.test.ts");
const { test, assert } = suite;

function node(partial: Partial<UiNode>): UiNode {
  return {
    index: 0,
    text: "",
    desc: "",
    resourceId: "",
    className: "android.view.View",
    clickable: false,
    selected: false,
    enabled: true,
    x: 0,
    y: 0,
    width: 100,
    height: 60,
    depth: 1,
    ...partial,
  };
}

const PKG = "com.nwz.ichampclient";

/** 真机商店页「我的盒子」那一行 */
function shopBalanceRow(star: string, heart = "108"): UiNode[] {
  return [
    node({ resourceId: `${PKG}:id/tvHeartRuby`, text: heart, x: 48, y: 721, width: 123, height: 67 }),
    node({ resourceId: `${PKG}:id/tvHeartTime`, text: "96", x: 216, y: 721, width: 98, height: 67 }),
    node({ resourceId: `${PKG}:id/tvStar`, text: star, x: 359, y: 721, width: 73, height: 67 }),
    // 每行奖励下面也有数字，不能被当成余额
    node({ resourceId: `${PKG}:id/tvReward`, text: "1", x: 96, y: 2121, width: 71, height: 54 }),
    node({ text: "• 從免費充電站廣告中獲得的 Ruby CHAMSIM 有效期為從獲得日期起算 90 天。", x: 48, y: 2461, width: 1140, height: 67 }),
  ];
}

/** 真机游戏券页（Compose，无 resource-id） */
function ticketPage(left: string, done: number, limit = 10): UiNode[] {
  return [
    node({ text: "小游戏", x: 537, y: 171, width: 163, height: 72, className: "android.widget.TextView" }),
    node({ text: "今日剩余游戏券", x: 96, y: 713, width: 938, height: 72, className: "android.widget.TextView" }),
    node({ text: left, x: 1034, y: 707, width: 106, height: 84, className: "android.widget.TextView" }),
    // 可点的是外层 View，文字节点自己 clickable=false
    node({ x: 96, y: 821, width: 1044, height: 144, clickable: true }),
    node({
      text: `观看广告获取游戏券 (${done}/${limit})`,
      x: 320,
      y: 857,
      width: 597,
      height: 72,
      className: "android.widget.TextView",
    }),
    node({ text: "大家快坐好！", x: 96, y: 1264, width: 309, height: 66 }),
    node({ text: "前往游戏", x: 141, y: 1551, width: 170, height: 72 }),
  ];
}

test("星星余额只认 tvStar，不会被奖励行的 1 或备注里的 90 干扰", () => {
  assert.equal(readStarBalance(shopBalanceRow("5")), 5);
  assert.equal(readStarBalance(shopBalanceRow("7")), 7);
  assert.equal(readHeartBalance(shopBalanceRow("7", "112")), 112);
});

test("读不到 tvStar 时返回 null，而不是 0（两者语义不同）", () => {
  assert.equal(readStarBalance([node({ text: "5" })]), null);
  assert.equal(readStarBalance([]), null);
});

test("星星差值能区分「广告关掉了」和「真的得星了」", () => {
  // 真机实测：点掉 AppLovin 那支后仍是 5，不能算得星
  const before = readStarBalance(shopBalanceRow("5"));
  const sameAfter = readStarBalance(shopBalanceRow("5"));
  assert.equal(before, 5);
  assert.equal(sameAfter! - before!, 0);

  // 另一支 Bigo 关闭后变 7
  const gainedAfter = readStarBalance(shopBalanceRow("7"));
  assert.equal(gainedAfter! - before!, 2);
});

test("游戏券页能读出剩余张数与 (已看/上限)", () => {
  const progress = readTicketProgress(ticketPage("4张", 0));
  assert.equal(progress.left, 4);
  assert.equal(progress.done, 0);
  assert.equal(progress.limit, 10);

  const after = readTicketProgress(ticketPage("5张", 1));
  assert.equal(after.left, 5);
  assert.equal(after.done, 1);
});

test("「已用满」判定只认按钮上的 (N/N)：10/10 读出 done=10", () => {
  // 用户规则（2026-12-24）：只有按钮明确显示 10/10（或弹窗告知）
  // 才算今日看完；冷却文案「距離下一條廣告還有N秒」没有 (N/N)，
  // done 必须是 null，绝不能被当成已用满。
  const full = readTicketProgress(ticketPage("14张", 10));
  assert.equal(full.done, 10);
  assert.equal(full.limit, 10);

  const cooling = readTicketProgress([
    node({ text: "今日剩余游戏券", x: 96, y: 713, width: 938, height: 72 }),
    node({ text: "9张", x: 1034, y: 707, width: 106, height: 84 }),
    node({ text: "距離下一條廣告還有18秒", x: 320, y: 857, width: 597, height: 72 }),
  ]);
  assert.equal(cooling.done, null);
  assert.equal(cooling.limit, null);
});

test("繁体界面的游戏券页同样能读出来", () => {
  const nodes = ticketPage("5張", 1).map((item) => ({
    ...item,
    text: item.text
      .replace("今日剩余游戏券", "今日剩餘遊戲券")
      .replace("观看广告获取游戏券", "觀看廣告獲取遊戲券"),
  }));
  assert.equal(isTicketPage(nodes), true);
  const progress = readTicketProgress(nodes);
  assert.equal(progress.left, 5);
  assert.equal(progress.done, 1);
});

test("看广告按钮取包含文字的最小可点容器，而不是文字节点本身", () => {
  const nodes = ticketPage("4张", 0);
  const row = findTicketWatchRow(nodes);
  assert.ok(row, "应该找到看广告那一行");
  assert.equal(row.clickable, true);
  assert.equal(row.y, 821);
  assert.equal(row.height, 144);
});

test("页面上没有看广告入口时返回 null，不去点别的按钮", () => {
  const nodes = ticketPage("4张", 0).filter((item) => !item.text.includes("观看广告获取游戏券"));
  assert.equal(findTicketWatchRow(nodes), null);
});

test("奖励弹窗认得出，确认按钮落在可点的外层容器上", () => {
  const nodes: UiNode[] = [
    node({ text: "广告观看完毕！", x: 155, y: 1147, width: 926, height: 84, className: "android.widget.TextView" }),
    node({ text: "已充值1张游戏券。", x: 155, y: 1267, width: 926, height: 66, className: "android.widget.TextView" }),
    node({ x: 143, y: 1428, width: 950, height: 155, clickable: true }),
    node({ text: "确认", x: 167, y: 1470, width: 902, height: 72, className: "android.widget.TextView" }),
  ];
  const popup = findRewardPopup(nodes);
  assert.ok(popup, "应该认出奖励弹窗");
  assert.equal(popup.amount, 1);
  assert.ok(popup.confirm);
  assert.equal(popup.confirm.clickable, true);
  assert.equal(popup.confirm.y, 1428);
});

test("广告里的推销文案不算奖励弹窗", () => {
  const nodes = [
    node({ text: "现在免费进入！" }),
    node({ text: "更多", clickable: true }),
    node({ text: "Shop on Temu" }),
  ];
  assert.equal(findRewardPopup(nodes), null);
});

test("广告 Activity 还在前台时，绝不认为广告流程已结束", () => {
  const pattern = /AppLovin|bigo|CompanionAd/i;
  const nodes = [node({ text: "确认", clickable: true })];
  assert.equal(
    adFlowFinished(`${PKG}/sg.bigo.ads.api.CompanionAdActivity`, nodes, pattern),
    false,
  );
  assert.equal(
    adFlowFinished(`${PKG}/com.applovin.adview.AppLovinFullscreenActivity`, nodes, pattern),
    false,
  );
});

test("Bigo 广告容器还在控件树里时，不算结束（旧版漏判的就是这一类）", () => {
  const pattern = /AppLovin|bigo|CompanionAd/i;
  const bigoTree = [
    node({ resourceId: `${PKG}:id/inter_container`, width: 1236, height: 2664 }),
    node({ resourceId: `${PKG}:id/inter_btn_close`, x: 1090, y: 60, width: 86, height: 86, clickable: true }),
    node({ text: "更多", clickable: true }),
  ];
  assert.equal(adFlowFinished(`${PKG}/.ui.legacy.act.ShopActivity`, bigoTree, pattern), false);
});

test("回到商店页且没有广告容器时，才认为广告流程结束", () => {
  const pattern = /AppLovin|bigo|CompanionAd/i;
  assert.equal(
    adFlowFinished(`${PKG}/.ui.legacy.act.ShopActivity`, shopBalanceRow("7"), pattern),
    true,
  );
});

test("读不到控件树时不能宣布结束（可能只是 dump 失败）", () => {
  const pattern = /AppLovin|bigo|CompanionAd/i;
  assert.equal(adFlowFinished(`${PKG}/.ui.legacy.act.ShopActivity`, [], pattern), false);
});

/**
 * 这组用例锁住「广告 Activity 正则只有一份」。
 *
 * 真机踩坑：ad-handler 补了 bigo，ad-entry 那份没补，
 * 于是点完看广告已进 CompanionAdActivity，入口快判却说「没进广告」，
 * 白走一遍广告不足/冷却检查。两份规则必然漂移，故统一导入 ad-layers。
 */
test("统一正则：入口快判与结束判定对 Bigo 的看法必须一致", () => {
  const desc = `${PKG}/sg.bigo.ads.api.CompanionAdActivity`;
  assert.equal(isAdActivityDescription(desc), true, "入口必须认出 Bigo 广告");
  assert.equal(
    adFlowFinished(desc, [node({ text: "确认", clickable: true })], AD_ACTIVITY_PATTERN),
    false,
    "结束判定必须同样认为广告还在播",
  );
});

test("统一正则：Appier / AppLovin 与 Pangle 等也在名单里", () => {
  for (const activity of [
    "com.applovin.adview.AppLovinFullscreenActivity",
    "com.fyber.inneractive.sdk.activities.InneractiveFullscreenAdActivity",
    "com.unity3d.ads.adplayer.FullScreenWebViewDisplay",
    "com.bytedance.sdk.openadsdk.stub.activity.Stub_Standard_Activity_TTFullScreen",
    "com.mbridge.msdk.reward.player.MBRewardVideoActivity",
  ]) {
    assert.equal(isAdActivityDescription(activity), true, `${activity} 应被认成广告页`);
  }
});

test("统一正则：商店 / 小游戏商店 / 首页都不是广告页", () => {
  for (const activity of [
    ".ui.legacy.act.ShopActivity",
    "com.tnk.gamesdk.GameShopActivity",
    ".ui.legacy.act.MainActivity",
  ]) {
    assert.equal(isAdActivityDescription(activity), false, `${activity} 不是广告页`);
  }
});

test("到账延迟 toast 识别：简体/繁体都认，普通文案不误认", () => {
  // ══ 真机实测（2026-12-29 17:45 第 10 轮，用户录屏取证）══
  // 「抽奖券到账延迟，请稍后确认[剩余抽奖券]」——存活两三秒的 toast
  assert.equal(
    hasTicketDelayNotice([node({ text: "抽奖券到账延迟，\n请稍后确认[剩余抽奖券]。" })]),
    true,
  );
  assert.equal(
    hasTicketDelayNotice([node({ text: "抽獎券到賬延遲，\n請稍後確認[剩餘抽獎券]。" })]),
    true,
  );
  // 到账提示也可能只出现在 content-desc 上
  assert.equal(
    hasTicketDelayNotice([node({ text: "", desc: "奖励到账延迟，请稍后确认" })]),
    true,
  );
  // 正常奖励弹窗、普通说明文字绝不能误认
  assert.equal(hasTicketDelayNotice([node({ text: "广告观看完毕！已充值1张游戏券。" })]), false);
  assert.equal(hasTicketDelayNotice([node({ text: "今日剩余游戏券" })]), false);
  assert.equal(hasTicketDelayNotice([]), false);
});

test("额度用满判定：(10/10) 为真；冷却页/未用满为假", () => {
  // 用户投诉（2026-12-29）：10/10 后仍被当「广告不足」梯度空耗十分钟
  assert.equal(ticketQuotaExhausted(ticketPage("10张", 10)), true);
  assert.equal(ticketQuotaExhausted(ticketPage("14张", 10)), true);
  assert.equal(ticketQuotaExhausted(ticketPage("9张", 9)), false);
  // 冷却期间按钮换成「距離下一條廣告還有N秒」，读不到 (N/N)，不算用满
  assert.equal(
    ticketQuotaExhausted([
      node({ text: "今日剩余游戏券", x: 96, y: 713, width: 938, height: 72 }),
      node({ text: "9张", x: 1034, y: 707, width: 106, height: 84 }),
      node({ text: "距離下一條廣告還有25秒", x: 320, y: 857, width: 597, height: 72 }),
    ]),
    false,
  );
  // 繁体按钮同样认
  assert.equal(
    ticketQuotaExhausted(
      ticketPage("10張", 10).map((item) => ({
        ...item,
        text: item.text.replace("观看广告获取游戏券", "觀看廣告獲取遊戲券"),
      })),
    ),
    true,
  );
});

/* ---------------------- 轮盘 CHAMSIM 延迟到账弹窗 ---------------------- */

/** 模拟器实测（2026-12-31 MuMu）：无奖励 id 的通用对话框 */
function delayedCreditDialog(lang: "s" | "t" = "s"): UiNode[] {
  const title =
    lang === "s"
      ? "CHAMSIM 到账可能会延迟最多 30 分钟。请稍后在\"My CHAMSIM\"中查看。"
      : "CHAMSIM 到帳可能會延遲最多 30 分鐘。請稍後在\"My CHAMSIM\"中查看。";
  return [
    node({ text: title, x: 120, y: 980, width: 840, height: 160 }),
    // Compose：文字不可点，点击挂外层
    node({ text: lang === "s" ? "确认" : "確認", x: 300, y: 1180, width: 480, height: 96 }),
    node({ clickable: true, x: 260, y: 1150, width: 560, height: 150 }),
    node({ resourceId: `${PKG}:id/ivClose`, clickable: true, x: 940, y: 900, width: 60, height: 60 }),
  ];
}

test("延迟到账弹窗：认出「确认」并落在可点外层容器", () => {
  const confirm = findDelayedCreditDialog(delayedCreditDialog());
  assert.ok(confirm !== null, "应识别出简体延迟到账弹窗");
  assert.equal(confirm?.clickable, true);
  assert.equal(confirm?.y, 1150);
});

test("延迟到账弹窗：繁体同样识别（hanTest 折叠）", () => {
  const confirm = findDelayedCreditDialog(delayedCreditDialog("t"));
  assert.ok(confirm !== null, "应识别出繁体延迟到账弹窗");
});

test("普通广告文案不误判为延迟到账弹窗", () => {
  // 广告素材里出现「到账」但无「延迟」语义
  assert.equal(
    findDelayedCreditDialog([
      node({ text: "立即领取奖励，秒到账！", x: 100, y: 500, width: 600, height: 80 }),
      node({ text: "确认", clickable: true, x: 300, y: 700, width: 200, height: 80 }),
    ]),
    null,
  );
  // 有「延迟到账」语义但没有确认按钮 → 也返回 null（不能盲点）
  assert.equal(
    findDelayedCreditDialog([
      node({ text: "CHAMSIM 到账可能会延迟最多 30 分钟", x: 100, y: 500, width: 800, height: 80 }),
    ]),
    null,
  );
});

void suite.run();