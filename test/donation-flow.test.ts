/**
 * 明星捐赠独立流程：文字归一、模型回复解析、框体过滤、控件树匹配与顶部差异。
 *
 * 这些用例都来自真机踩过的坑：
 *   - 繁体界面「明星捐贈 / 貢獻 / 確認」必须能被简体关键字命中；
 *   - 模型在目标不存在时会编造坐标，框体过滤 + 裁剪复核要能挡掉；
 *   - 「貢獻者」不能当成「貢獻」按钮；
 *   - 黄星数量按 5 的倍数向下取，不足 5 颗不捐。
 */

import assert from "node:assert/strict";
import type { UiNode } from "../src/shared/api";
import { createSuite } from "./helpers/assert";
import type { RgbaImage } from "../src/main/automation/image-util";
import {
  boxCenter,
  boxHeight,
  boxWidth,
  contentBandDifference,
  hasDialogAnchor,
  matchUiNodes,
  normalizeText,
  parseJsonLoose,
  parseLocateHits,
  parseNumberReply,
  parseSemanticCenter,
  parseYesReply,
  textMatchScore,
  toDonationAmount,
} from "../src/main/automation/idolchamp-donation";

const suite = createSuite("donation-flow.test.ts");
const { test } = suite;

function node(
  text: string,
  x: number,
  y: number,
  width = 400,
  height = 80,
  overrides: Partial<UiNode> = {},
): UiNode {
  return {
    index: 0,
    text,
    desc: "",
    resourceId: "",
    className: "android.widget.TextView",
    clickable: true,
    selected: false,
    enabled: true,
    x,
    y,
    width,
    height,
    depth: 1,
    ...overrides,
  };
}

test("黄星按 5 的倍数向下取，不足 5 颗不捐", () => {
  assert.equal(toDonationAmount(6), 5);
  assert.equal(toDonationAmount(20), 20);
  assert.equal(toDonationAmount(23), 20);
  assert.equal(toDonationAmount(5), 5);
  assert.equal(toDonationAmount(4), 0);
  assert.equal(toDonationAmount(0), 0);
  assert.equal(toDonationAmount(Number.NaN), 0);
});

test("简繁归一：明星捐贈 与 明星捐赠 归一后相同", () => {
  assert.equal(normalizeText("明星捐贈"), "明星捐赠");
  assert.equal(normalizeText(" 輸入 Star CHAMSIM "), "输入starchamsim");
  assert.equal(normalizeText("參與後不可回收您的CHAMSIM。"), "参与后不可回收您的chamsim");
  assert.equal(textMatchScore("明星捐贈", "明星捐赠"), 1);
  assert.equal(textMatchScore("確認", "确认"), 1);
});

test("相似度：包含关系得 0.9 以上，但不等于完全相等", () => {
  const score = textMatchScore("貢獻者", "貢獻");
  assert.ok(score >= 0.9 && score < 1, `score=${score}`);
  assert.ok(textMatchScore("參與後不可回收您的CHAMSIM。您想參與集資嗎?", "參與後不可回收您的CHAMSIM") >= 0.9);
  assert.equal(textMatchScore("我的 CHAMSIM", "我的 CHAMSIM"), 1);
});

test("解析模型回复：兼容 markdown 围栏、前后解释和数组", () => {
  assert.deepEqual(parseJsonLoose('```json\n{"a": 1}\n```'), { a: 1 });
  const mixed = '识别结果如下：[{"text":"明星捐贈","box":[37,691,769,716]}] 以上。';
  const parsed = parseJsonLoose(mixed);
  assert.ok(Array.isArray(parsed));
  assert.equal(parseJsonLoose("完全没有 JSON"), null);
});

test("定位结果：归一化到 0~1000、剪裁越界、繁体文字判为完全命中", () => {
  const reply = '[{"text":"明星捐贈","box":[37,691,769,716]}]';
  const hits = parseLocateHits(reply, "明星捐赠");
  assert.equal(hits.length, 1);
  const hit = hits[0];
  assert.ok(hit);
  assert.equal(hit.exact, true);
  assert.equal(hit.source, "vlm");
  assert.deepEqual(hit.box, [37, 691, 769, 716]);
  assert.equal(boxWidth(hit), 732);
  assert.equal(boxHeight(hit), 25);
  assert.deepEqual(boxCenter(hit), { x: 403, y: 703.5 });

  const clamped = parseLocateHits('[{"text":"確認","box":[-20,900,1200,960]}]', "確認");
  assert.equal(clamped.length, 1);
  assert.deepEqual(clamped[0]?.box, [0, 900, 1000, 960]);
});

test("定位结果：框高超过屏高 11% 的大框是幻觉，直接丢弃", () => {
  const reply = '[{"text":"我的 CHAMSIM","box":[50,700,950,920]}]';
  assert.equal(parseLocateHits(reply, "我的 CHAMSIM").length, 0);
});

test("定位结果：「貢獻者」不能当成「貢獻」，只允许完全相等时被过滤", () => {
  const reply = '[{"text":"2,697 貢獻者","box":[196,452,296,473]}]';
  const loose = parseLocateHits(reply, "貢獻", 0.8);
  assert.equal(loose.length, 1);
  assert.equal(loose[0]?.exact, false);
  // 调用方要求 exact=true 时自行过滤；这里验证 exact 标志正确
  assert.equal(loose.filter((hit) => hit.exact).length, 0);
});

test("定位结果：模型说找不到时返回空数组，乱给的文字也不收", () => {
  assert.equal(parseLocateHits('[{"found":false}]', "明星捐赠").length, 0);
  assert.equal(parseLocateHits("[]", "明星捐赠").length, 0);
  assert.equal(parseLocateHits('[{"text":"今天任務","box":[10,20,80,40]}]', "明星捐贈").length, 0);
  assert.equal(parseLocateHits("不是 JSON", "明星捐贈").length, 0);
});

test("语义定位：对象形与直接的 [x, y] 数组都能解析", () => {
  const obj =
    '{"found":true,"title":"December IDOLCHAMP FAN PD Donation","center":[370,368],"box":[48,246,777,436]}';
  const parsed = parseSemanticCenter(obj);
  assert.ok(parsed);
  assert.equal(parsed.cx, 370);
  assert.equal(parsed.cy, 368);
  assert.equal(parsed.title, "December IDOLCHAMP FAN PD Donation");
  assert.deepEqual(parsed.box, [48, 246, 777, 436]);

  const arr = parseSemanticCenter("[419, 638]");
  assert.ok(arr);
  assert.equal(arr.cx, 419);
  assert.equal(arr.cy, 638);
  assert.equal(arr.box, null);

  assert.equal(parseSemanticCenter('{"found":false}'), null);
  assert.equal(parseSemanticCenter("无法判断"), null);
});

test("读数与裁剪复核回复的解析", () => {
  assert.equal(parseNumberReply("6"), 6);
  assert.equal(parseNumberReply("图中数字是 23 颗"), 23);
  assert.equal(parseNumberReply("看不清"), null);
  assert.equal(parseYesReply('{"yes": true}'), true);
  assert.equal(parseYesReply('{"yes": false}'), false);
  assert.equal(parseYesReply("是"), true);
  assert.equal(parseYesReply("否"), false);
});

test("控件树匹配：繁体节点与简体关键字能对上，坐标换算成 0~1000", () => {
  const nodes = [
    node("明星捐贈", 40, 80, 240, 60, { clickable: false }),
    node("我的 CHAMSIM", 48, 422, 293, 62, { clickable: false }),
    node("1", 375, 420, 25, 67, { clickable: false }),
    node("貢獻", 95, 771, 1046, 155),
  ];
  const header = matchUiNodes(nodes, "明星捐赠", 0.82, 1236, 2664);
  assert.equal(header.length, 1);
  assert.equal(header[0]?.exact, true);
  assert.equal(header[0]?.source, "ui");
  const box = header[0]?.box;
  assert.ok(box);
  const closeTo = (actual: number, expect: number): boolean => Math.abs(actual - expect) < 0.1;
  assert.ok(closeTo(box[0], (40 / 1236) * 1000));
  assert.ok(closeTo(box[1], (80 / 2664) * 1000));
  assert.ok(closeTo(box[2], (280 / 1236) * 1000));
  assert.ok(closeTo(box[3], (140 / 2664) * 1000));

  const button = matchUiNodes(nodes, "貢獻", 0.82, 1236, 2664).filter((hit) => hit.exact);
  assert.equal(button.length, 1);
  assert.ok(Math.abs(boxWidth(button[0]!) - (1046 / 1236) * 1000) < 0.01);
});

test("顶部内容带差异：同一画面约 0，滑走一屏明显变大；只看 54%~75% 高度", () => {
  const base = blankImage(120, 200, 240, 240, 240);
  const same = blankImage(120, 200, 240, 240, 240);
  assert.equal(contentBandDifference(base, same), 0);

  // 只改顶部 banner 区（y < 54%），不应影响差异
  const bannerChanged = blankImage(120, 200, 240, 240, 240);
  paint(bannerChanged, 0, 0, 120, 100, 30, 60, 200);
  assert.equal(contentBandDifference(base, bannerChanged), 0);

  // 改内容带（y 54%~75%），差异明显
  const scrolled = blankImage(120, 200, 240, 240, 240);
  paint(scrolled, 0, 110, 120, 150, 20, 20, 20);
  assert.ok(contentBandDifference(base, scrolled) > 20);
});

/** 做一张纯色图 */
function blankImage(width: number, height: number, red: number, green: number, blue: number): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data[index * 4] = red;
    data[index * 4 + 1] = green;
    data[index * 4 + 2] = blue;
    data[index * 4 + 3] = 255;
  }
  return { width, height, data };
}

/** 在图上涂一块矩形 */
function paint(
  image: RgbaImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  red: number,
  green: number,
  blue: number,
): void {
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const index = (y * image.width + x) * 4;
      image.data[index] = red;
      image.data[index + 1] = green;
      image.data[index + 2] = blue;
    }
  }
}

test("弹窗锚点校验：模糊高分但缺锚点原文不算命中", () => {
  // 「我的 CHAMSIM」对弹窗锚点的 LCS 滑窗分 0.889，但并不是弹窗文本
  assert.equal(textMatchScore("我的 CHAMSIM", "參與後不可回收您的CHAMSIM") > 0.8, true);
  assert.equal(hasDialogAnchor("我的 CHAMSIM", "參與後不可回收您的CHAMSIM"), false);
});

test("弹窗锚点校验：真正的弹窗文本（含简繁/空格差异）算命中", () => {
  assert.equal(hasDialogAnchor("參與後不可回收您的CHAMSIM。您想參與集資嗎?", "參與後不可回收您的CHAMSIM"), true);
  // normalizeText 会把繁体折成简体、去掉标点空格，简体版同样命中
  assert.equal(hasDialogAnchor("参与后不可回收您的 CHAMSIM", "參與後不可回收您的CHAMSIM"), true);
});

void suite.run();
