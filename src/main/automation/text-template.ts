/**
 * 固定文字按钮的截图模板匹配（三层定位的第 2 层）。
 *
 * 按钮文字固定不变 → 把按钮整颗抠成小图存进 img/text-btns/，
 * DOM 定位失败时直接在截图中按灰度相关找。特点：
 *   - 离线、毫秒级（缩图后全屏滑窗），不花 token；
 *   - 轮播图上的宣传语是「文字内容像」，模板要求「像素级长得像」，
 *     字体颜色背景对不上就过不了分数线，天然抗轮播误导。
 *
 * 模板文件命名：`<任意名>.png`，整颗按钮（含背景）截下来即可。
 * 目录不存在或为空时本层自动跳过，不影响主流程。
 *
 * 用法约定：
 *   加载：loadTextTemplates(dir)（带缓存，按目录记一次）
 *   匹配：matchTextTemplate(image, templates, name?) —— name 给定
 *   时只找该模板，否则返回全屏得分最高的一颗。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodePngRgba } from "./play-badge";
import { downscaleImage, type RgbaImage } from "./image-util";
import type { ButtonTemplate } from "./template-match";

/** 屏幕先缩 3 倍再滑窗（1236→412 宽），和按钮模板层同一策略 */
const SEARCH_SCALE = 3;

/** 灰度相关及格线：按钮字体渲染一致时通常 ≥0.7，换肤/深色底会掉线 */
const TEXT_MATCH_SCORE = 0.68;

export interface TextTemplateHit {
  name: string;
  score: number;
  /** 原图像素坐标（中心点） */
  x: number;
  y: number;
}

/** 找模板目录。开发在项目 img/text-btns，打包在 resources/text-btns */
export function resolveTextTemplateDir(): string | null {
  const candidates = [join(process.cwd(), "img", "text-btns")];
  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, "text-btns"));
  }
  try {
    const electron = require("electron") as { app?: { getAppPath?: () => string } };
    const appPath = electron.app?.getAppPath?.();
    if (appPath) {
      candidates.push(join(appPath, "img", "text-btns"));
    }
  } catch {
    // 纯 node 测试环境没有 Electron
  }
  for (const dir of candidates) {
    if (existsSync(dir)) {
      return dir;
    }
  }
  return null;
}

/** 加载目录里的文字模板（png），坏图跳过 */
export function loadTextTemplates(dir: string): ButtonTemplate[] {
  const templates: ButtonTemplate[] = [];
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".png"));
  } catch {
    return templates;
  }
  for (const file of files) {
    try {
      const image = decodePngRgba(readFileSync(join(dir, file)));
      if (image && image.width >= 8 && image.height >= 8) {
        templates.push({ kind: "play", name: file, image });
      }
    } catch {
      // 单张坏图不影响其它模板
    }
  }
  return templates;
}

function grayAt(image: RgbaImage, x: number, y: number): number {
  const index = (y * image.width + x) * 4;
  const r = image.data[index] ?? 0;
  const g = image.data[index + 1] ?? 0;
  const b = image.data[index + 2] ?? 0;
  return r * 0.3 + g * 0.59 + b * 0.11;
}

/** 把模板摊平成取样点（每 2px 采一个，控制计算量） */
function templateSamples(
  template: ButtonTemplate,
  scale: number,
): Array<{ tx: number; ty: number; gray: number; mean: number }> | null {
  const tplWidth = Math.max(6, Math.round(template.image.width * scale));
  const tplHeight = Math.max(6, Math.round(template.image.height * scale));
  const samples: Array<{ tx: number; ty: number; gray: number; mean: number }> = [];
  let sum = 0;
  for (let ty = 0; ty < tplHeight; ty += 2) {
    for (let tx = 0; tx < tplWidth; tx += 2) {
      const sx = Math.min(template.image.width - 1, Math.round(tx / scale));
      const sy = Math.min(template.image.height - 1, Math.round(ty / scale));
      const gray = grayAt(template.image, sx, sy);
      sum += gray;
      samples.push({ tx, ty, gray, mean: 0 });
    }
  }
  if (samples.length < 20) {
    return null;
  }
  const mean = sum / samples.length;
  for (const sample of samples) {
    sample.mean = mean;
  }
  return samples;
}

/** 在缩小图里对单颗模板做全屏滑窗，返回最像位置（缩小图像素） */
function bestWindow(
  small: RgbaImage,
  template: ButtonTemplate,
  scale: number,
): { score: number; x: number; y: number } | null {
  const tplWidth = Math.max(6, Math.round(template.image.width * scale));
  const tplHeight = Math.max(6, Math.round(template.image.height * scale));
  if (tplWidth >= small.width || tplHeight >= small.height) {
    return null;
  }
  const samples = templateSamples(template, scale);
  if (!samples) {
    return null;
  }
  let best: { score: number; x: number; y: number } | null = null;
  const stride = Math.max(1, Math.min(3, Math.round(Math.min(tplWidth, tplHeight) / 12)));
  for (let y = 0; y + tplHeight <= small.height; y += stride) {
    for (let x = 0; x + tplWidth <= small.width; x += stride) {
      let meanI = 0;
      for (const sample of samples) {
        meanI += grayAt(small, x + sample.tx, y + sample.ty);
      }
      meanI /= samples.length;
      let num = 0;
      let denT = 0;
      let denI = 0;
      for (const sample of samples) {
        const diffT = sample.gray - sample.mean;
        const diffI = grayAt(small, x + sample.tx, y + sample.ty) - meanI;
        num += diffT * diffI;
        denT += diffT * diffT;
        denI += diffI * diffI;
      }
      const den = Math.sqrt(denT * denI);
      const score = den === 0 ? 0 : num / den;
      if (!best || score > best.score) {
        best = { score, x: x + tplWidth / 2, y: y + tplHeight / 2 };
      }
    }
  }
  return best;
}

/**
 * 全屏找文字模板。
 *
 * @param onlyName 只匹配指定模板名（含该文件名）；不传则全部试一遍取最高分
 * @returns 过线的命中；没有返回 null
 */
export function matchTextTemplate(
  image: RgbaImage,
  templates: ButtonTemplate[],
  onlyName?: string,
): TextTemplateHit | null {
  if (templates.length === 0) {
    return null;
  }
  const factor = image.width >= 700 ? SEARCH_SCALE : 1;
  const scale = 1 / factor;
  const small = factor > 1 ? downscaleImage(image, scale) : image;

  let best: TextTemplateHit | null = null;
  for (const template of templates) {
    if (onlyName && !template.name.includes(onlyName)) {
      continue;
    }
    const hit = bestWindow(small, template, scale);
    if (hit && hit.score >= TEXT_MATCH_SCORE) {
      if (!best || hit.score > best.score) {
        best = {
          name: template.name,
          score: hit.score,
          x: Math.round(hit.x / scale),
          y: Math.round(hit.y / scale),
        };
      }
    }
  }
  return best;
}
