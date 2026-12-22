/**
 * 广告关闭控件的像素识别。
 *
 * ══ 为什么需要这一层 ══
 *
 * 真机实测（2026-12-18，HONOR MLY-AN00 / 1236×2664）发现两类广告的关闭叉
 * **完全不在控件树里**：AppLovin 的 Appier 广告整页只有一个全屏可点容器，
 * 叉是画在视频画面上的。此时：
 *
 *   - 第 1 层控件树：找不到任何 close 节点；
 *   - 第 2 层灰度相关模板：把 Encar 的红色方块 logo 认成叉（score 0.80，
 *     坐标 444,2001 落在画面正中），点下去就跳浏览器。
 *
 * 灰度相关系数只比「明暗走势」，不比形状，所以任何带白字的方块都能拿高分。
 * 关闭叉和跳转箭头是**形状极其固定**的图标，改用形状特征判定才可靠：
 *
 *   ✕  两条对角笔画交叉，四象限都有墨，正中心有墨；
 *   »  两个向右的折角，墨集中在右侧，左侧大面积留白。
 *
 * 二值化用**局部对比度**而不是全局阈值：叉可能画在纯黑视频上（亮笔画），
 * 也可能画在白色卡片上（暗笔画），全局阈值必然漏掉其中一种。
 *
 * 本模块只做纯像素判断，不点击、不依赖 adb，方便用真机截图离线核对。
 */

import type { RgbaImage } from "./image-util";

/** 识别出的图标形状 */
export type GlyphKind = "close" | "arrow";

/** 一处命中。坐标是原图像素，size 是图标外接框边长 */
export interface GlyphHit {
  kind: GlyphKind;
  x: number;
  y: number;
  size: number;
  score: number;
}

/** 一个候选连通块 */
interface Blob {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  pixels: number;
}

/**
 * 只在屏幕四角找图标。
 *
 * 关闭叉与跳转箭头都贴着画面边缘。画面正中的白色图形是广告内容
 * （按钮文字、游戏道具、logo），一律不看——这是上次误点浏览器的直接原因。
 *
 * ══ 顶部窗口高度 20% → 30%（2026-12-21 真机）══
 * TikTok 网页广告是「内嵌视频卡片」样式：视频居中、上下留黑边，
 * 关闭叉画在**卡片**右上角（实测 y ≈ 24%），不在屏幕顶边。
 * 20% 的窗口够不着它，形状层整轮空手而归，75 秒预算白烧。
 * 30% 仍能把画面正中（30%–70%）留给「不看」的保护区。
 */
export function cornerWindows(
  width: number,
  height: number,
): Array<{ x: number; y: number; width: number; height: number }> {
  const w = Math.round(width * 0.34);
  const topH = Math.round(height * 0.3);
  const bottomH = Math.round(height * 0.18);
  return [
    { x: 0, y: 0, width: w, height: topH },
    { x: width - w, y: 0, width: w, height: topH },
    { x: 0, y: height - bottomH, width: w, height: bottomH },
    { x: width - w, y: height - bottomH, width: w, height: bottomH },
  ];
}

function grayAt(image: RgbaImage, x: number, y: number): number {
  const index = (y * image.width + x) * 4;
  const r = image.data[index] ?? 0;
  const g = image.data[index + 1] ?? 0;
  const b = image.data[index + 2] ?? 0;
  return r * 0.3 + g * 0.59 + b * 0.11;
}

/** 饱和度：用来区分「白色笔画」和「彩色广告画面」 */
function saturationAt(image: RgbaImage, x: number, y: number): number {
  const index = (y * image.width + x) * 4;
  const r = image.data[index] ?? 0;
  const g = image.data[index + 1] ?? 0;
  const b = image.data[index + 2] ?? 0;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max === 0 ? 0 : (max - min) / max;
}

/**
 * 局部对比度二值化。
 *
 * 先用积分图算出每个像素邻域的灰度均值，再把「与邻域差得足够多」的像素标为笔画。
 * 这样亮笔画（黑底白叉）和暗笔画（白底黑叉）都能取到，
 * 而大面积纯色背景与邻域没有差别，自然被排除。
 *
 * 彩色像素一律不算笔画：广告里的黄色金币、红色 logo 因此被排除。
 *
 * ══ 必须同时过「背景中位数」这道闸（2026-12-18 实测修复）══
 *
 * 只用 |gray - localMean| 会产生**光晕**：笔画把邻域均值拉偏，
 * 于是笔画旁边的纯背景像素也「偏离邻域均值」，被一起标成墨。
 * 粗笔画尤其严重 —— 黑底白色粗叉的中心会被光晕糊成实心块，
 * 形状判定里 diagonal == axial，门禁直接拒掉，
 * 结果**明明有叉却判成未知广告去重启 App**。
 *
 * 真机细叉（笔画 4px）侥幸没触发，合成粗叉（笔画 9px）稳定复现。
 * 加一道「与整窗背景中位数也要差得够多」的闸即可消除：
 * 背景像素与中位数几乎相同，光晕被挡掉；笔画与中位数差极大，保留。
 * 中位数而非固定阈值，因此黑底白叉与白底黑叉都成立。
 */
function binarize(image: RgbaImage, box: number): { ink: Uint8Array; width: number; height: number } | null {
  const { width, height } = image;
  if (width < 8 || height < 8) {
    return null;
  }

  // 积分图（多一行一列做前缀和，边界判断更简单）
  const integral = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    for (let x = 0; x < width; x += 1) {
      rowSum += grayAt(image, x, y);
      integral[(y + 1) * (width + 1) + (x + 1)] =
        integral[y * (width + 1) + (x + 1)]! + rowSum;
    }
  }

  /**
   * 整窗灰度中位数 = 背景估计。
   * 图标只占窗口一小部分，中位数必然落在背景上，不受笔画影响。
   */
  const histogram = new Uint32Array(256);
  for (let i = 0; i < width * height; i += 1) {
    const index = i * 4;
    const gray = Math.round(
      (image.data[index] ?? 0) * 0.3 +
        (image.data[index + 1] ?? 0) * 0.59 +
        (image.data[index + 2] ?? 0) * 0.11,
    );
    const level = Math.min(255, Math.max(0, gray));
    histogram[level] = (histogram[level] ?? 0) + 1;
  }
  let accumulated = 0;
  let background = 0;
  const halfPixels = (width * height) / 2;
  for (let level = 0; level < 256; level += 1) {
    accumulated += histogram[level]!;
    if (accumulated >= halfPixels) {
      background = level;
      break;
    }
  }

  const half = Math.max(4, Math.round(box / 2));
  const ink = new Uint8Array(width * height);
  let count = 0;
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - half);
    const y1 = Math.min(height, y + half);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - half);
      const x1 = Math.min(width, x + half);
      const area = (x1 - x0) * (y1 - y0);
      if (area <= 0) {
        continue;
      }
      const sum =
        integral[y1 * (width + 1) + x1]! -
        integral[y0 * (width + 1) + x1]! -
        integral[y1 * (width + 1) + x0]! +
        integral[y0 * (width + 1) + x0]!;
      const localMean = sum / area;
      const gray = grayAt(image, x, y);
      const localDelta = Math.abs(gray - localMean);
      if (
        localDelta >= 42 &&
        Math.abs(gray - background) >= 60 &&
        saturationAt(image, x, y) < 0.3
      ) {
        ink[y * width + x] = 1;
        count += 1;
      }
    }
  }

  const ratio = count / (width * height);
  // 笔画太少说明这块没有图标；太多说明是密集文字或纹理，不是单个图标
  if (ratio < 0.002 || ratio > 0.4) {
    return null;
  }
  return { ink, width, height };
}

/** 四邻域连通块。只保留尺寸像小图标的块 */
function findBlobs(
  ink: Uint8Array,
  width: number,
  height: number,
  minSize: number,
  maxSize: number,
): Blob[] {
  const seen = new Uint8Array(width * height);
  const blobs: Blob[] = [];
  const stack: number[] = [];

  for (let start = 0; start < ink.length; start += 1) {
    if (!ink[start] || seen[start]) {
      continue;
    }
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    const blob: Blob = { minX: width, minY: height, maxX: 0, maxY: 0, pixels: 0 };
    while (stack.length > 0) {
      const index = stack.pop()!;
      const x = index % width;
      const y = Math.floor(index / width);
      blob.pixels += 1;
      if (x < blob.minX) blob.minX = x;
      if (x > blob.maxX) blob.maxX = x;
      if (y < blob.minY) blob.minY = y;
      if (y > blob.maxY) blob.maxY = y;
      const neighbors = [
        x > 0 ? index - 1 : -1,
        x < width - 1 ? index + 1 : -1,
        y > 0 ? index - width : -1,
        y < height - 1 ? index + width : -1,
      ];
      for (const next of neighbors) {
        if (next >= 0 && ink[next] && !seen[next]) {
          seen[next] = 1;
          stack.push(next);
        }
      }
    }
    const w = blob.maxX - blob.minX + 1;
    const h = blob.maxY - blob.minY + 1;
    if (w >= minSize && h >= minSize && w <= maxSize && h <= maxSize) {
      blobs.push(blob);
    }
  }
  return blobs;
}

/** 把连通块归一化成 16×16 的占用网格，便于形状判定 */
function toGrid(ink: Uint8Array, width: number, blob: Blob, size = 16): number[][] {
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
          if (ink[y * width + x]) {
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

/**
 * 在「整块判不出」的连通块内部滑窗找叉。
 *
 * ══ 真机实测的漏检（2026-12-21）══
 * TikTok 网页广告的关闭叉紧挨着白色 "Tok" 文字，二值化后连成一个
 * 45×53 的大块。整块归一化出来的网格里，字母笔画把对角线、镜像、
 * 四角墨量全部搅乱，形状门禁 0 分——明明有叉却看不见，
 * 75 秒预算白烧到重启。
 *
 * 但只取大块右上角 30×30 的窗口，网格立刻是标准的叉（0.89 分）。
 * 所以整块判失败后，再在大块的外接矩形里滑一个方形窗口，
 * 逐窗过一遍叉的门禁。窗口尺寸限制在图标尺寸范围内，
 * 步长 4px；命中阈值比整块更高（0.6），压住文字误报。
 */
function scanBlobForClose(
  ink: Uint8Array,
  width: number,
  blob: Blob,
  minSize: number,
): { x: number; y: number; size: number; score: number } | null {
  const w = blob.maxX - blob.minX + 1;
  const h = blob.maxY - blob.minY + 1;
  const maxSide = Math.min(w, h);
  if (maxSide < minSize) {
    return null;
  }
  let best: { x: number; y: number; size: number; score: number } | null = null;
  for (let side = maxSide; side >= minSize; side -= 8) {
    for (let oy = blob.minY; oy + side - 1 <= blob.maxY; oy += 6) {
      for (let ox = blob.minX; ox + side - 1 <= blob.maxX; ox += 6) {
        const sub: Blob = { minX: ox, minY: oy, maxX: ox + side - 1, maxY: oy + side - 1, pixels: 0 };
        const score = scoreCloseGlyph(toGrid(ink, width, sub));
        if (score >= 0.75 && (!best || score > best.score)) {
          best = { x: ox + Math.floor(side / 2), y: oy + Math.floor(side / 2), size: side, score };
        }
      }
    }
  }
  return best;
}

function gridSum(grid: number[][], x0: number, x1: number, y0: number, y1: number): number {
  let sum = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      sum += grid[y]?.[x] ?? 0;
    }
  }
  return sum;
}

/**
 * 墨的分布统计：有多少墨贴着两条对角线、有多少贴着两条中轴线。
 *
 * ══ 为什么不能只数对角线上的格子 ══
 *
 * 旧实现数 `grid[i][i]` 与 `grid[i][size-1-i]` 的墨量，和中轴线比大小。
 * 但 **十字 + 与叉 ✕ 在这套统计下完全一样**：
 * 两者都四象限均衡、中心有墨，而且十字的横竖笔画同样会穿过对角线格子
 * （在中心附近，横竖笔画必然覆盖到对角线）。
 * 实测十字拿到 0.53 分，越过 0.35 门禁被当成叉 —— 点下去就是点广告内容。
 *
 * 真正能区分的是**墨到对角线的距离**：
 *   ✕ 的每一格墨都紧贴某条对角线（笔画本身就是对角线）；
 *   + 的绝大多数墨离对角线很远（只有中心一小块例外）。
 * 因此改用「近对角线墨占比」，并按笔画粗细给出容差。
 */
interface InkLayout {
  /** 总墨量 */
  total: number;
  /** 贴着两条对角线的墨量（容差随图标尺寸缩放） */
  nearDiagonal: number;
  /** 贴着两条中轴线的墨量 */
  nearAxial: number;
  /** 中心 4×4 区域的墨量 */
  center: number;
  /** 四象限均衡度 0~1 */
  balance: number;
}

function inkLayout(grid: number[][]): InkLayout {
  const size = grid.length;
  const half = Math.floor(size / 2);
  // 容差：16 格网格上笔画约占 2 格，取 1.6 格既能容下粗笔画，
  // 又不足以让十字的横竖笔画「贴」到对角线上。
  const tolerance = Math.max(1, size * 0.1);

  let total = 0;
  let nearDiagonal = 0;
  let nearAxial = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!grid[y]?.[x]) {
        continue;
      }
      total += 1;
      // 到两条对角线的距离（归一化前的格数）
      const toMain = Math.abs(x - y) / Math.SQRT2;
      const toAnti = Math.abs(x + y - (size - 1)) / Math.SQRT2;
      if (Math.min(toMain, toAnti) <= tolerance) {
        nearDiagonal += 1;
      }
      if (Math.abs(x - half) <= tolerance || Math.abs(y - half) <= tolerance) {
        nearAxial += 1;
      }
    }
  }

  const quadrants = [
    gridSum(grid, 0, half, 0, half),
    gridSum(grid, half, size, 0, half),
    gridSum(grid, 0, half, half, size),
    gridSum(grid, half, size, half, size),
  ];
  return {
    total,
    nearDiagonal,
    nearAxial,
    center: gridSum(grid, half - 2, half + 2, half - 2, half + 2),
    balance: Math.min(...quadrants) / Math.max(1, Math.max(...quadrants)),
  };
}

/**
 * 形状判定的硬门禁。
 *
 * 返回 null 表示「形状根本不对」，调用方必须直接丢弃这个候选，
 * 不能因为灰度相关分数高就点下去。
 *
 * ══ 为什么必须有这道门禁 ══
 * 真机实测：Encar 广告的红色方块 logo 与 skip2.png 的灰度相关系数高达 0.80，
 * 但它是个实心方块，墨并不集中在对角线上。
 * 只靠相关系数就会把它当成叉，点下去跳浏览器。
 *
 * @param strict 是否要求「中心相交」。
 *   连通块检测（叉的两笔本来就相连）用 true；
 *   模板命中复核用 false —— 命中框可能把圆环和叉分成两块，
 *   此时中心是空的，但墨仍集中在对角线上。
 */
export function glyphShapeGate(grid: number[][], strict: boolean): number | null {
  const direct = closeGateOf(grid, strict);
  if (direct !== null) {
    return direct;
  }

  /**
   * 再试「逐圈剥掉外框」。
   *
   * 真机上不少 SDK 把叉画在圆圈里（⊗），二值化后环与叉粘连成一个连通块。
   * 圆环的墨离对角线远，会把 nearDiagonal 占比稀释到 0.44，
   * 于是**明明有叉却被判成未知广告去重启 App**。
   *
   * 环的厚度不固定（实测 16 格网格上占 2~4 格），所以逐圈剥、最多剥 4 圈，
   * 每剥一层就重判一次，剥到只剩内部的叉时形状立刻成立。
   *
   * 这一步不会放进纯圆环：剥完中心仍是空的，strict 会拒；
   * 也不会放进方框：剥完还是方框，墨依旧不贴对角线；
   * 十字剥完仍是十字，墨仍贴中轴线。
   */
  const size = grid.length;

  /**
   * 剥圈前必须先排除实心块。
   *
   * 实心方块逐圈剥下去，剥到中间那一小块时墨会碰巧集中在对角线上，
   * 于是 Encar 的红色方块 logo 又能拿到 0.47 分 —— 正是必须挡住的误报。
   *
   * 判据用**填充率**：实心块几乎每格都是墨（≈100%），
   * 而「环 + 内部叉」中间有大片空白（实测 ⊗ 约 67%）。
   * 填充率超过 0.85 一律按实心块处理，不允许走剥圈路径。
   * 这比「找空隙层」稳：环的厚度、内部叉的大小都不影响填充率的量级差异。
   */
  let filled = 0;
  for (const row of grid) {
    for (const cell of row) {
      filled += cell ? 1 : 0;
    }
  }
  if (filled / Math.max(1, size * size) > 0.85) {
    return null;
  }

  for (let peel = 1; peel <= 4; peel += 1) {
    if (size - peel * 2 < 8) {
      break;
    }
    const inner = grid
      .slice(peel, size - peel)
      .map((row) => row.slice(peel, size - peel));
    const peeled = closeGateOf(inner, strict);
    if (peeled !== null) {
      // 外圈稀释过，分数按剥的层数递减，避免 ⊗ 排在真正的裸叉前面
      return Math.round(peeled * (1 - peel * 0.04) * 100) / 100;
    }
  }
  return null;
}


/** 单层形状判定（不剥外圈） */
function closeGateOf(grid: number[][], strict: boolean): number | null {
  const size = grid.length;
  if (size < 4) {
    return null;
  }
  const layout = inkLayout(grid);
  if (layout.total < 8 || layout.balance < 0.4) {
    return null;
  }

  /**
   * 墨必须压倒性地贴在对角线上。
   * 十字 + 的墨主要贴中轴线，比值远小于 1；叉 ✕ 反之。
   * 用比值而不是绝对占比，图标大小与笔画粗细就都不影响判定。
   */
  const diagonalRatio = layout.nearDiagonal / Math.max(1, layout.total);
  const axialRatio = layout.nearAxial / Math.max(1, layout.total);
  if (diagonalRatio < 0.6 || layout.nearDiagonal <= layout.nearAxial) {
    return null;
  }

  if (strict && layout.center < 3) {
    // 叉的两笔在中心相交；圆环、方框中心是空的
    return null;
  }
  if (!strict && layout.center < 2 && diagonalRatio < 0.75) {
    return null;
  }

  /**
   * 四个角必须都有墨。
   *
   * ══ 这条挡的是文字误报 ══
   * 真机 sa4/sa6 的韩文广告标题里，「스」这类字的笔画被认成叉，
   * 命中 (357,373)、(274,372)，分数 0.84 / 0.60。
   * 裁图核对确认那是文字，不是关闭按钮 —— 点下去就是乱点广告内容。
   *
   * 叉的两笔是**从四个角出发**贯穿到中心的，四角必然都有墨；
   * 文字笔画只占字形局部，做不到四角齐全。
   * 取每角 3×3 的小窗，容忍抗锯齿与圆角。
   */
  const cornerSpan = Math.max(2, Math.round(size * 0.2));
  const corners = [
    gridSum(grid, 0, cornerSpan, 0, cornerSpan),
    gridSum(grid, size - cornerSpan, size, 0, cornerSpan),
    gridSum(grid, 0, cornerSpan, size - cornerSpan, size),
    gridSum(grid, size - cornerSpan, size, size - cornerSpan, size),
  ];
  if (Math.min(...corners) < 1) {
    return null;
  }

  /**
   * 上下必须大致镜像对称。
   *
   * 四角齐全仍挡不住韩文「즈」：它上半是横杠、下半是撇捺，
   * 四角碰巧都有墨，实测拿到 0.84 分（sa4/sa6 的 (357,373)）。
   * 裁图核对确认那是广告标题文字，不是关闭按钮。
   *
   * ✕ 是**上下、左右都镜像对称**的图形；
   * 「즈」这类字形上下结构完全不同，镜像重合度很低。
   * 取上下半逐格比对的重合率，低于 0.55 判为文字。
   */
  const half = Math.floor(size / 2);
  let mirrored = 0;
  let compared = 0;
  for (let y = 0; y < half; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const top = grid[y]?.[x] ?? 0;
      const bottom = grid[size - 1 - y]?.[x] ?? 0;
      if (top || bottom) {
        compared += 1;
        if (top && bottom) {
          mirrored += 1;
        }
      }
    }
  }
  if (compared > 0 && mirrored / compared < 0.55) {
    return null;
  }

  const shape = Math.min(1, (diagonalRatio - axialRatio) / 0.5);
  const centerScore = Math.min(1, layout.center / 8);
  return Math.round((layout.balance * 0.35 + shape * 0.45 + centerScore * 0.2) * 100) / 100;
}

/**
 * 判定一个连通块是不是关闭叉 ✕。
 * 要求四象限均衡、墨集中在对角线上、中心相交——排除 »、圆环、十字、方框、文字。
 */
export function scoreCloseGlyph(grid: number[][]): number {
  return glyphShapeGate(grid, true) ?? 0;
}

/**
 * 判定一个连通块是不是向右的跳转箭头（» / › / →）。
 *
 * 这类箭头在规则文档里是「点它进入下一段广告」的入口，**不是关闭按钮**，
 * 必须与叉分开处理，否则会把还没播完的广告当成已结束。
 *
 * ══ 判据：每一行的墨都从中线往右收拢 ══
 *
 * 旧实现只看「右半墨量 > 左半」。但 » 的两个折角左右对称分布，
 * 实测左 24 / 右 40，bias 仅 0.25，算出来 0.4 分低于 0.5 阈值，箭头识别不出来。
 *
 * 箭头真正的形状特征是**尖端在右、开口在左**：
 * 上半部分墨的 x 随行号增大而右移，下半部分左移，在中线处到达最右。
 * 因此比较「中线附近墨的平均 x」与「上下两端墨的平均 x」，
 * 前者明显更靠右才算箭头。这个判据对 ›、»、→ 都成立，且叉/圆环都不满足。
 */
export function scoreArrowGlyph(grid: number[][]): number {
  const size = grid.length;
  if (size < 6) {
    return 0;
  }
  const half = Math.floor(size / 2);

  /** 收集每行墨的平均 x 与墨量 */
  const rowCenters: Array<{ y: number; x: number; count: number }> = [];
  let total = 0;
  for (let y = 0; y < size; y += 1) {
    let sum = 0;
    let count = 0;
    for (let x = 0; x < size; x += 1) {
      if (grid[y]?.[x]) {
        sum += x;
        count += 1;
      }
    }
    if (count > 0) {
      rowCenters.push({ y, x: sum / count, count });
      total += count;
    }
  }
  if (total < 8 || rowCenters.length < size * 0.6) {
    // 墨太少，或只占少数几行（横线、点），不是箭头
    return 0;
  }

  /**
   * 箭头是细笔画，填充率不会高。
   *
   * 真机 after_close.png 里橙色爱心图标中的白色心形被判成 arrow(0.55)：
   * 心形上宽下尖，恰好满足「中线墨靠右」的指向判据。
   * 但它是**实心图形**（填充率约 0.6+），而 »/›/→ 都是细折线（约 0.25）。
   * 卡一道填充率上限即可排除，不影响真箭头。
   */
  if (total / (size * size) > 0.45) {
    return 0;
  }

  /** 中间三分之一（尖端所在）与上下两端（开口所在）的平均 x */
  const midBand = rowCenters.filter((row) => Math.abs(row.y - half) <= size * 0.18);
  const endBand = rowCenters.filter((row) => Math.abs(row.y - half) >= size * 0.32);
  if (midBand.length === 0 || endBand.length < 2) {
    return 0;
  }
  const weightedX = (rows: typeof rowCenters): number =>
    rows.reduce((acc, row) => acc + row.x * row.count, 0) /
    Math.max(1, rows.reduce((acc, row) => acc + row.count, 0));
  const midX = weightedX(midBand);
  const endX = weightedX(endBand);

  /** 尖端必须比开口靠右至少 12% 宽度 */
  const pointing = (midX - endX) / size;
  if (pointing < 0.12) {
    return 0;
  }

  /** 上下都要有墨，否则是半个折角或斜线 */
  const top = gridSum(grid, 0, size, 0, half);
  const bottom = gridSum(grid, 0, size, half, size);
  if (Math.min(top, bottom) < total * 0.2) {
    return 0;
  }

  /**
   * 不再用「墨贴对角线」排除叉。
   *
   * » 的折角本身就是斜线，同样贴对角线（实测 nearDiagonal 74 > nearAxial 40），
   * 按那条判据会把真箭头全部否掉。叉已由 pointing 天然排除：
   * 叉在中线与两端的墨平均 x 都接近中心，pointing ≈ 0.03，远低于 0.12 阈值。
   */
  return Math.round(Math.min(1, pointing * 3.2) * 100) / 100;
}

/**
 * 复核一处模板命中：把命中点周围裁出来，二值化后做形状判定。
 *
 * 灰度相关只说明「明暗走势像」，不说明「形状是叉」。
 * 这一步把 Encar 红色 logo 这类高分误报挡在点击之前。
 *
 * @param image 原始截图
 * @param hit 模板给出的中心点
 * @param size 模板在原图上的边长
 * @param kind 期望的形状
 * @returns 形状分数；形状不符返回 0
 */
export function verifyGlyphAt(
  image: RgbaImage,
  hit: { x: number; y: number },
  size: number,
  kind: GlyphKind,
): number {
  const pad = Math.max(6, Math.round(size * 0.35));
  const side = size + pad * 2;
  const crop = cropRegion(image, {
    x: hit.x - side / 2,
    y: hit.y - side / 2,
    width: side,
    height: side,
  });
  const box = Math.max(12, Math.round(side * 0.8));
  const binary = binarize(crop, box);
  if (!binary) {
    return 0;
  }
  // 取离命中点最近、尺寸最接近模板的那个连通块
  const blobs = findBlobs(
    binary.ink,
    binary.width,
    binary.height,
    Math.max(8, Math.round(size * 0.4)),
    Math.round(size * 2.2),
  );
  let best = 0;
  for (const blob of blobs) {
    const cx = (blob.minX + blob.maxX) / 2;
    const cy = (blob.minY + blob.maxY) / 2;
    const distance = Math.hypot(cx - crop.width / 2, cy - crop.height / 2);
    if (distance > size * 0.8) {
      continue;
    }
    const grid = toGrid(binary.ink, binary.width, blob);
    let score: number;
    if (kind === "close") {
      /**
       * 叉必须是接近正方的块。
       *
       * » 的两个折角在二值化后常连成一个**竖长块**（实测 41×85，宽高比 0.48），
       * 而它的斜笔画同样贴对角线、四象限也均衡，形状门禁会给 0.65 分。
       * 若不卡长宽比，箭头就会被当成关闭按钮点下去 —— 那只是进下一段广告，
       * 上层却会以为广告已结束，正是用户规则 3 禁止的提前误判。
       */
      const w = blob.maxX - blob.minX + 1;
      const h = blob.maxY - blob.minY + 1;
      if (Math.min(w, h) / Math.max(w, h) < 0.6) {
        continue;
      }
      score = glyphShapeGate(grid, false) ?? 0;
    } else {
      score = scoreArrowGlyph(grid);
    }
    if (score > best) {
      best = score;
    }
  }
  return best;
}

/**
 * 在整张截图的四角里找关闭叉与跳转箭头。
 *
 * @param image 当前屏幕截图
 * @param minRatio 图标最小边长占屏幕宽度的比例（默认 2%，1236 宽约 25px）
 * @param maxRatio 图标最大边长占屏幕宽度的比例（默认 11%，1236 宽约 136px）
 * @returns 按分数从高到低排列的命中；没有则空数组
 */
export function findAdGlyphs(image: RgbaImage, minRatio = 0.02, maxRatio = 0.11): GlyphHit[] {
  const hits: GlyphHit[] = [];
  const minSize = Math.max(12, Math.round(image.width * minRatio));
  const maxSize = Math.max(minSize + 4, Math.round(image.width * maxRatio));
  const box = Math.max(16, Math.round(image.width * 0.06));

  for (const window of cornerWindows(image.width, image.height)) {
    const crop = cropRegion(image, window);
    const binary = binarize(crop, box);
    if (!binary) {
      continue;
    }
    const blobs = findBlobs(binary.ink, binary.width, binary.height, minSize, maxSize);
    for (const blob of blobs) {
      const w = blob.maxX - blob.minX + 1;
      const h = blob.maxY - blob.minY + 1;
      const squareness = Math.min(w, h) / Math.max(w, h);
      const grid = toGrid(binary.ink, binary.width, blob);
      const centerX = window.x + Math.round((blob.minX + blob.maxX) / 2);
      const centerY = window.y + Math.round((blob.minY + blob.maxY) / 2);

      /**
       * 先判箭头，再判叉。
       *
       * » 的斜笔画同样贴对角线、四象限也均衡，形状门禁会给它 0.6+ 分。
       * 若先判叉，箭头就会被当成关闭按钮 —— 点它只是进下一段广告，
       * 上层却会以为广告结束去领奖，违反用户规则 3。
       * 箭头的「尖端指向右侧」特征是叉没有的，先判它即可分开。
       */
      const arrow = scoreArrowGlyph(grid);
      if (arrow >= 0.5) {
        hits.push({ kind: "arrow", x: centerX, y: centerY, size: Math.max(w, h), score: arrow });
        continue;
      }

      // 叉必须接近正方；» 合并成的竖长块（实测宽高比 0.48）一律不算叉
      if (squareness >= 0.6) {
        const score = scoreCloseGlyph(grid);
        if (score >= 0.55) {
          hits.push({ kind: "close", x: centerX, y: centerY, size: Math.max(w, h), score });
          continue;
        }
        /**
         * 整块判不出叉：可能是叉和旁边的 logo 文字连成了一体
         * （TikTok 网页广告的叉紧挨白色 "Tok"）。滑窗再扫一遍。
         */
        const sub = scanBlobForClose(binary.ink, binary.width, blob, minSize);
        if (sub) {
          hits.push({
            kind: "close",
            x: window.x + sub.x,
            y: window.y + sub.y,
            size: sub.size,
            score: sub.score,
          });
        }
      }
    }
  }

  return hits.sort((a, b) => b.score - a.score);
}

/** 调试用：导出四角窗口的二值化与连通块结果（排查识别漏检） */
export function debugCornerBlobs(image: RgbaImage): string {
  const minSize = Math.max(12, Math.round(image.width * 0.02));
  const maxSize = Math.max(minSize + 4, Math.round(image.width * 0.11));
  const box = Math.max(16, Math.round(image.width * 0.06));
  const lines: string[] = [];
  for (const [i, window] of cornerWindows(image.width, image.height).entries()) {
    const crop = cropRegion(image, window);
    const binary = binarize(crop, box);
    if (!binary) {
      lines.push(`win${i} ${window.x},${window.y} ${window.width}x${window.height} binarize=null`);
      continue;
    }
    const blobs = findBlobs(binary.ink, binary.width, binary.height, minSize, maxSize);
    lines.push(
      `win${i} ${window.x},${window.y} ${window.width}x${window.height} ink=${binary.ink.reduce((a, b) => a + b, 0)} blobs=` +
        blobs
          .map(
            (b) =>
              `[${window.x + b.minX},${window.y + b.minY}~${window.x + b.maxX},${window.y + b.maxY} p${b.pixels} sq${(Math.min(b.maxX - b.minX, b.maxY - b.minY) / Math.max(1, Math.max(b.maxX - b.minX, b.maxY - b.minY))).toFixed(2)}]`,
          )
          .join(""),
    );
  }
  return lines.join("\n");
}

/** 调试用：导出某个点附近连通块的 16×16 网格与各项打分（排查漏检） */
export function debugGridNear(image: RgbaImage, hx: number, hy: number, size: number): string {
  const pad = Math.max(6, Math.round(size * 0.35));
  const side = size + pad * 2;
  const crop = cropRegion(image, { x: hx - side / 2, y: hy - side / 2, width: side, height: side });
  const box = Math.max(12, Math.round(side * 0.8));
  const binary = binarize(crop, box);
  if (!binary) {
    return "binarize=null";
  }
  const blobs = findBlobs(binary.ink, binary.width, binary.height, Math.max(8, Math.round(size * 0.4)), Math.round(size * 2.2));
  const lines: string[] = [];
  for (const blob of blobs) {
    const w = blob.maxX - blob.minX + 1;
    const h = blob.maxY - blob.minY + 1;
    const grid = toGrid(binary.ink, binary.width, blob);
    lines.push(
      `blob ${w}x${h} sq=${(Math.min(w, h) / Math.max(w, h)).toFixed(2)} gate=${(glyphShapeGate(grid, false) ?? 0).toFixed(2)} close=${scoreCloseGlyph(grid).toFixed(2)} arrow=${scoreArrowGlyph(grid).toFixed(2)}`,
    );
    lines.push(grid.map((row) => row.map((v) => (v ? "#" : ".")).join("")).join("\n"));
  }
  return lines.join("\n") || "no blobs";
}

/** 裁出一块（不越界） */
function cropRegion(
  image: RgbaImage,
  region: { x: number; y: number; width: number; height: number },
): RgbaImage {
  const left = Math.round(Math.max(0, Math.min(image.width - 1, region.x)));
  const top = Math.round(Math.max(0, Math.min(image.height - 1, region.y)));
  const right = Math.round(Math.max(left + 1, Math.min(image.width, left + region.width)));
  const bottom = Math.round(Math.max(top + 1, Math.min(image.height, top + region.height)));
  const width = right - left;
  const height = bottom - top;
  const data = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    const from = ((top + row) * image.width + left) * 4;
    data.set(image.data.subarray(from, from + width * 4), row * width * 4);
  }
  return { width, height, data };
}

/**
 * 屏幕顶部是不是压着一条系统通知横幅。
 *
 * 真机踩坑：微信消息横幅会盖住广告右上角的叉，持续约 5 秒。
 * 这时候点叉会点到横幅上，把微信拉到前台，广告反而没关掉。
 *
 * 判据：顶部出现一条**中间大面积高亮、但左右两端仍是暗的**横条。
 * 要求两端是暗的，才能把「白底广告」和「悬浮横幅」区分开。
 */
export function hasNotificationBanner(image: RgbaImage): boolean {
  const bandHeight = Math.round(image.height * 0.13);
  if (bandHeight < 20) {
    return false;
  }
  const midX0 = Math.round(image.width * 0.2);
  const midX1 = Math.round(image.width * 0.8);
  let brightRows = 0;
  let checked = 0;

  for (let y = Math.round(bandHeight * 0.2); y < bandHeight; y += 2) {
    checked += 1;
    let bright = 0;
    let total = 0;
    for (let x = midX0; x < midX1; x += 3) {
      total += 1;
      if (grayAt(image, x, y) > 200 && saturationAt(image, x, y) < 0.22) {
        bright += 1;
      }
    }
    if (total === 0 || bright / total < 0.85) {
      continue;
    }
    // 左右两端必须仍是暗的，否则整屏都是白底，不是横幅
    let edgeDark = 0;
    let edgeTotal = 0;
    for (const x of [Math.round(image.width * 0.02), Math.round(image.width * 0.98)]) {
      edgeTotal += 1;
      if (grayAt(image, x, y) < 170) {
        edgeDark += 1;
      }
    }
    if (edgeTotal > 0 && edgeDark === edgeTotal) {
      brightRows += 1;
    }
  }
  return checked > 0 && brightRows / checked > 0.3;
}



