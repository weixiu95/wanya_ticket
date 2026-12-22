/**
 * 日常任务文字定位（第 1 层按钮化打分）的回归测试。
 *
 * ══ 为什么必须有这个 ══
 * 用户 2026-12-22 反馈：首页轮播图的宣传文案包含「观看广告」等按钮
 * 关键字，旧的纯包含匹配经常命中 banner，点了没反应反复重试，
 * 白白消耗大量时间。App 的按钮文字固定不变，定位必须偏向
 * 「像按钮的节点」：精确文案、clickable、短文案优先；
 * 长宣传语 + 不可点必须被挡下。
 *
 * 场景全部取自真机控件树的形状（简繁、带后缀、banner 长文案）。
 */

import { createSuite } from "./helpers/assert";
import { findButtonByText } from "../src/main/automation/text-locator";
import type { UiNode } from "../src/shared/api";

const suite = createSuite("text-locator.test.ts");
const { test, assert } = suite;

/** 造一个节点，只填影响打分的字段 */
function node(partial: Partial<UiNode> & { text?: string }): UiNode {
  return {
    index: 0,
    text: partial.text ?? "",
    desc: partial.desc ?? "",
    resourceId: partial.resourceId ?? "",
    className: partial.className ?? "android.widget.TextView",
    clickable: partial.clickable ?? false,
    selected: false,
    enabled: partial.enabled !== false,
    x: partial.x ?? 100,
    y: partial.y ?? 1000,
    width: partial.width ?? 300,
    height: partial.height ?? 100,
    depth: 0,
  };
}

test("真正的按钮（精确文案 + clickable）优先于轮播长文案", () => {
  const banner = node({
    text: "观看广告再抽一次！每日限量好礼等你领取",
    clickable: false,
    resourceId: "com.nwz.ichampclient:id/bannerTitle",
  });
  const button = node({
    text: "觀看廣告",
    clickable: true,
    resourceId: "com.nwz.ichampclient:id/tvJoin",
  });
  const hit = findButtonByText([banner, button], ["观看广告", "觀看廣告"]);
  assert.ok(hit, "应该命中按钮");
  assert.equal(hit?.node.text, "觀看廣告", "简体关键词必须折繁对上繁体按钮");
});

test("可点但超长的宣传语过不了第 1 层阈值，交给下层处理", () => {
  // 真机轮播里存在可点击整卡的 banner：包含命中(20)+clickable(25)
  // +enabled(10)-超长(18)=37 < 40，第 1 层拒收。
  // 上层 findByText 的旧包含匹配仍会兜住它（宁可点错一次，
  // 也不能让「只有 banner 像目标」时完全找不到），这里测的是打分本身。
  const banner = node({
    text: "限时领取：观看广告获取游戏券 (0/10)",
    clickable: true,
  });
  const hit = findButtonByText([banner], ["观看广告获取游戏券"]);
  assert.equal(hit, null, "无 id 的超长可点宣传语应被第 1 层挡下");
});

test("带进度后缀的按钮文案按包含命中仍算按钮", () => {
  const button = node({
    text: "观看广告获取游戏券 (0/10)",
    clickable: true,
    resourceId: "com.nwz.ichampclient:id/btnWatch",
    width: 600,
  });
  const hit = findButtonByText([button], ["观看广告获取游戏券"]);
  assert.ok(hit);
  assert.ok((hit?.score ?? 0) >= 60, `过线且分数不低: ${hit?.score}`);
});

test("精确匹配打败同屏的多处包含命中", () => {
  const decoy = node({ text: "今日已观看广告 3 次哦~", clickable: true });
  const real = node({ text: "观看广告", clickable: true, y: 1500 });
  const hit = findButtonByText([decoy, real], ["观看广告"]);
  assert.equal(hit?.node.text, "观看广告");
});

test("不可点的纯文本不如有 clickable 的同文案节点", () => {
  const plain = node({ text: "确定", clickable: false });
  const btn = node({ text: "確定", clickable: true, resourceId: "…:id/btnOk" });
  const hit = findButtonByText([plain, btn], ["确定", "確定"]);
  assert.equal(hit?.node.text, "確定", "繁体按钮赢在精确匹配+clickable+id");
});

test("没有任何像样的候选时返回 null，交给第 2/3 层", () => {
  const noise = node({ text: "欢迎回来", clickable: true });
  const hit = findButtonByText([noise], ["观看广告", "领取奖励"]);
  assert.equal(hit, null);
});

test("desc 命中的图标按钮也算数（无障碍标签在 desc 上）", () => {
  const iconBtn = node({ desc: "关闭", clickable: true });
  const hit = findButtonByText([iconBtn], ["关闭"]);
  assert.ok(hit, "desc 精确 + clickable + 短文案应过线");
});

void suite.run();
