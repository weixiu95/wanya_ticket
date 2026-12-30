/**
 * 小游戏「大家快坐好」角色像素定位（纯函数，可单测，不碰 adb）。
 *
 * ══ 为什么必须像素定位（2026-12-29 方案 §2.2，2026-12-30 真机复核）══
 * 与「寻找相同卡片」不同，本游戏的角色（粉心泳圈/黄兔泳圈）**和 HUD
 * （STAGE/分数/倒计时）都是 Compose 画布绘制，UI 树里没有文本节点，
 * 只能截图找色（真机 dump 证实：游戏进行中树里只有空 View）。
 *
 * ══ 标定样本（用户录屏抽帧 tmp/sitdown_frames/big_*.png，448×960）══
 * 正常游戏帧：1~3 个 blob，样本数 30~170（步长 3），列中心 x≈0.24/0.50/0.76，
 * 行中心 y≈0.41/0.57/0.71（3×3 水面网格）；
 * STAGE CLEAR 过渡帧：0 blob（空场，正常）；
 * GAME OVER 弹窗帧：单个 1867 样本的巨型 blob（粉色「返回大厅」按钮）——
 * 用 MAX_BLOB_SAMPLES 上限排除；技能层另有「弹窗文本优先于点击」的顺序保险。
 *
 * 颜色判定（录屏帧实测，2026-12-30 真机 S0 复核通过）：
 *   热粉（粉心+黄兔都含）: r>190, g<110, 60<b<190
 *   黄（黄兔身体/泳圈）  : r>200, 150<g<220, b<140
 *   背景蓝色水面/白色波浪/米色沙滩/淡蓝 +1 飘字均不命中。
 *
 * ══ 分值分类（2026-12-30 用户补充 + 截图直方图标定）══
 * 粉心角色 = +1 分；黄兔角色（带 +5 飘字）= +5 分，**优先点黄兔**。
 * 两者身体都含热粉（兔有粉耳朵），区分特征是簇内黄色占比：
 *   黄兔黄色样本/总样本 ≈ 0.32~0.41；粉心 ≈ 0.13~0.18（泳圈少量黄段）。
 *   阈值取 0.25，两侧余量都够。
 *
 * 跨机型：所有阈值都是「比例」而非绝对像素——扫描窗按屏高比例、
 * 采样步长/合并半径/簇样本数按面积比自动缩放（见 CALIB_AREA），
 * 荣耀 1236×2664 与录屏 448×960 实测同一套参数均可用。
 */

/** 角色类型：rabbit=黄兔(+5分) / heart=粉心(+1分) */
export type SitDownCharKind = "rabbit" | "heart";

export interface SitDownBlob {
  /** 质心（屏幕像素坐标） */
  x: number;
  y: number;
  /** 命中像素样本数（步长采样下） */
  samples: number;
  /** 分类结果 */
  kind: SitDownCharKind;
  /** 点击得分（rabbit=5, heart=1） */
  value: number;
  /** 角色近似半径（px，由簇包围盒推出，跨分辨率自适应） */
  radius: number;
}

export interface SitDownLocateOptions {
  /** 扫描区上界（屏高比例，裁掉 HUD 米色面板；0.185 起保留气球漂移道，见 DEFAULTS 注释） */
  yTopRatio?: number;
  /** 扫描区下界（屏高比例，裁掉系统导航栏） */
  yBottomRatio?: number;
  /** 采样步长（像素） */
  step?: number;
  /** 单簇最少样本数（低于视为噪点） */
  minBlobSamples?: number;
  /** 单簇最多样本数（超过视为弹窗按钮等异常大色块） */
  maxBlobSamples?: number;
  /** 一帧最多接受几个簇（超出判为异常帧，整帧丢弃） */
  maxBlobs?: number;
}

const DEFAULTS: Required<SitDownLocateOptions> = {
  // 2026-12-30 用户补充 + 录屏帧复核：上方飘过的气球角色（y≈0.21 横向漂移，
  // big_92 在最左 x=35、big_192 在右 x=315）可点 +1 分——原 0.36 把它裁掉了。
  // 新下界 0.185：盖住气球漂移道，仍裁掉 HUD 面板（y≤0.17，含橙色「40分」字样）。
  yTopRatio: 0.185,
  yBottomRatio: 0.94,
  step: 3,
  minBlobSamples: 6,
  maxBlobSamples: 600,
  maxBlobs: 6,
};

/** 标定时用的录屏分辨率：样本数阈值按面积比自动缩放，
 * 否则 1236×2664 真机上角色簇（~760 样本）会被 448×960 标定的 600 上限误杀。 */
const CALIB_AREA = 448 * 960;

/** 热粉色（角色共同特征） */
export function isHotPink(r: number, g: number, b: number): boolean {
  return r > 190 && g < 110 && b > 60 && b < 190;
}

/** 角色黄（黄兔身体/泳圈，含橙黄阴影；2026-12-30 用户截图重标定） */
export function isCharYellow(r: number, g: number, b: number): boolean {
  return r > 190 && g >= 110 && b < 110 && r - b > 90;
}

/** 簇内黄色样本占比 ≥ 此值判为黄兔（标定：兔 0.46~0.52，心 0.10~0.14） */
const RABBIT_YELLOW_RATIO = 0.25;

/**
 * 在 RGBA 图上定位全部角色。
 * @param image decodePngRgba 的输出（width/height/data=RGBA 行优先）
 * @returns 按样本数降序的簇列表；空场返回 []；异常帧返回 null（调用方本帧不点）
 */
export function locateSitDownChars(
  image: { width: number; height: number; data: Uint8Array },
  opts: SitDownLocateOptions = {},
): SitDownBlob[] | null {
  const o = { ...DEFAULTS, ...opts };
  const { width, height, data } = image;
  if (width < 100 || height < 100) {
    return null;
  }

  // 步长随分辨率放大（标定基准 448×960，见 CALIB_AREA 注释）：
  // 簇样本数 = 角色面积/步长²，步长按面积比开方缩放后，样本数与标定基准
  // 天然同量级（1236×2664 → step≈5），min/max 阈值即可跨机型通用。
  const areaScale = (width * height) / CALIB_AREA;
  const step = Math.max(1, Math.round(o.step * Math.sqrt(areaScale)));
  const minSamples = o.minBlobSamples;
  const maxSamples = o.maxBlobSamples;

  const yStart = Math.floor(height * o.yTopRatio);
  const yEnd = Math.floor(height * o.yBottomRatio);

  // 命中点收集（像素坐标）；yellows 记录该点是否为黄色样本（分类用）
  const xs: number[] = [];
  const ys: number[] = [];
  const yellows: boolean[] = [];
  for (let y = yStart; y < yEnd; y += step) {
    const row = y * width * 4;
    for (let x = 0; x < width; x += step) {
      const i = row + x * 4;
      const r = data[i] ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      if (isHotPink(r, g, b)) {
        xs.push(x);
        ys.push(y);
        yellows.push(false);
      } else if (isCharYellow(r, g, b)) {
        xs.push(x);
        ys.push(y);
        yellows.push(true);
      }
    }
  }
  if (xs.length === 0) {
    return [];
  }

  // 网格邻接聚类：命中点按 (x/step, y/step) 落格，格间在合并半径内连通。
  // ══ 为什么不是 8-邻域（2026-12-29 夹具实测）══
  // 角色身体被白色泳圈/墨镜分割成上下两块粉色，块间空隙 ~20px，
  // 8-邻域（3px）会把一个角色拆成 2~3 簇、并虚报 maxBlobs。
  // 合并半径取 3% 屏高（960 → 29px）：盖住角色内空隙，
  // 又远小于列间距 24% 屏宽 / 行间距 14% 屏高，不会把相邻角色串成一簇。
  const mergeRadiusPx = Math.round(height * 0.03);
  const cellR = Math.max(1, Math.round(mergeRadiusPx / step));
  const cellW = Math.ceil(width / step);
  const key = (cx: number, cy: number): number => cy * cellW + cx;
  const cellIdx = new Map<number, number[]>();
  for (let p = 0; p < xs.length; p += 1) {
    const k = key(Math.floor((xs[p] ?? 0) / step), Math.floor((ys[p] ?? 0) / step));
    const arr = cellIdx.get(k);
    if (arr) {
      arr.push(p);
    } else {
      cellIdx.set(k, [p]);
    }
  }

  // BFS 合并 8 邻域格子成簇
  const seen = new Set<number>();
  const blobs: SitDownBlob[] = [];
  for (const startKey of cellIdx.keys()) {
    if (seen.has(startKey)) {
      continue;
    }
    seen.add(startKey);
    const queue = [startKey];
    let sumX = 0;
    let sumY = 0;
    let count = 0;
    let yellowCount = 0;
    let minX = width;
    let maxX = 0;
    let minY = height;
    let maxY = 0;
    while (queue.length > 0) {
      const k = queue.pop() as number;
      const cx = k % cellW;
      const cy = Math.floor(k / cellW);
      const members = cellIdx.get(k);
      if (members) {
        for (const p of members) {
          const px = xs[p] ?? 0;
          const py = ys[p] ?? 0;
          sumX += px;
          sumY += py;
          if (px < minX) {
            minX = px;
          }
          if (px > maxX) {
            maxX = px;
          }
          if (py < minY) {
            minY = py;
          }
          if (py > maxY) {
            maxY = py;
          }
          if (yellows[p]) {
            yellowCount += 1;
          }
          count += 1;
        }
      }
      for (let dx = -cellR; dx <= cellR; dx += 1) {
        for (let dy = -cellR; dy <= cellR; dy += 1) {
          if (dx === 0 && dy === 0) {
            continue;
          }
          const nk = key(cx + dx, cy + dy);
          if (!seen.has(nk) && cellIdx.has(nk)) {
            seen.add(nk);
            queue.push(nk);
          }
        }
      }
    }
    if (count < o.minBlobSamples || count > o.maxBlobSamples) {
      // 噪点簇直接丢；超限大簇（弹窗按钮）不丢弃而是整帧判异常，
      // 防止「结算弹窗恰好挡住半个水面」时误点。
      if (count > o.maxBlobSamples) {
        return null;
      }
      continue;
    }
    // 分类：黄兔（+5）黄色占比明显高于粉心（+1，泳圈少量黄段）
    const yellowRatio = count > 0 ? yellowCount / count : 0;
    const kind: SitDownCharKind = yellowRatio >= RABBIT_YELLOW_RATIO ? "rabbit" : "heart";
    // 角色近似半径：包围盒宽高均值的一半（比 sqrt(samples) 更抗簇内空洞）
    const radius = Math.round(Math.max(maxX - minX, maxY - minY) / 2);
    blobs.push({
      x: Math.round(sumX / count),
      y: Math.round(sumY / count),
      samples: count,
      kind,
      value: kind === "rabbit" ? 5 : 1,
      radius,
    });
  }

  if (blobs.length > o.maxBlobs) {
    return null;
  }
  // 优先点高分角色：rabbit(+5) 在前，同分值按簇大小降序
  blobs.sort((a, b) => b.value - a.value || b.samples - a.samples);
  return blobs;
}

/**
 * 点击坐标 = 簇质心 + 抖动落点（拟人）。
 * 抖动幅度 = 角色半径 × 40%（半径由簇包围盒推出），上下限 4~24px——
 * 全部由角色自身尺寸推出，不依赖固定分辨率，跨机型自适应。
 */
export function jitteredTapPoint(
  blob: SitDownBlob,
  _step?: number,
  rand: () => number = Math.random,
): { x: number; y: number } {
  const radius = Math.min(24, Math.max(4, Math.round(blob.radius * 0.4)));
  return {
    x: Math.round(blob.x + (rand() * 2 - 1) * radius),
    y: Math.round(blob.y + (rand() * 2 - 1) * radius),
  };
}
