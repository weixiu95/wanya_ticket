/**
 * 「寻找相同卡片」卡面识别（纯函数，不碰 adb，可离线单测）。
 *
 * ══ 输入输出 ══
 * 输入：整屏 RGBA 图（decodePngRgba 的结果）+ 卡槽矩形列表（来自 UI 树去重）。
 * 输出：每个卡槽的特征（正面/背面、色相直方图、感知哈希）与配对方案。
 *
 * ══ 为什么不能只靠颜色 ══
 * 真机实测（2026-12-28 g1.png）：同色不同形的角色并存
 * （黄兔 vs 黄狗、粉心A vs 粉心B），单靠主色会误配；
 * 反过来灰帽角色饱和度低，单靠「彩色像素占比」又会漏判。
 * 因此特征 = 色相直方图（颜色构成）+ 灰度 pHash（形状轮廓），两者都过关才算同图案。
 *
 * ══ 阈值来源（g1.png 实测校准） ══
 * 正面彩色角色 ink 占比 0.45~0.55；灰帽低饱和角色 ≈0.057；背面（白底浅水印）= 0.000。
 * 翻面判定阈值取 0.02，两侧都有 1 个数量级余量。
 */

import type { RgbaImage } from "./play-badge";

/* -------------------------------------------------------------------------- */
/*                                 类型                                        */
/* -------------------------------------------------------------------------- */

/** 卡槽矩形（像素坐标，来自 UI 树 bounds 去重） */
export interface CardSlot {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** 单个卡槽的识别特征 */
export interface CardFeature {
  /** 对应 slots 数组下标 */
  index: number;
  /** 是否亮面（正面朝上）。false = 背面或拿不准 */
  faceUp: boolean;
  /** 「有图案」像素占比（彩色 ∪ 深色），翻面判定依据 */
  inkRatio: number;
  /** 色相直方图（36 bin，仅统计饱和度>0.3 的像素，归一化） */
  hueHist: number[];
  /** 64bit 感知哈希（灰度 8×8 DCT 低频），存成 16 位十六进制字符串便于断言 */
  phash: string;
}

/* -------------------------------------------------------------------------- */
/*                              常量（实测校准）                                */
/* -------------------------------------------------------------------------- */

/** 卡槽裁剪时四边各收缩的比例，避开白边框/选中描边/相邻卡片 */
const CROP_SHRINK = 0.15;
/** 采样步长（像素）。1236×2664 屏上单卡约 325×433，步长 4 → 单卡约 2.4k 采样点 */
const SAMPLE_STEP = 4;
/** 翻面判定：ink 占比低于该值视为背面 */
const FACE_UP_MIN_INK = 0.02;
/** 色相统计的最低饱和度 */
const HUE_MIN_SAT = 0.3;
/** 判为「有彩色」的最低明度（排除近白的纸面反光） */
const COLOR_MIN_VALUE = 0.25;
/** 判为「有彩色」的最高明度（排除近黑描边——它们进 darkRatio 不进 hue） */
const COLOR_MAX_VALUE = 0.98;
/** 深色像素判定（灰帽/描边），用于把低饱和角色从「背面」里捞出来 */
const DARK_MAX_VALUE = 0.72;
/** 同图案判定：色相直方图余弦相似度下限 */
const HUE_SIM_MIN = 0.86;
/** 同图案判定：pHash 汉明距离上限（64bit 中最多 12 位不同） */
const PHASH_DIST_MAX = 12;

/* -------------------------------------------------------------------------- */
/*                              基础像素工具                                    */
/* -------------------------------------------------------------------------- */

/** RGB → HSV，h∈[0,360)，s/v∈[0,1] */
function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const rr = r / 255;
  const gg = g / 255;
  const bb = b / 255;
  const max = Math.max(rr, gg, bb);
  const min = Math.min(rr, gg, bb);
  const d = max - min;
  const v = max;
  const s = max === 0 ? 0 : d / max;
  let h = 0;
  if (d !== 0) {
    if (max === rr) {
      h = ((gg - bb) / d) % 6;
    } else if (max === gg) {
      h = (bb - rr) / d + 2;
    } else {
      h = (rr - gg) / d + 4;
    }
    h *= 60;
    if (h < 0) {
      h += 360;
    }
  }
  return [h, s, v];
}

/** 从整屏图里裁出卡槽内区，逐采样点计算特征 */
export function extractCardFeature(img: RgbaImage, slot: CardSlot, index: number): CardFeature {
  const w = img.width;
  const h = img.height;
  const ch = img.data.length / (w * h); // 4=RGBA, 3=RGB
  const x0 = Math.max(0, Math.round(slot.x1 + (slot.x2 - slot.x1) * CROP_SHRINK));
  const y0 = Math.max(0, Math.round(slot.y1 + (slot.y2 - slot.y1) * CROP_SHRINK));
  const x1 = Math.min(w - 1, Math.round(slot.x2 - (slot.x2 - slot.x1) * CROP_SHRINK));
  const y1 = Math.min(h - 1, Math.round(slot.y2 - (slot.y2 - slot.y1) * CROP_SHRINK));

  const hueHist = new Array<number>(36).fill(0);
  let total = 0;
  let colored = 0;
  let dark = 0;
  // pHash 输入：灰度小图（对裁剪区做 8×8 平均池化，等价缩放）
  const gray = new Float64Array(64);
  const grayCount = new Float64Array(64);

  for (let y = y0; y <= y1; y += SAMPLE_STEP) {
    for (let x = x0; x <= x1; x += SAMPLE_STEP) {
      const i = (y * w + x) * ch;
      const r = img.data[i] ?? 255;
      const g = img.data[i + 1] ?? 255;
      const b = img.data[i + 2] ?? 255;
      total += 1;
      const [hue, sat, val] = rgbToHsv(r, g, b);
      if (sat > HUE_MIN_SAT && val >= COLOR_MIN_VALUE && val <= COLOR_MAX_VALUE) {
        colored += 1;
        const bin = Math.min(35, Math.floor(hue / 10));
        hueHist[bin] = (hueHist[bin] ?? 0) + 1;
      } else if (val < DARK_MAX_VALUE) {
        dark += 1;
      }
      const gx = Math.min(7, Math.floor(((x - x0) / Math.max(1, x1 - x0)) * 8));
      const gy = Math.min(7, Math.floor(((y - y0) / Math.max(1, y1 - y0)) * 8));
      const cell = gy * 8 + gx;
      gray[cell] = (gray[cell] ?? 0) + 0.299 * r + 0.587 * g + 0.114 * b;
      grayCount[cell] = (grayCount[cell] ?? 0) + 1;
    }
  }

  for (let c = 0; c < 64; c += 1) {
    const count = grayCount[c] ?? 0;
    gray[c] = count > 0 ? (gray[c] ?? 0) / count : 255;
  }

  const sum = hueHist.reduce((a, v) => a + v, 0);
  if (sum > 0) {
    for (let i = 0; i < 36; i += 1) {
      hueHist[i] = (hueHist[i] ?? 0) / sum;
    }
  }

  const inkRatio = total === 0 ? 0 : (colored + dark) / total;
  return {
    index,
    faceUp: inkRatio >= FACE_UP_MIN_INK,
    inkRatio,
    hueHist,
    phash: pHash64(gray),
  };
}

/** 批量提取 */
export function extractCardFeatures(img: RgbaImage, slots: CardSlot[]): CardFeature[] {
  return slots.map((slot, i) => extractCardFeature(img, slot, i));
}

/* -------------------------------------------------------------------------- */
/*                              pHash（DCT）                                   */
/* -------------------------------------------------------------------------- */

/**
 * 8×8 灰度 → 64bit 感知哈希。
 *
 * 取 DCT 低频 8×8 全块、去掉直流项后与中位数比较，是经典 pHash 的简化版；
 * 对整体明暗平移不敏感，对形状轮廓敏感——正好用来区分同色的不同角色。
 */
function pHash64(gray8x8: Float64Array): string {
  const n = 8;
  // 一维 DCT-II 基
  const cosTable = new Float64Array(n * n);
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < n; j += 1) {
      cosTable[i * n + j] = Math.cos(((2 * i + 1) * j * Math.PI) / (2 * n));
    }
  }
  const coef = new Float64Array(n * n);
  for (let u = 0; u < n; u += 1) {
    for (let v = 0; v < n; v += 1) {
      let acc = 0;
      for (let i = 0; i < n; i += 1) {
        for (let j = 0; j < n; j += 1) {
          acc +=
            (gray8x8[i * n + j] ?? 0) * (cosTable[i * n + u] ?? 0) * (cosTable[j * n + v] ?? 0);
        }
      }
      coef[u * n + v] = acc;
    }
  }
  // 去直流（u=v=0），取中位数作阈值
  const ac = [...coef].slice(1);
  const sorted = [...ac].sort((a, b) => (a ?? 0) - (b ?? 0));
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  let hi = 0n;
  for (let c = 0; c < 64; c += 1) {
    if ((coef[c] ?? 0) > median) {
      hi |= 1n << BigInt(c);
    }
  }
  return hi.toString(16).padStart(16, "0");
}

/** 两个 16 位十六进制哈希的汉明距离 */
export function hammingHex(a: string, b: string): number {
  let x = BigInt("0x" + a) ^ BigInt("0x" + b);
  let dist = 0;
  while (x > 0n) {
    dist += Number(x & 1n);
    x >>= 1n;
  }
  return dist;
}

/** 色相直方图余弦相似度 */
export function hueCosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  if (na === 0 || nb === 0) {
    return 0;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/* -------------------------------------------------------------------------- */
/*                                  配对                                       */
/* -------------------------------------------------------------------------- */

/** 两张亮面卡是否判为同图案 */
export function samePattern(a: CardFeature, b: CardFeature): boolean {
  return hueCosine(a.hueHist, b.hueHist) >= HUE_SIM_MIN && hammingHex(a.phash, b.phash) <= PHASH_DIST_MAX;
}

/** 两卡综合匹配分（越大越像），仅用于贪心排序 */
function matchScore(a: CardFeature, b: CardFeature): number {
  const hue = hueCosine(a.hueHist, b.hueHist);
  const ph = 1 - hammingHex(a.phash, b.phash) / 64;
  return hue * 0.6 + ph * 0.4;
}

/**
 * 对亮面卡做贪心配对。
 *
 * 策略：所有「通过 samePattern 校验」的候选对按综合分降序，依次取用，
 * 每张卡只允许入一对。游戏保证图案成对出现，正常识别时结果唯一；
 * 若识别有噪声导致落单，落单卡不进计划（调用方按剩余卡重扫兜底）。
 *
 * @returns 配对列表，每项为两个卡槽下标
 */
export function pairCards(features: CardFeature[]): Array<[number, number]> {
  const faceUp = features.filter((f) => f.faceUp);
  interface Cand {
    a: number;
    b: number;
    score: number;
  }
  const cands: Cand[] = [];
  for (let i = 0; i < faceUp.length; i += 1) {
    for (let j = i + 1; j < faceUp.length; j += 1) {
      const fa = faceUp[i];
      const fb = faceUp[j];
      if (!fa || !fb) {
        continue;
      }
      if (samePattern(fa, fb)) {
        cands.push({ a: fa.index, b: fb.index, score: matchScore(fa, fb) });
      }
    }
  }
  cands.sort((x, y) => y.score - x.score);
  const used = new Set<number>();
  const pairs: Array<[number, number]> = [];
  for (const c of cands) {
    if (used.has(c.a) || used.has(c.b)) {
      continue;
    }
    used.add(c.a);
    used.add(c.b);
    pairs.push([c.a, c.b]);
  }
  return pairs;
}

/* -------------------------------------------------------------------------- */
/*                        UI 树卡槽提取（bounds 去重）                          */
/* -------------------------------------------------------------------------- */

/**
 * 从 UI 节点里提取卡槽网格。
 *
 * 真机实测：每张卡是 2~3 个**同 bounds** 的 android.view.View 叠层，
 * 按 bounds 去重即得卡槽。
 *
 * ══ 为什么改成「众数尺寸聚类」（2026-12-29 泡用户日志排查）══
 * 旧版用固定比例带（边长 ∈ 屏宽 0.15~0.5、底边 ≤ 屏高 95%）过滤，
 * 且调用方硬编码 1236×2664。泡用户手机屏幕不同（实测约 1264×2809，
 * 卡片节点约 460×616）：616 贴着按 1236 算出的上限 618，UI 树 bounds
 * 比可见卡面略大一圈就整组被滤光 → count:0 → 每关零操作直接超时。
 * 新算法不猜单卡尺寸：同屏所有卡**尺寸相同**（6 或 12 张），HUD/背景
 * 都是孤例。把候选节点按尺寸分组，取成员最多的组即卡阵，天然跨机型。
 */
export function extractCardSlots(
  nodes: Array<{ className: string; x: number; y: number; width: number; height: number }>,
  screenWidth: number,
  screenHeight: number,
): CardSlot[] {
  // 粗过滤只排除明显不可能的：太小（图标）、太大（整屏背景）、太扁/太瘦
  const minSide = screenWidth * 0.12;
  const maxW = screenWidth * 0.6;
  const maxH = screenHeight * 0.5;
  const topBand = screenHeight * 0.15;
  const bottomBand = screenHeight * 0.98;

  // 相似度贪心聚类：同网格的卡尺寸一致（叠层 bounds 完全相同），
  // 宽高与组代表相差 ≤5% 归同组；按 10px 取整归桶在 ±1px 抖动时
  // 可能把同一卡阵劈成两桶，聚类没有这个边界效应。
  interface Cluster {
    repW: number;
    repH: number;
    slots: CardSlot[];
    seen: Set<string>;
  }
  const clusters: Cluster[] = [];
  for (const n of nodes) {
    // 真机实测卡槽类名固定为 android.view.View；
    // 不能用 /View$/i —— TextView 也以 View 结尾会误入
    if (n.className !== "android.view.View") {
      continue;
    }
    if (n.width < minSide || n.height < minSide) {
      continue;
    }
    if (n.width > maxW || n.height > maxH) {
      continue;
    }
    // 卡片近似正方形（实测宽高比 0.74~0.75，留宽余量）
    const ratio = n.width / n.height;
    if (ratio < 0.5 || ratio > 1.8) {
      continue;
    }
    // 排除状态栏与贴底导航区
    if (n.y < topBand || n.y + n.height > bottomBand) {
      continue;
    }
    let hit: Cluster | undefined;
    for (const c of clusters) {
      if (Math.abs(n.width - c.repW) <= c.repW * 0.05 && Math.abs(n.height - c.repH) <= c.repH * 0.05) {
        hit = c;
        break;
      }
    }
    if (!hit) {
      hit = { repW: n.width, repH: n.height, slots: [], seen: new Set() };
      clusters.push(hit);
    }
    const key = `${n.x},${n.y},${n.width},${n.height}`;
    if (hit.seen.has(key)) {
      continue;
    }
    hit.seen.add(key);
    hit.slots.push({ x1: n.x, y1: n.y, x2: n.x + n.width, y2: n.y + n.height });
  }

  // 取成员最多的组 = 卡阵；并列时取面积大的（卡阵叠层去重后仍远多于杂项）
  let best: CardSlot[] = [];
  let bestArea = 0;
  for (const c of clusters) {
    const area = c.repW * c.repH;
    if (c.slots.length > best.length || (c.slots.length === best.length && area > bestArea)) {
      best = c.slots;
      bestArea = area;
    }
  }
  best.sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1);
  return best;
}

/**
 * 诊断辅助：卡槽提取失败时，把 UI 树里最像卡片的候选节点摘要列出来
 * （泡用户案例 count:0 时日志只有数字，定位不到是过滤带设错了）。
 */
export function describeCardCandidates(
  nodes: Array<{ className: string; x: number; y: number; width: number; height: number }>,
  limit = 8,
): string {
  const views = nodes
    .filter((n) => n.className === "android.view.View" && n.width > 60 && n.height > 60)
    .sort((a, b) => b.width * b.height - a.width * a.height)
    .slice(0, limit)
    .map((n) => `${n.width}x${n.height}@(${n.x},${n.y})`);
  return views.join(" | ");
}
