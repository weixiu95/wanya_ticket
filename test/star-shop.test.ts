/**
 * 星星广告入口：商店图标、免费分页、看视频得星这一行。
 * 不连手机，只用假节点核对会不会点错地方。
 */

import assert from "node:assert/strict";
import type { UiNode } from "../src/shared/api";
import { createSuite } from "./helpers/assert";
import {
  findFreeTab,
  findShopIcon,
  findStarVideo,
  isShopPage,
  pointHitsVote,
  shopIconPoint,
} from "../src/main/automation/star-shop";

const suite = createSuite("star-shop.test.ts");
const { test } = suite;

function node(partial: Partial<UiNode> & Pick<UiNode, "text" | "x" | "y" | "width" | "height">): UiNode {
  return {
    index: 0,
    text: partial.text,
    desc: partial.desc ?? "",
    resourceId: partial.resourceId ?? "",
    className: partial.className ?? "android.widget.TextView",
    clickable: partial.clickable ?? false,
    selected: partial.selected ?? false,
    enabled: partial.enabled ?? true,
    x: partial.x,
    y: partial.y,
    width: partial.width,
    height: partial.height,
    depth: partial.depth ?? 1,
  };
}

/** 铺满屏幕的根节点，用来推出 1236×2664。 */
function screen(): UiNode {
  return node({ text: "", x: 0, y: 0, width: 1236, height: 2664, className: "android.widget.FrameLayout" });
}

test("首页右上角两颗图标里，点菜单左边的商店，不点最右边的菜单", () => {
  const shop = node({
    text: "",
    x: 980,
    y: 160,
    width: 96,
    height: 96,
    clickable: true,
    className: "android.widget.ImageView",
  });
  const menu = node({
    text: "",
    x: 1100,
    y: 160,
    width: 96,
    height: 96,
    clickable: true,
    className: "android.widget.ImageView",
  });
  const picked = findShopIcon([screen(), shop, menu]);
  assert.equal(picked, shop);
});

test("带商店描述的右上角图标优先于位置猜测", () => {
  const shop = node({
    text: "",
    desc: "商店",
    x: 980,
    y: 160,
    width: 96,
    height: 96,
    clickable: true,
  });
  const menu = node({
    text: "",
    x: 1100,
    y: 160,
    width: 96,
    height: 96,
    clickable: true,
  });
  assert.equal(findShopIcon([screen(), shop, menu]), shop);
});

test("页面中间的标题「商店」不是首页入口", () => {
  const title = node({ text: "商店", x: 540, y: 180, width: 160, height: 80 });
  assert.equal(findShopIcon([screen(), title]), null);
  assert.equal(isShopPage([screen(), title]), true);
});

test("没有节点时，比例点落在右上角，不落在屏幕中间", () => {
  const point = shopIconPoint(1236, 2664);
  assert.ok(point.x > 1236 * 0.75);
  assert.ok(point.y < 2664 * 0.12);
  assert.ok(point.y > 100);
});

test("比例点如果压在底部投票上，要能认出来", () => {
  const vote = node({ text: "投票", x: 700, y: 2400, width: 200, height: 160 });
  assert.equal(pointHitsVote([vote], 780, 2480), true);
  assert.equal(pointHitsVote([vote], 1040, 208), false);
});

test("免费分页在顶部，页脚的免费充电站不算", () => {
  const tab = node({ text: "免费", x: 620, y: 280, width: 120, height: 70, selected: true });
  const footnote = node({
    text: "从免费充电站广告中获得",
    x: 40,
    y: 2200,
    width: 900,
    height: 40,
  });
  assert.equal(findFreeTab([screen(), tab, footnote]), tab);
});

test("看视频得星认英文标题，不认首页横幅 NEW STAR", () => {
  const banner = node({ text: "NEW STAR OF THE MONTH", x: 40, y: 400, width: 1000, height: 200 });
  const row = node({
    text: "Watch a video and get Star",
    x: 48,
    y: 1500,
    width: 800,
    height: 120,
    clickable: true,
  });
  assert.equal(findStarVideo([screen(), banner]), null);
  assert.equal(findStarVideo([screen(), banner, row]), row);
  assert.equal(isShopPage([screen(), node({ text: "商店", x: 500, y: 140, width: 200, height: 80 }), row]), true);
});

test("游戏券页不能被当成星星商店（真机假成功的成因）", () => {
  /**
   * 真机实测（2026-12-18）：从游戏券页启动星星广告任务时，
   * `/ShopActivity/i` 同时匹配 `com.tnk.gamesdk.GameShopActivity`，
   * 于是误判「已经在商店页」→ 找不到「免费」分页 →
   * 报「已无广告可看，该任务提前完成」，**一次广告都没看却算成功**。
   *
   * 这里用真机游戏券页的文字结构做 fixture，锁住排除逻辑。
   */
  const ticketTitle = node({ text: "商店", x: 500, y: 140, width: 200, height: 80 });
  const leftLabel = node({ text: "今日剩餘遊戲券", x: 60, y: 400, width: 400, height: 60 });
  const leftCount = node({ text: "6", x: 900, y: 400, width: 80, height: 60 });
  const watchRow = node({
    text: "觀看廣告獲取遊戲券 (2/10)",
    x: 60,
    y: 860,
    width: 1100,
    height: 120,
    clickable: true,
  });

  // 即便顶部写着「商店」，只要有游戏券特征文字就不是星星商店
  assert.equal(isShopPage([screen(), ticketTitle, leftLabel, leftCount, watchRow]), false);
  // 只有「今日剩余游戏券」一条也足以排除
  assert.equal(isShopPage([screen(), ticketTitle, leftLabel]), false);
  // 真正的星星商店仍然认得出来（不能被排除逻辑误伤）
  assert.equal(isShopPage([screen(), ticketTitle]), true);
});

void suite.run();
