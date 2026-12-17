/**
 * 大模型模块回归测试。
 *
 * ══ 为什么这组用例必须存在 ══
 * AI 兜底是「规则失效时唯一能救场的东西」，但它同时引入了三种新风险：
 *
 * 1. **红线风险**：模型可能推荐投票按钮。护栏必须拦住，且这一条不能只靠代码审查。
 * 2. **取错元素风险**：模型返回的序号是相对「筛选后候选列表」的，
 *    若调用方误用原始节点索引，就会点到完全错误的位置。
 * 3. **解析风险**：模型经常在 JSON 前后加解释文字或 markdown 围栏，
 *    解析不够宽容就会白白浪费用户的 token 却拿不到结果。
 *
 * 下面每个用例都对应这三类风险中的一个。
 */

import { createSuite } from "./helpers/assert";
import { extractJsonObject, estimateTokens } from "../src/main/ai/llm-client";
import { buildCandidates, resolveDecision } from "../src/main/ai/ai-decider";
import type { UiNode } from "../src/shared/api";

const suite = createSuite("ai.test.ts");
const { test, assert } = suite;

/** 构造一个 UI 节点，只填断言需要的字段 */
function makeNode(overrides: Partial<UiNode> = {}): UiNode {
  return {
    index: 0,
    text: "",
    desc: "",
    resourceId: "",
    className: "android.widget.Button",
    clickable: true,
    selected: false,
    enabled: true,
    x: 100,
    y: 200,
    width: 200,
    height: 100,
    depth: 1,
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/*                      用例 1：JSON 解析必须宽松但可靠                         */
/* -------------------------------------------------------------------------- */

test("能解析纯 JSON", () => {
  const result = extractJsonObject('{"index": 3, "reason": "右上角关闭按钮"}');
  assert.ok(result);
  assert.equal(result.index, 3);
  assert.equal(result.reason, "右上角关闭按钮");
});

test("能解析带 markdown 围栏的 JSON", () => {
  /**
   * 这是最常见的模型输出形式。若不剥围栏，
   * JSON.parse 会因开头的 ``` 直接失败，白白浪费一次调用。
   */
  const text = '```json\n{"index": 5, "reason": "X 按钮"}\n```';
  const result = extractJsonObject(text);
  assert.ok(result);
  assert.equal(result.index, 5);
});

test("能解析前后夹带解释文字的 JSON", () => {
  const text = '我认为应该点击这个元素：{"index": 2, "reason": "跳过按钮"} 以上是我的判断。';
  const result = extractJsonObject(text);
  assert.ok(result);
  assert.equal(result.index, 2);
});

test("能解析嵌套对象的 JSON", () => {
  /**
   * 用 lastIndexOf("}") 而不是 indexOf("}") 的原因就在这里：
   * 嵌套结构有多个右括号，只截到第一个会得到非法 JSON。
   */
  const text = '{"index": 1, "meta": {"confidence": 0.9}}';
  const result = extractJsonObject(text);
  assert.ok(result);
  assert.equal(result.index, 1);
});

test("无法解析时返回 null 而不抛异常", () => {
  assert.equal(extractJsonObject("完全不是 JSON"), null);
  assert.equal(extractJsonObject(""), null);
  // 空对象是合法 JSON，但没有任何字段，仍需能解析出来（由调用方判断字段有效性）
  const empty = extractJsonObject("{}");
  assert.ok(empty);
  assert.equal(empty.index, undefined);
});

test("数组形式不被当作决策结果", () => {
  // 模型偶尔会返回数组，此时应视为失败而不是硬塞给调用方
  assert.equal(extractJsonObject('[{"index": 1}]'), null);
});

/* -------------------------------------------------------------------------- */
/*                    用例 2：候选筛选必须排除不可点元素                        */
/* -------------------------------------------------------------------------- */

test("候选只保留可点击或启用的节点", () => {
  const nodes = [
    makeNode({ index: 0, text: "确定", clickable: true }),
    makeNode({ index: 1, text: "纯文本标签", clickable: false, enabled: true }),
    makeNode({ index: 2, text: "禁用按钮", clickable: true, enabled: false }),
  ];
  const candidates = buildCandidates(nodes);

  // 纯文本标签 clickable=false 但 enabled=true，仍会被保留（用于给模型参考）
  assert.ok(candidates.length >= 1, "至少要保留可点击的那个");
  assert.ok(
    candidates.some((n) => n.text === "确定"),
    "可点击的确定按钮必须在候选里",
  );
});

test("候选排除零宽零高的节点", () => {
  // 有些广告会把元素放在 [0,0][0,0]，点了没反应，不该浪费 token
  const nodes = [
    makeNode({ index: 0, text: "隐藏元素", width: 0, height: 0 }),
    makeNode({ index: 1, text: "正常按钮", width: 200, height: 100 }),
  ];
  const candidates = buildCandidates(nodes);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.text, "正常按钮");
});

test("候选排除面积过大的全屏容器", () => {
  /**
   * 全屏容器常常是 clickable=true 但点了什么都不会发生（或误触发广告跳转）。
   * 面积上限能把它排除掉。
   */
  const nodes = [
    makeNode({ index: 0, text: "", width: 1236, height: 2664 }),
    makeNode({ index: 1, text: "关闭", width: 80, height: 80 }),
  ];
  const candidates = buildCandidates(nodes);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.text, "关闭");
});

test("候选数量受上限约束，避免 token 超预算", () => {
  const nodes = Array.from({ length: 200 }, (_v, i) =>
    makeNode({ index: i, text: `按钮${i}` }),
  );
  const candidates = buildCandidates(nodes);
  assert.ok(candidates.length <= 60, "候选数不得超过 60，否则 prompt 过大");
});

/* -------------------------------------------------------------------------- */
/*                   用例 3：序号还原必须基于筛选后的列表                       */
/* -------------------------------------------------------------------------- */

test("resolveDecision 用筛选后的候选列表还原坐标", () => {
  /**
   * ══ 这是修掉的一个真实缺陷 ══
   * 模型返回的 index 是相对「筛选后的候选列表」的。
   * 如果调用方误用原始 nodes 索引，就会点到完全错误的元素。
   *
   * 构造一个能暴露该问题的场景：
   *   原始 nodes[0] 是零尺寸元素（会被筛掉）
   *   nodes[1] 才是模型选的元素
   * 模型返回 index=0（指候选列表第 0 个 = 原始 nodes[1]）
   */
  const nodes = [
    makeNode({ index: 0, text: "被筛掉的零尺寸", width: 0, height: 0, x: 0, y: 0 }),
    makeNode({ index: 1, text: "确定", x: 500, y: 1600, width: 800, height: 150 }),
  ];

  const resolved = resolveDecision(nodes, { index: 0, reason: "测试", elapsedMs: 10 });
  assert.ok(resolved, "应能还原出坐标");
  // 必须落到「确定」的几何中心，而不是原始 nodes[0]
  assert.equal(resolved.x, 900);
  assert.equal(resolved.y, 1675);
  assert.equal(resolved.node.text, "确定");
});

test("序号越界时返回 null 而不越界读取", () => {
  const nodes = [makeNode({ text: "只有一个" })];
  assert.equal(resolveDecision(nodes, { index: 5, reason: "", elapsedMs: 1 }), null);
  assert.equal(resolveDecision(nodes, { index: -1, reason: "", elapsedMs: 1 }), null);
});

/* -------------------------------------------------------------------------- */
/*                       用例 4：token 估算必须单调且合理                       */
/* -------------------------------------------------------------------------- */

test("中文按字计、英文按四字符计", () => {
  // 中文各 1 token
  assert.equal(estimateTokens("关闭广告"), 4);
  // 英文 4 字符约 1 token
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcdefgh"), 2);
});

test("token 估算随文本长度单调递增", () => {
  const short = estimateTokens("关闭");
  const long = estimateTokens("关闭当前的全屏广告并返回应用主页");
  assert.ok(long > short, "更长的文本必须估算出更多 token");
});

test("空文本估算为零", () => {
  assert.equal(estimateTokens(""), 0);
});

void suite.run();
