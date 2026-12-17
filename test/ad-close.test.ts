/**
 * 关闭广告四层里可以离线验证的判断。
 * 真机点击不在这里跑，这里只保证角落、倒计时和模板不会点到画面中间。
 */

import assert from "node:assert/strict";
import { createSuite } from "./helpers/assert";
import { decodePngRgba } from "../src/main/automation/play-badge";
import { encodePngRgba, frameDistance, type RgbaImage } from "../src/main/automation/image-util";
import { matchButtonTemplates, type ButtonTemplate } from "../src/main/automation/template-match";
import {
  fallbackCorner,
  findCountdownTextNode,
  pageLooksLikeWebAd,
  readCountdownDigits,
  treeHasWebView,
  findContinueNode,
} from "../src/main/automation/ad-layers";
import type { UiNode } from "../src/shared/api";

const suite = createSuite("ad-close.test.ts");
const { test } = suite;

function blank(width: number, height: number, r: number, g: number, b: number): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let index = 0; index < data.length; index += 4) {
    data[index] = r;
    data[index + 1] = g;
    data[index + 2] = b;
    data[index + 3] = 255;
  }
  return { width, height, data };
}

function paint(image: RgbaImage, x: number, y: number, r: number, g: number, b: number): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) {
    return;
  }
  const index = (y * image.width + x) * 4;
  image.data[index] = r;
  image.data[index + 1] = g;
  image.data[index + 2] = b;
  image.data[index + 3] = 255;
}

function node(partial: Partial<UiNode>): UiNode {
  return {
    index: 0,
    text: "",
    desc: "",
    resourceId: "",
    className: "android.view.View",
    clickable: true,
    selected: false,
    enabled: true,
    x: 0,
    y: 0,
    width: 40,
    height: 40,
    depth: 1,
    ...partial,
  };
}

test("倒计时之外的继续文本只在屏幕顶部或底部可作为跳过控件", () => {
  const top = node({ text: "Continue", x: 800, y: 80, width: 120, height: 50 });
  const center = node({ text: "Continue", x: 400, y: 900, width: 120, height: 50 });
  assert.equal(findContinueNode([top], 2000), top);
  assert.equal(findContinueNode([center], 2000), null);
});

test("网页页面会被标成控件树不可靠", () => {
  const nodes = [node({ className: "android.webkit.WebView", width: 1000, height: 2000 })];
  assert.equal(treeHasWebView(nodes), true);
  assert.equal(treeHasWebView([node({ className: "android.widget.Button" })]), false);
});

test("只有网页、没有轮盘按钮时，广告还开着", () => {
  const web = [
    node({ className: "android.webkit.WebView", width: 1080, height: 2200, y: 80 }),
    node({ className: "android.widget.FrameLayout", text: "", width: 1080, height: 2200, y: 80 }),
  ];
  assert.equal(pageLooksLikeWebAd(web), true);

  const roulette = [
    node({ className: "android.webkit.WebView", resourceId: "com.nwz.ichampclient:id/wv_main_wheel" }),
    node({ text: "觀看廣告並玩輪盤", resourceId: "com.nwz.ichampclient:id/tvJoin", y: 1800, width: 400, height: 120 }),
  ];
  assert.equal(pageLooksLikeWebAd(roulette), false);
});

test("角落里的 3s 是倒计时，画面中间的数字不是", () => {
  const corner = node({ text: "3s", x: 40, y: 80, width: 60, height: 40 });
  const middle = node({ text: "3s", x: 400, y: 900, width: 60, height: 40 });
  assert.ok(findCountdownTextNode([corner], 2000));
  assert.equal(findCountdownTextNode([middle], 2000), null);
});

test("保底点击依次落在四个角，不会点到正中间", () => {
  const first = fallbackCorner(1000, 2000, 0);
  const second = fallbackCorner(1000, 2000, 1);
  assert.equal(first.x, 920);
  assert.equal(first.y, 160);
  assert.equal(second.x, 80);
  assert.ok(first.y < 400);
  assert.ok(second.y < 400);
  const wrapped = fallbackCorner(1000, 2000, 4);
  assert.equal(wrapped.x, first.x);
});

test("模板只认四个角里的按钮，画面中间的同样图案不算", () => {
  const mark = blank(18, 18, 0, 0, 0);
  for (let y = 2; y < 16; y += 1) {
    paint(mark, y, y, 255, 255, 255);
    paint(mark, 17 - y, y, 255, 255, 255);
  }
  const template: ButtonTemplate = { kind: "close", name: "skip-test.png", image: mark };

  const cornerScene = blank(180, 320, 30, 80, 40);
  for (let y = 0; y < mark.height; y += 1) {
    for (let x = 0; x < mark.width; x += 1) {
      const from = (y * mark.width + x) * 4;
      paint(cornerScene, 8 + x, 12 + y, mark.data[from] ?? 0, mark.data[from + 1] ?? 0, mark.data[from + 2] ?? 0);
    }
  }
  const hit = matchButtonTemplates(cornerScene, [template]).close;
  assert.ok(hit, "左上角的叉应该被认出来");
  assert.ok(hit.x < 80);
  assert.ok(hit.y < 80);

  const middleScene = blank(180, 320, 30, 80, 40);
  for (let y = 0; y < mark.height; y += 1) {
    for (let x = 0; x < mark.width; x += 1) {
      const from = (y * mark.width + x) * 4;
      paint(middleScene, 80 + x, 140 + y, mark.data[from] ?? 0, mark.data[from + 1] ?? 0, mark.data[from + 2] ?? 0);
    }
  }
  assert.equal(matchButtonTemplates(middleScene, [template]).close, null);
});

test("白色数字 3 能读成倒计时", () => {
  const rows = ["01110", "10001", "00001", "00110", "00001", "10001", "01110"];
  const image = blank(40, 40, 20, 20, 20);
  const scale = 3;
  for (let y = 0; y < rows.length; y += 1) {
    for (let x = 0; x < 5; x += 1) {
      if (rows[y]?.[x] !== "1") {
        continue;
      }
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          paint(image, 8 + x * scale + dx, 8 + y * scale + dy, 250, 250, 250);
        }
      }
    }
  }
  assert.equal(readCountdownDigits(image), "3");
});

test("同一张图的差异是 0，编码后再解还能对上尺寸", () => {
  const image = blank(12, 8, 10, 20, 30);
  paint(image, 2, 2, 200, 10, 10);
  assert.equal(frameDistance(image, image), 0);
  const decoded = decodePngRgba(encodePngRgba(image));
  assert.ok(decoded);
  assert.equal(decoded.width, 12);
  assert.equal(decoded.height, 8);
  assert.ok(frameDistance(image, decoded) < 5);
});

void suite.run();
