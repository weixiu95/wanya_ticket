import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodePngRgba } from "./play-badge";
import { downscaleImage, type RgbaImage } from "./image-util";
import {
  glyphShapeGate,
  mergePairedBlobs,
  scoreArrowGlyph,
  verifyGlyphAt,
  type Blob as GlyphBlob,
  type GlyphKind,
} from "./ad-glyphs";

/**
 * 模板是关闭叉、跳转箭头、倒计时，还是 Google Play。
 *
 * arrow 单独成一类是规则文档的硬要求：右上角的 » 是「进入下一段广告」，
 * 点它之后还要再点一次才会出现叉。把它当成关闭按钮会提前判定广告结束。
 * img/btn 里的 skip1.png 实际画的就是 »，按文件名归类会归错。
 */
export type ButtonKind = "close" | "arrow" | "countdown" | "play";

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
  arrow: TemplateHit | null;
  countdown: TemplateHit | null;
  play: TemplateHit | null;
}

const MATCH_SCALE = 3;
const CLOSE_SCORE = 0.64;
const COUNTDOWN_SCORE = 0.55;
const PLAY_SCORE = 0.7;

/**
 * 形状复核的最低分。
 *
 * 灰度相关 ≥0.64 只代表明暗走势像，形状门禁再要求 ≥0.35 才允许点击。
 * 真机实测：Encar 红色 logo 相关 0.80 但形状 0 分，被这道门禁挡下；
 * 真正的叉相关 0.72、形状 0.6 以上，正常通过。
 */
const SHAPE_GATE_SCORE = 0.35;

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
  if (lower.includes("arrow")) {
    return "arrow";
  }
  if (lower.includes("skip") || lower.includes("close")) {
    return "close";
  }
  return null;
}

/**
 * 模板自己画的是叉还是箭头。
 *
 * 文件名不可靠：img/btn/skip1.png 画的其实是 »（跳转箭头），
 * 按名字归类会把它当成关闭按钮。这里直接看模板像素的形状。
 * 连通块先过 mergePairedBlobs 配对合并：» 在模板里就是两个分离
 * 折角，逐角评分双方都是 0，默认落到 close —— 箭头模板被归错类，
 * 模板层即使高分命中也会在 verifyGlyphAt 被形状复核拒掉（塔1 实况）。
 */
function templateGlyphKind(template: ButtonTemplate): GlyphKind {
  const binary = binarizeTemplate(template.image);
  if (!binary) {
    return "close";
  }
  const blobs = mergePairedBlobs(findTemplateBlobs(binary));
  let closeScore = 0;
  let arrowScore = 0;
  for (const blob of blobs) {
    const grid = templateGrid(binary, blob);
    closeScore = Math.max(closeScore, glyphShapeGate(grid, false) ?? 0);
    arrowScore = Math.max(arrowScore, scoreArrowGlyph(grid));
  }
  return arrowScore > closeScore && arrowScore >= 0.5 ? "arrow" : "close";
}

/** 模板小图用全局两端中点二值化即可：它是纯色底上的单一图标 */
function binarizeTemplate(image: RgbaImage): { ink: Uint8Array; width: number; height: number } | null {
  const { width, height } = image;
  let min = 255;
  let max = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const gray =
        (image.data[index] ?? 0) * 0.3 +
        (image.data[index + 1] ?? 0) * 0.59 +
        (image.data[index + 2] ?? 0) * 0.11;
      if (gray < min) min = gray;
      if (gray > max) max = gray;
    }
  }
  if (max - min < 50) {
    return null;
  }
  const threshold = (min + max) / 2;
  const ink = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const gray =
        (image.data[index] ?? 0) * 0.3 +
        (image.data[index + 1] ?? 0) * 0.59 +
        (image.data[index + 2] ?? 0) * 0.11;
      if (gray >= threshold) {
        ink[y * width + x] = 1;
      }
    }
  }
  return { ink, width, height };
}

/**
 * 模板里的连通块（不限尺寸，模板本身就一个小图标）。
 *
 * ══ 2026-12-29 塔1 复现修复：先 1px 膨胀 + 8 邻域再切块 ══
 * skip1.png 的 » 在模板里就是两个分离折角（实测 23×38 与 22×37，
 * 中间隔空列）。旧实现逐角切块，单角网格既不像叉也不像箭头
 * （» 单角上下镜像巧合过 close 闸、箭头的「上下都要有墨」等判据又不够），
 * templateGlyphKind 两个分数都是 0，默认归 close —— 现成的箭头模板
 * 被白白归错类，模板层相关 0.76 过闸后又被形状复核拒掉。
 * 合并成 46×38 整块后才是真正的 » 形状。与 ad-glyphs.findBlobs 同一套路。
 */
function findTemplateBlobs(binary: { ink: Uint8Array; width: number; height: number }): TemplateBlob[] {
  const { width, height } = binary;
  // 1px 膨胀只用于连通分析，templateGrid 仍用原始 ink 构网格
  const ink = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!binary.ink[y * width + x]) {
        continue;
      }
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny += 1) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx += 1) {
          ink[ny * width + nx] = 1;
        }
      }
    }
  }
  const seen = new Uint8Array(width * height);
  const blobs: TemplateBlob[] = [];
  const stack: number[] = [];
  for (let start = 0; start < ink.length; start += 1) {
    if (!ink[start] || seen[start]) {
      continue;
    }
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    const blob: TemplateBlob = { minX: width, minY: height, maxX: 0, maxY: 0 };
    while (stack.length > 0) {
      const index = stack.pop()!;
      const x = index % width;
      const y = Math.floor(index / width);
      if (x < blob.minX) blob.minX = x;
      if (x > blob.maxX) blob.maxX = x;
      if (y < blob.minY) blob.minY = y;
      if (y > blob.maxY) blob.maxY = y;
      for (const next of [
        x > 0 ? index - 1 : -1,
        x < width - 1 ? index + 1 : -1,
        y > 0 ? index - width : -1,
        y < height - 1 ? index + width : -1,
        x > 0 && y > 0 ? index - width - 1 : -1,
        x < width - 1 && y > 0 ? index - width + 1 : -1,
        x > 0 && y < height - 1 ? index + width - 1 : -1,
        x < width - 1 && y < height - 1 ? index + width + 1 : -1,
      ]) {
        if (next >= 0 && ink[next] && !seen[next]) {
          seen[next] = 1;
          stack.push(next);
        }
      }
    }
    if (blob.maxX - blob.minX >= 6 && blob.maxY - blob.minY >= 6) {
      blobs.push(blob);
    }
  }
  return blobs;
}

interface TemplateBlob {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function templateGrid(
  binary: { ink: Uint8Array; width: number },
  blob: TemplateBlob,
  size = 16,
): number[][] {
  const w = blob.maxX - blob.minX + 1;
  const h = blob.maxY - blob.minY + 1;
  const grid: number[][] = [];
  for (let gy = 0; gy < size; gy += 1) {
    const row: number[] = [];
    for (let gx = 0; gx < size; gx += 1) {
      let hit = 0;
      let total = 0;
      const y0 = blob.minY + Math.floor((gy * h) / size);
      const y1 = blob.minY + Math.max(1, Math.floor(((gy + 1) * h) / size));
      const x0 = blob.minX + Math.floor((gx * w) / size);
      const x1 = blob.minX + Math.max(1, Math.floor(((gx + 1) * w) / size));
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          total += 1;
          if (binary.ink[y * binary.width + x]) {
            hit += 1;
          }
        }
      }
      row.push(total > 0 && hit / total >= 0.3 ? 1 : 0);
    }
    grid.push(row);
  }
  return grid;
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
 * 整幅画面的灰度图（与 grayAt 逐像素同式，保证浮点结果一致）。
 * 每帧只算一次，供全部模板 × 全部尺度复用——真机 1236 宽帧上
 * 这是把单次 matchButtonTemplates 从 ~4s 压下来的最大单项。
 */
function grayMap(image: RgbaImage): Float64Array {
  const out = new Float64Array(image.width * image.height);
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      out[y * image.width + x] = grayAt(image, x, y);
    }
  }
  return out;
}

/**
 * 一个模板在某个显示尺度下的取样集（相对滑窗左上角的偏移 + 灰度）。
 *
 * 模板集与尺度都是固定枚举，取样集只跟「模板名 × 尺度 × 小图宽」
 * 有关，跨帧缓存后每帧直接复用（真机每轮都要跑同一个模板集）。
 * diffT/denT 只依赖模板自身：提前算好，热循环里每个滑位原代码要
 * 白算一遍 ΣdiffT²，这 n 次乘加直接省掉。
 */
interface SampleSet {
  offs: Int32Array;
  diffT: Float64Array;
  denT: number;
  meanT: number;
  n: number;
  halfW: number;
  halfH: number;
}

const sampleSetCache = new Map<string, SampleSet | null>();
/** 极端情况下（用户换机、多屏并行）键会缓慢增长，封顶清空重建 */
const SAMPLE_SET_CACHE_MAX = 128;

function buildSampleSet(
  template: ButtonTemplate,
  scale: number,
  smallWidth: number,
): SampleSet | null {
  const tplWidth = Math.max(6, Math.round(template.image.width * scale));
  const tplHeight = Math.max(6, Math.round(template.image.height * scale));
  if (tplWidth >= smallWidth) {
    return null;
  }
  const offsList: number[] = [];
  const graysList: number[] = [];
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
      offsList.push(ty * smallWidth + tx);
      graysList.push(r * 0.3 + g * 0.59 + b * 0.11);
    }
  }
  if (offsList.length < 12) {
    return null;
  }
  const n = offsList.length;
  const offs = Int32Array.from(offsList);
  const grays = Float64Array.from(graysList);
  let meanT = 0;
  for (const gray of grays) {
    meanT += gray;
  }
  meanT /= n;
  const diffT = new Float64Array(n);
  let denT = 0;
  for (let k = 0; k < n; k += 1) {
    const d = grays[k]! - meanT;
    diffT[k] = d;
    denT += d * d;
  }
  return { offs, diffT, denT, meanT, n, halfW: tplWidth / 2, halfH: tplHeight / 2 };
}

function sampleSetFor(template: ButtonTemplate, scale: number, smallWidth: number): SampleSet | null {
  const key = `${template.kind}|${template.name}|${template.image.width}x${template.image.height}|${scale}|${smallWidth}`;
  if (sampleSetCache.has(key)) {
    return sampleSetCache.get(key)!;
  }
  const set = buildSampleSet(template, scale, smallWidth);
  if (sampleSetCache.size >= SAMPLE_SET_CACHE_MAX) {
    sampleSetCache.clear();
  }
  sampleSetCache.set(key, set);
  return set;
}

/**
 * 在缩小后的画面上滑动一块模板，返回最像的位置。
 * 分数是相关系数，1 表示一模一样。
 *
 * 性能（2026-12-30）：原实现每个滑位对每个样本做两次 RGBA→灰度换算
 * + 一次 ΣdiffT²，大 fixture 上单帧 4~6 秒，测试套件被拖爆、真机
 * 每轮白烧一秒多 CPU。现在：
 *   1. 小图灰度表每帧算一次（与 grayAt 同式，浮点位级一致）；
 *   2. 样本偏移/差值/denT 按「模板×尺度×小图尺寸」缓存，跨帧复用；
 *   3. 热循环里样本序与原版完全相同，浮点累加顺序不变 → 结果逐位一致。
 */
function bestScore(
  image: RgbaImage,
  gray: Float64Array,
  template: ButtonTemplate,
  scale: number,
): { score: number; x: number; y: number } | null {
  const tplWidth = Math.max(6, Math.round(template.image.width * scale));
  const tplHeight = Math.max(6, Math.round(template.image.height * scale));
  if (tplWidth >= image.width || tplHeight >= image.height) {
    return null;
  }

  const set = sampleSetFor(template, scale, image.width);
  if (!set) {
    return null;
  }
  const { offs, diffT, denT, meanT, n, halfW, halfH } = set;

  let best: { score: number; x: number; y: number } | null = null;
  /**
   * 顶部窗口 16% → 30%（2026-12-21 真机）。
   *
   * 原来「再往下是广告画面」的顾虑由两道闸兜底，不靠窗口高度硬挡：
   * 1. 命中后 closeHitNearEdge 仍要求 x 贴左右边、y 在上 28% 或下 22%；
   * 2. close/arrow 命中还要过 verifyGlyphAt 形状复核。
   * 不扩窗口的话，TikTok 内嵌视频卡片样式的叉（实测 y ≈ 25%）
   * 模板层和形状层都看不见，只能白烧预算。
   */
  const windows = [
    { x: 0, y: Math.floor(image.height * 0.02), w: Math.floor(image.width * 0.38), h: Math.floor(image.height * 0.3) },
    { x: Math.floor(image.width * 0.62), y: Math.floor(image.height * 0.02), w: Math.floor(image.width * 0.38), h: Math.floor(image.height * 0.3) },
    { x: 0, y: Math.floor(image.height * 0.74), w: Math.floor(image.width * 0.38), h: Math.floor(image.height * 0.18) },
    { x: Math.floor(image.width * 0.62), y: Math.floor(image.height * 0.74), w: Math.floor(image.width * 0.38), h: Math.floor(image.height * 0.18) },
  ];

  const W = image.width;
  for (const window of windows) {
    const maxX = Math.min(image.width - tplWidth, window.x + window.w - tplWidth);
    const maxY = Math.min(image.height - tplHeight, window.y + window.h - tplHeight);
    // 小图标步子要密，否则细叉会刚好落在两次取样中间
    const stride = Math.max(1, Math.min(3, Math.round(Math.min(tplWidth, tplHeight) / 10)));
    for (let y = window.y; y <= maxY; y += stride) {
      for (let x = window.x; x <= maxX; x += stride) {
        const base = y * W + x;
        let meanI = 0;
        for (let k = 0; k < n; k += 1) {
          meanI += gray[base + offs[k]!]!;
        }
        meanI /= n;

        let num = 0;
        let denI = 0;
        for (let k = 0; k < n; k += 1) {
          const diffI = gray[base + offs[k]!]! - meanI;
          num += diffT[k]! * diffI;
          denI += diffI * diffI;
        }
        const den = Math.sqrt(denT * denI);
        const score = den === 0 ? 0 : num / den;
        const centerX = x + halfW;
        const centerY = y + halfH;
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
  const gray = grayMap(small);
  const found: ButtonMatches = { close: null, arrow: null, countdown: null, play: null };

  for (const template of templates) {
    /**
     * 关闭类模板按「实际画的形状」归类，而不是按文件名。
     * skip1.png 画的是 »，必须归到 arrow，否则会被当成关闭按钮点掉，
     * 把还没播完的多段广告误判成已结束。
     */
    const kind: ButtonKind =
      template.kind === "close" ? templateGlyphKind(template) : template.kind;

    const smallTemplate: ButtonTemplate = {
      kind,
      name: template.name,
      image: downscaleImage(template.image, factor),
    };
    const scales = kind === "close" || kind === "arrow" ? [0.45, 0.7, 1, 1.25] : [0.75, 1, 1.25];
    for (const scale of scales) {
      const hit = bestScore(small, gray, smallTemplate, scale);
      if (!hit || !acceptScore(kind, hit.score)) {
        continue;
      }
      const placed: TemplateHit = {
        kind,
        name: template.name,
        score: Math.round(hit.score * 100) / 100,
        x: Math.round(hit.x * factor),
        y: Math.round(hit.y * factor),
      };

      /**
       * 形状复核：灰度相关高不等于形状对。
       * 真机上 Encar 的红色方块 logo 相关 0.80，形状 0 分，必须挡掉。
       */
      if (kind === "close" || kind === "arrow") {
        const tplSize = Math.max(
          smallTemplate.image.width,
          smallTemplate.image.height,
        ) * scale * factor;
        const shape = verifyGlyphAt(image, placed, tplSize, kind);
        if (shape < SHAPE_GATE_SCORE) {
          continue;
        }
        placed.score = Math.round(((placed.score + shape) / 2) * 100) / 100;
      }

      const current = found[kind];
      if (!current || placed.score > current.score) {
        found[kind] = placed;
      }
    }
  }
  return found;
}
