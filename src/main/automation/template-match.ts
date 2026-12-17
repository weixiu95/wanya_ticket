import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodePngRgba } from "./play-badge";
import { downscaleImage, type RgbaImage } from "./image-util";

/** 模板是关闭叉、倒计时，还是 Google Play */
export type ButtonKind = "close" | "countdown" | "play";

/** 比中的一颗按钮，坐标是原图像素 */
export interface TemplateHit {
  kind: ButtonKind;
  name: string;
  score: number;
  x: number;
  y: number;
}

export interface ButtonTemplate {
  kind: ButtonKind;
  name: string;
  image: RgbaImage;
}

/** 四种按钮里各自最像的那一处 */
export interface ButtonMatches {
  close: TemplateHit | null;
  countdown: TemplateHit | null;
  play: TemplateHit | null;
}

const MATCH_SCALE = 3;
const CLOSE_SCORE = 0.64;
const COUNTDOWN_SCORE = 0.55;
const PLAY_SCORE = 0.7;

/**
 * 找存放按钮小图的目录。
 * 开发时在项目的 img/btn，打包后在 resources/btn。
 */
export function resolveTemplateDir(): string | null {
  const candidates = [join(process.cwd(), "img", "btn")];
  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, "btn"));
  }
  try {
    const electron = require("electron") as { app?: { getAppPath?: () => string } };
    const appPath = electron.app?.getAppPath?.();
    if (appPath) {
      candidates.push(join(appPath, "img", "btn"));
    }
  } catch {
    // 纯节点测试里没有 Electron
  }

  for (const dir of candidates) {
    if (existsSync(dir)) {
      return dir;
    }
  }
  return null;
}

function kindFromName(name: string): ButtonKind | null {
  const lower = name.toLowerCase();
  if (lower.includes("countdown")) {
    return "countdown";
  }
  if (lower.includes("play")) {
    return "play";
  }
  if (lower.includes("skip") || lower.includes("close")) {
    return "close";
  }
  return null;
}

/** 读入 btn 目录里的小图。读不到的文件跳过，不让整轮广告停住 */
export function loadButtonTemplates(dir: string): ButtonTemplate[] {
  const loaded: ButtonTemplate[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return loaded;
  }

  for (const name of names) {
    const kind = kindFromName(name);
    if (!kind || !name.toLowerCase().endsWith(".png")) {
      continue;
    }
    try {
      const image = decodePngRgba(readFileSync(join(dir, name)));
      if (!image || image.width < 8 || image.height < 8) {
        continue;
      }
      loaded.push({ kind, name, image });
    } catch {
      // 一张坏图不影响其他模板
    }
  }
  return loaded;
}

function keepsPixel(kind: ButtonKind, r: number, g: number, b: number, a: number): boolean {
  if (a < 180) {
    return false;
  }
  // Google Play 小图带了背景，只留彩色三角，避免把黄色游戏画面认成它
  if (kind === "play") {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    return max - min > 45 && max > 70;
  }
  return true;
}

function grayAt(image: RgbaImage, x: number, y: number): number {
  const index = (y * image.width + x) * 4;
  const r = image.data[index] ?? 0;
  const g = image.data[index + 1] ?? 0;
  const b = image.data[index + 2] ?? 0;
  return r * 0.3 + g * 0.59 + b * 0.11;
}

/**
 * 在缩小后的画面上滑动一块模板，返回最像的位置。
 * 分数是相关系数，1 表示一模一样。
 */
function bestScore(
  image: RgbaImage,
  template: ButtonTemplate,
  scale: number,
): { score: number; x: number; y: number } | null {
  const tplWidth = Math.max(6, Math.round(template.image.width * scale));
  const tplHeight = Math.max(6, Math.round(template.image.height * scale));
  if (tplWidth >= image.width || tplHeight >= image.height) {
    return null;
  }

  const samples: Array<{ tx: number; ty: number; gray: number }> = [];
  const stepIn = 2;
  for (let ty = 0; ty < tplHeight; ty += stepIn) {
    for (let tx = 0; tx < tplWidth; tx += stepIn) {
      const sx = Math.min(template.image.width - 1, Math.round(tx / scale));
      const sy = Math.min(template.image.height - 1, Math.round(ty / scale));
      const index = (sy * template.image.width + sx) * 4;
      const r = template.image.data[index] ?? 0;
      const g = template.image.data[index + 1] ?? 0;
      const b = template.image.data[index + 2] ?? 0;
      const a = template.image.data[index + 3] ?? 0;
      if (!keepsPixel(template.kind, r, g, b, a)) {
        continue;
      }
      samples.push({ tx, ty, gray: r * 0.3 + g * 0.59 + b * 0.11 });
    }
  }
  if (samples.length < 12) {
    return null;
  }

  let meanT = 0;
  for (const sample of samples) {
    meanT += sample.gray;
  }
  meanT /= samples.length;

  let best: { score: number; x: number; y: number } | null = null;
  // 顶部只看到 16% 高度。再往下是广告画面，上次把叉认成了画面上的圆，点在了 y=639
  const windows = [
    { x: 0, y: Math.floor(image.height * 0.02), w: Math.floor(image.width * 0.38), h: Math.floor(image.height * 0.16) },
    { x: Math.floor(image.width * 0.62), y: Math.floor(image.height * 0.02), w: Math.floor(image.width * 0.38), h: Math.floor(image.height * 0.16) },
    { x: 0, y: Math.floor(image.height * 0.74), w: Math.floor(image.width * 0.38), h: Math.floor(image.height * 0.18) },
    { x: Math.floor(image.width * 0.62), y: Math.floor(image.height * 0.74), w: Math.floor(image.width * 0.38), h: Math.floor(image.height * 0.18) },
  ];

  for (const window of windows) {
    const maxX = Math.min(image.width - tplWidth, window.x + window.w - tplWidth);
    const maxY = Math.min(image.height - tplHeight, window.y + window.h - tplHeight);
    // 小图标步子要密，否则细叉会刚好落在两次取样中间
    const stride = Math.max(1, Math.min(3, Math.round(Math.min(tplWidth, tplHeight) / 10)));
    for (let y = window.y; y <= maxY; y += stride) {
      for (let x = window.x; x <= maxX; x += stride) {
        let meanI = 0;
        for (const sample of samples) {
          meanI += grayAt(image, x + sample.tx, y + sample.ty);
        }
        meanI /= samples.length;

        let num = 0;
        let denT = 0;
        let denI = 0;
        for (const sample of samples) {
          const diffT = sample.gray - meanT;
          const diffI = grayAt(image, x + sample.tx, y + sample.ty) - meanI;
          num += diffT * diffI;
          denT += diffT * diffT;
          denI += diffI * diffI;
        }
        const den = Math.sqrt(denT * denI);
        const score = den === 0 ? 0 : num / den;
        const centerX = x + tplWidth / 2;
        const centerY = y + tplHeight / 2;
        if (!best || score > best.score) {
          best = { score, x: centerX, y: centerY };
        }
      }
    }
  }
  return best;
}

function acceptScore(kind: ButtonKind, score: number): boolean {
  if (kind === "play") {
    return score >= PLAY_SCORE;
  }
  if (kind === "countdown") {
    return score >= COUNTDOWN_SCORE;
  }
  return score >= CLOSE_SCORE;
}

/**
 * 只在画面顶部和底部的四个角找按钮。
 * 中间的安装、下载、游戏操作都不看。
 */
export function matchButtonTemplates(image: RgbaImage, templates: ButtonTemplate[]): ButtonMatches {
  // 大图先缩小再搜，小图保持原尺寸，避免叉被缩没
  const factor = image.width >= 700 ? MATCH_SCALE : 1;
  const small = downscaleImage(image, factor);
  const found: ButtonMatches = { close: null, countdown: null, play: null };

  for (const template of templates) {
    const smallTemplate: ButtonTemplate = {
      kind: template.kind,
      name: template.name,
      image: downscaleImage(template.image, factor),
    };
    const scales = template.kind === "close" ? [0.45, 0.7, 1, 1.25] : [0.75, 1, 1.25];
    for (const scale of scales) {
      const hit = bestScore(small, smallTemplate, scale);
      if (!hit || !acceptScore(template.kind, hit.score)) {
        continue;
      }
      const placed: TemplateHit = {
        kind: template.kind,
        name: template.name,
        score: Math.round(hit.score * 100) / 100,
        x: Math.round(hit.x * factor),
        y: Math.round(hit.y * factor),
      };
      const current = found[template.kind];
      if (!current || placed.score > current.score) {
        found[template.kind] = placed;
      }
    }
  }
  return found;
}
