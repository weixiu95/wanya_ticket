/**
 * UI 树解析与元素定位的单元测试。
 *
 * 这一层是全项目最容易出错的环节，因为它的输入是 App 真实渲染出来的 XML，
 * 结构千变万化。测试重点：
 * 1. bounds 解析必须严格，坐标异常要丢弃而不是算出错误的点击点；
 * 2. 裁剪后节点数必须显著下降（这决定了大模型的 Token 成本）；
 * 3. 多语言文本匹配（韩文/英文/中文）都要能命中；
 * 4. 区域定位（右上角关闭按钮）要能正确挑出最小的那个热区；
 * 5. WebView 型页面必须被识别，否则后续会一直找不到元素却不知道为什么。
 */

import { parseBounds, parseUiTree, findNode, centerOf, serializeForLlm } from "../src/main/device/ui-parser";
import { createSuite } from "./helpers/assert";

const { test, run, assert } = createSuite("ui-parser.test.ts");

/* -------------------------------------------------------------------------- */
/*                                 测试夹具                                    */
/* -------------------------------------------------------------------------- */

/**
 * 构造一个贴近真实的 uiautomator XML。
 *
 * 结构刻意模仿投票 App 的典型页面：
 * - 大量无语义的布局容器（裁剪时会被丢弃）
 * - 轮盘入口按钮（靠 text 多语言识别）
 * - 右上角关闭图标（只有 content-desc，靠 desc 识别）
 * - 星星数量文本（需要读取，不可点击）
 */
const SAMPLE_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.idolchamp" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">
    <node index="0" text="" resource-id="" class="android.widget.LinearLayout" package="com.idolchamp" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">
      <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.idolchamp" content-desc="" clickable="false" enabled="true" bounds="[0,100][1080,2400]">
        <node index="0" text="룰렛" resource-id="com.idolchamp:id/btn_roulette" class="android.widget.Button" package="com.idolchamp" content-desc="" clickable="true" enabled="true" bounds="[100,800][400,900]" />
        <node index="1" text="123" resource-id="com.idolchamp:id/tv_star_count" class="android.widget.TextView" package="com.idolchamp" content-desc="" clickable="false" enabled="true" bounds="[900,120][1000,180]" />
        <node index="2" text="" resource-id="" class="android.widget.ImageView" package="com.idolchamp" content-desc="닫기" clickable="true" enabled="true" bounds="[1000,50][1060,110]" />
        <node index="3" text="" resource-id="" class="android.widget.ImageView" package="com.idolchamp" content-desc="" clickable="true" enabled="true" bounds="[20,2200][120,2300]" />
        <node index="4" text="" resource-id="" class="android.widget.ImageView" package="com.idolchamp" content-desc="" clickable="true" enabled="true" bounds="[940,2180][1060,2320]" />
      </node>
    </node>
  </node>
</hierarchy>`;

/** WebView 型页面：整页只有一个 WebView 节点 */
const WEBVIEW_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.webkit.WebView" package="com.idolchamp" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]" />
</hierarchy>`;

/** 损坏的 XML */
const BROKEN_XML = `<hierarchy><node text="未闭合`;

/* -------------------------------------------------------------------------- */
/*                                bounds 解析                                  */
/* -------------------------------------------------------------------------- */

test("bounds 正常解析为矩形", () => {
  const rect = parseBounds("[100,200][400,500]");
  assert.deepEqual(rect, { x: 100, y: 200, width: 300, height: 300 });
});

test("bounds 非法格式返回 null", () => {
  assert.equal(parseBounds("100,200,400,500"), null, "无方括号应返回 null");
  assert.equal(parseBounds(""), null, "空串应返回 null");
  assert.equal(parseBounds("garbage"), null, "随机文本应返回 null");
});

test("宽或高为负的 bounds 被丢弃", () => {
  // 右边界小于左边界，说明坐标异常；若放过会产生负宽度的元素
  assert.equal(parseBounds("[400,200][100,500]"), null);
  assert.equal(parseBounds("[100,500][400,200]"), null);
});

test("零宽零高的 bounds 被丢弃", () => {
  // 零尺寸元素点了也无效，属于应当剔除的噪声
  assert.equal(parseBounds("[100,100][100,200]"), null);
});

test("负坐标 bounds 仍可正常解析", () => {
  // 部分机型的滚动容器会有负坐标，不应武断丢弃
  const rect = parseBounds("[-50,-20][100,200]");
  assert.deepEqual(rect, { x: -50, y: -20, width: 150, height: 220 });
});

/* -------------------------------------------------------------------------- */
/*                                  树解析                                     */
/* -------------------------------------------------------------------------- */

const parsed = parseUiTree(SAMPLE_XML);

test("解析出全部可交互或含文本的节点", () => {
  // 夹具中有 5 个有效节点：轮盘按钮、星星文本、关闭图标、2 个无标签图标
  assert.equal(parsed.nodes.length, 5, `实际解析到 ${parsed.nodes.length} 个节点`);
});

test("裁剪效果显著：保留节点数远少于原始节点数", () => {
  // 夹具共 7 个节点，保留 5 个（容器被丢弃）
  assert.ok(
    parsed.nodes.length < parsed.rawNodeCount,
    `保留 ${parsed.nodes.length} 个，原始 ${parsed.rawNodeCount} 个，未发生裁剪`,
  );
});

test("正确读取包名", () => {
  assert.equal(parsed.packageName, "com.idolchamp");
});

test("节点序号连续且从 0 开始", () => {
  parsed.nodes.forEach((node, index) => {
    assert.equal(node.index, index, `第 ${index} 个节点序号错误`);
  });
});

test("可点击属性被正确解析", () => {
  const button = parsed.nodes.find((node) => node.resourceId.endsWith("btn_roulette"));
  assert.ok(button, "未找到轮盘按钮");
  assert.equal(button.clickable, true);
});

test("WebView 型页面被识别", () => {
  const webview = parseUiTree(WEBVIEW_XML);
  assert.equal(webview.isWebViewHeavy, true, "仅一个 WebView 节点时应判定为需视觉兜底");
});

test("正常页面不被误判为 WebView 型", () => {
  assert.equal(parsed.isWebViewHeavy, false);
});

test("损坏的 XML 不抛异常，返回空结果", () => {
  // 关键：解析失败必须优雅降级，否则一次异常就会让整个任务中断
  const broken = parseUiTree(BROKEN_XML);
  assert.equal(broken.nodes.length, 0);
  assert.equal(broken.isWebViewHeavy, true, "无法解析时应走兜底");
});

test("空 XML 不抛异常", () => {
  const empty = parseUiTree("");
  assert.equal(empty.nodes.length, 0);
});

/* -------------------------------------------------------------------------- */
/*                                  元素定位                                   */
/* -------------------------------------------------------------------------- */

test("按 resource-id 完整匹配", () => {
  const node = findNode(parsed.nodes, {
    by: "id",
    value: "com.idolchamp:id/btn_roulette",
  });
  assert.ok(node, "未按完整 id 找到轮盘按钮");
});

test("按 resource-id 后缀匹配（跨渠道包更稳）", () => {
  // 这是最常用的策略：不同渠道包前缀可能不同，但 id/xxx 部分稳定
  const node = findNode(parsed.nodes, { by: "idSuffix", value: "id/btn_roulette" });
  assert.ok(node, "未按 id 后缀找到轮盘按钮");
});

test("按韩文文本匹配", () => {
  const node = findNode(parsed.nodes, { by: "text", value: "룰렛" });
  assert.ok(node, "未按韩文文本找到元素");
});

test("文本匹配忽略大小写与首尾空白", () => {
  const node = findNode(parsed.nodes, { by: "text", value: "  123  " });
  assert.ok(node, "文本匹配未做归一化处理");
});

test("多语言候选文本匹配（textAny）", () => {
  // 同一按钮在不同语言版本中显示不同文字，必须同时列出
  const node = findNode(parsed.nodes, {
    by: "textAny",
    values: ["Roulette", "룰렛", "轮盘"],
  });
  assert.ok(node, "多语言候选未命中");
});

test("按 content-desc 找到无语义的图标按钮", () => {
  // 关闭按钮往往没有 text，只有无障碍描述，这是识别它的唯一依据
  const node = findNode(parsed.nodes, { by: "desc", value: "닫기" });
  assert.ok(node, "未按 content-desc 找到关闭按钮");
});

test("按序号取节点", () => {
  const node = findNode(parsed.nodes, { by: "index", value: 0 });
  assert.ok(node, "未按序号取到节点");
  assert.equal(node.index, 0);
});

test("越界序号返回 null 而不抛异常", () => {
  const node = findNode(parsed.nodes, { by: "index", value: 999 });
  assert.equal(node, null);
});

test("区域定位挑出右上角最小的可点击热区", () => {
  /**
   * 夹具中右上角有两个可点击元素：
   * - 关闭图标 [1000,50][1060,110] 面积 3600
   * - 右下角图标 [940,2180][1060,2320] 不在右上区域
   * 期望挑中关闭图标（面积最小），这是广告关闭按钮的典型特征。
   */
  const node = findNode(parsed.nodes, { by: "region", region: "topRight" });
  assert.ok(node, "未找到右上角元素");
  assert.equal(node.desc, "닫기", `挑中了错误的元素: ${node.desc || node.className}`);
});

test("无匹配文本时返回 null", () => {
  const node = findNode(parsed.nodes, { by: "text", value: "不存在的文字" });
  assert.equal(node, null);
});

/* -------------------------------------------------------------------------- */
/*                              中心点与序列化                                 */
/* -------------------------------------------------------------------------- */

test("中心点计算正确", () => {
  const node = {
    index: 0,
    text: "",
    desc: "",
    resourceId: "",
    className: "",
    clickable: true,
    selected: false,
    enabled: true,
    x: 100,
    y: 200,
    width: 300,
    height: 100,
    depth: 1,
  };
  assert.deepEqual(centerOf(node), { x: 250, y: 250 });
});

test("序列化给大模型的文本包含序号与可点标记", () => {
  const text = serializeForLlm(parsed.nodes);
  assert.ok(text.includes("[0]"), "缺少节点序号");
  assert.ok(text.includes("可点"), "缺少可点击标记");
  assert.ok(text.includes("룰렛"), "缺少节点文本");
});

test("序列化遵守节点数量上限", () => {
  // 上限的意义是控制 Token 消耗，绝不能因为页面复杂就无限发送
  const many = Array.from({ length: 500 }, (_, index) => ({
    index,
    text: `节点${index}`,
    desc: "",
    resourceId: "",
    className: "android.widget.TextView",
    clickable: false,
    selected: false,
    enabled: true,
    x: 0,
    y: index * 10,
    width: 100,
    height: 10,
    depth: 1,
  }));

  const text = serializeForLlm(many, 50);
  const lineCount = text.split("\n").length;
  assert.equal(lineCount, 50, `实际输出 ${lineCount} 行，未遵守上限`);
});

test("序列化优先保留可点击节点", () => {
  /**
   * 构造 200 个纯文本节点 + 5 个可点击节点。
   * 上限 50 时，5 个可点击节点必须全部保留——
   * 因为模型需要决策的是「点哪个」，纯文本只是上下文。
   */
  const textNodes = Array.from({ length: 200 }, (_, index) => ({
    index,
    text: `文本${index}`,
    desc: "",
    resourceId: "",
    className: "android.widget.TextView",
    clickable: false,
    selected: false,
    enabled: true,
    x: 0,
    y: index * 10,
    width: 100,
    height: 10,
    depth: 1,
  }));

  const clickableNodes = Array.from({ length: 5 }, (_, index) => ({
    index: 1000 + index,
    text: `按钮${index}`,
    desc: "",
    resourceId: "",
    className: "android.widget.Button",
    clickable: true,
    selected: false,
    enabled: true,
    x: 0,
    y: 0,
    width: 100,
    height: 50,
    depth: 1,
  }));

  const text = serializeForLlm([...textNodes, ...clickableNodes], 50);
  for (let index = 0; index < 5; index += 1) {
    assert.ok(text.includes(`按钮${index}`), `可点击节点 按钮${index} 被截断丢弃`);
  }
});

// 启动执行
void run();
