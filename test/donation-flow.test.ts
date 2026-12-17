/**
 * 明星捐赠：黄星取 5 的倍数，点第一张卡片，确认弹窗只点确认。
 */

import assert from "node:assert/strict";
import type { UiNode } from "../src/shared/api";
import { createSuite } from "./helpers/assert";
import type { RgbaImage } from "../src/main/automation/image-util";
import {
  findContributeButton,
  findDonateConfirm,
  findDonationHeader,
  findFirstCampaign,
  findPinkDonationCard,
  readOwnedStars,
  showsDonationAmount,
  toDonationAmount,
} from "../src/main/automation/donation-flow";

const suite = createSuite("donation-flow.test.ts");
const { test } = suite;

function node(
  text: string,
  x: number,
  y: number,
  width = 400,
  height = 80,
  clickable = true,
): UiNode {
  return {
    index: 0,
    text,
    desc: "",
    resourceId: "",
    className: "android.widget.TextView",
    clickable,
    selected: false,
    enabled: true,
    x,
    y,
    width,
    height,
    depth: 1,
  };
}

test("黄星按 5 的倍数向下取，不足 5 颗不捐", () => {
  assert.equal(toDonationAmount(6), 5);
  assert.equal(toDonationAmount(20), 20);
  assert.equal(toDonationAmount(23), 20);
  assert.equal(toDonationAmount(4), 0);
  assert.equal(toDonationAmount(0), 0);
});

test("只读我的 CHAMSIM 旁边的黄星，不拿已募得的大数字", () => {
  const nodes = [
    node("明星捐贈", 80, 40, 300, 60, false),
    node("333,938 已募得", 80, 900, 400, 50, false),
    node("我的 CHAMSIM ★ 6", 40, 1400, 500, 60, false),
    node("充值", 900, 1400, 120, 60),
  ];
  assert.equal(readOwnedStars(nodes), 6);
});

test("黄星和「我的 CHAMSIM」分成两个节点时也能读到", () => {
  const nodes = [
    node("我的 CHAMSIM", 40, 1400, 360, 60, false),
    node("6", 420, 1400, 80, 60, false),
    node("333938", 80, 900, 200, 50, false),
  ];
  assert.equal(readOwnedStars(nodes), 6);
});

test("繁体标题「明星捐贈」能认成明星捐赠", () => {
  const header = findDonationHeader([node("明星捐贈", 40, 80, 240, 60, false)]);
  assert.ok(header);
  assert.equal(header.text, "明星捐贈");
});

test("标题被拆成「明星」和「捐贈」时仍算找到", () => {
  const header = findDonationHeader([
    node("明星", 40, 80, 80, 60, false),
    node("捐贈", 130, 80, 80, 60, false),
  ]);
  assert.ok(header);
});

test("只有繁体「參與集資」和「確認」时也能点确认", () => {
  const nodes = [
    node("您想參與集資嗎?", 80, 900, 800, 120, false),
    node("取消", 120, 1100, 300, 100),
    node("確認", 520, 1100, 300, 100),
  ];
  const confirm = findDonateConfirm(nodes);
  assert.ok(confirm);
  assert.equal(confirm.text, "確認");
});

test("没有标题节点时，仍点左边第一张已募得卡片", () => {
  const nodes = [
    node("December IDOLCHAMP FAN PD Donation", 40, 700, 700, 80, false),
    node("333,938 已募得", 40, 800, 400, 40, false),
    node("&TEAM Donation", 780, 720, 400, 80, false),
  ];
  const card = findFirstCampaign(nodes);
  assert.ok(card);
  assert.match(card.text, /December/);
});

test("截图上的粉色卡片中间有白心也能定位", () => {
  const image = blankImage(200, 400, 245, 236, 220);
  paint(image, 20, 80, 100, 180, 255, 90, 150);
  paint(image, 45, 110, 75, 150, 255, 255, 255);
  paint(image, 20, 300, 50, 318, 255, 90, 150);
  const point = findPinkDonationCard(image);
  assert.ok(point);
  assert.ok(point.x > 20 && point.x < 100);
  assert.ok(point.y > 80 && point.y < 180);
});

test("并排两张卡片时点左边第一张", () => {
  const nodes = [
    node("明星捐贈", 40, 80, 240, 60, false),
    node("December IDOLCHAMP FAN PD Donation", 40, 700, 700, 80, false),
    node("333,938 已募得", 40, 800, 400, 40, false),
    node("&TEAM Donation", 780, 720, 400, 80, false),
    node("46,452 已募得", 780, 820, 300, 40, false),
  ];
  const card = findFirstCampaign(nodes);
  assert.ok(card);
  assert.match(card.text, /December/);
});

test("贡献按钮不把贡献者人数算进去", () => {
  const nodes = [
    node("2,697 貢獻者", 40, 600, 300, 40, false),
    node("貢獻", 200, 500, 200, 40, false),
    node("貢獻", 120, 1600, 900, 120),
  ];
  const button = findContributeButton(nodes);
  assert.ok(button);
  assert.equal(button.y, 1600);
});

test("图片提示原句的简繁体均能认出不可回收确认弹窗", () => {
  const nodes = [
    node("參與後不可回收您的CHAMSIM。您想參與集資嗎?", 80, 900, 800, 120, false),
    node("取消", 120, 1100, 300, 100),
    node("確認", 520, 1100, 300, 100),
  ];
  assert.equal(findDonateConfirm(nodes)?.text, "確認");
});

test("不可回收弹窗点确认，不点取消", () => {
  const nodes = [
    node("參與後不可回收您的 CHAMSIM。您想參與集資嗎?", 80, 900, 800, 120, false),
    node("取消", 120, 1100, 300, 100),
    node("确认", 520, 1100, 300, 100),
  ];
  const confirm = findDonateConfirm(nodes);
  assert.ok(confirm);
  assert.equal(confirm.text, "确认");
});

test("没有不可回收这句时，页面上的确认不能当捐赠确认", () => {
  const nodes = [node("确认", 400, 900, 300, 80)];
  assert.equal(findDonateConfirm(nodes), null);
});

test("输入核对只认完整数字，日期里的 5 不算", () => {
  const nodes = [
    node("2026.12.31 23:59:59(KST) 已結束", 80, 200, 600, 40, false),
    node("輸入 Star CHAMSIM", 80, 500, 700, 100),
  ];
  assert.equal(showsDonationAmount(nodes, 5), false);
  nodes.push(node("5", 200, 520, 80, 60, false));
  assert.equal(showsDonationAmount(nodes, 5), true);
});

/** 做一张纯色图，用来核对粉色卡片的位置 */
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

void suite.run();
