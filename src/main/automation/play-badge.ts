import { inflateSync } from "node:zlib";

/**
 * 把手机截图解成像素。只接受普通 8 位彩图，解不开就返回空，不打断任务。
 */
export function decodePngRgba(buf: Buffer): { width: number; height: number; data: Uint8Array } | null {
  try {
    if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) {
      return null;
    }

    let pos = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idat: Buffer[] = [];

    while (pos + 8 <= buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString("ascii", pos + 4, pos + 8);
      const body = buf.subarray(pos + 8, pos + 8 + len);
      if (type === "IHDR") {
        width = body.readUInt32BE(0);
        height = body.readUInt32BE(4);
        bitDepth = body[8] ?? 8;
        colorType = body[9] ?? 6;
      } else if (type === "IDAT") {
        idat.push(body);
      } else if (type === "IEND") {
        break;
      }
      pos += 12 + len;
    }

    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
    if (!channels || bitDepth !== 8 || idat.length === 0 || width <= 0 || height <= 0) {
      return null;
    }

    const raw = inflateSync(Buffer.concat(idat));
    const stride = width * channels;
    const out = Buffer.alloc(height * stride);
    let prev = Buffer.alloc(stride);
    let rp = 0;

    for (let y = 0; y < height; y += 1) {
      const filter = raw[rp] ?? 0;
      rp += 1;
      const line = Buffer.from(raw.subarray(rp, rp + stride));
      rp += stride;
      for (let i = 0; i < stride; i += 1) {
        const left = i >= channels ? (line[i - channels] ?? 0) : 0;
        const up = prev[i] ?? 0;
        const upLeft = i >= channels ? (prev[i - channels] ?? 0) : 0;
        let value = line[i] ?? 0;
        if (filter === 1) {
          value += left;
        } else if (filter === 2) {
          value += up;
        } else if (filter === 3) {
          value += (left + up) >> 1;
        } else if (filter === 4) {
          const estimate = left + up - upLeft;
          const pa = Math.abs(estimate - left);
          const pb = Math.abs(estimate - up);
          const pc = Math.abs(estimate - upLeft);
          value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        }
        line[i] = value & 0xff;
      }
      line.copy(out, y * stride);
      prev = line;
    }

    if (channels === 4) {
      return { width, height, data: new Uint8Array(out) };
    }

    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0, j = 0; i < out.length; i += 3, j += 4) {
      rgba[j] = out[i] ?? 0;
      rgba[j + 1] = out[i + 1] ?? 0;
      rgba[j + 2] = out[i + 2] ?? 0;
      rgba[j + 3] = 255;
    }
    return { width, height, data: rgba };
  } catch {
    return null;
  }
}

/**
 * 在截图左上角找 Google Play 小图标。
 *
 * 这种按钮画在网页广告里，界面节点是空的，而且点一下页面后只停留四五秒。
 * 所以不能等读完节点再点，要先从截图像素里把位置记下来。
 */

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

/** 一个像素更像 Play 三角标的哪一块颜色。草地和河水只有一种颜色，对不上。 */
function playHue(r: number, g: number, b: number): "blue" | "green" | "yellow" | "red" | null {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max < 90 || max - min < 40) {
    return null;
  }
  if (b > r + 25 && b >= g && b > 100) {
    return "blue";
  }
  if (r > 170 && g > 130 && b < 100 && r > b + 60) {
    return "yellow";
  }
  if (r > 150 && g < 100 && b < 110 && r > g + 40) {
    return "red";
  }
  if (g > r + 15 && g > b + 10 && g > 90 && g < 210 && r < 160) {
    return "green";
  }
  return null;
}

/**
 * 找左上角那颗四色挤在一起的小图标。
 *
 * @returns 图标中心；画面上没有这种颜色组合时返回 null
 */
export function findPlayBadge(image: RgbaImage): { x: number; y: number } | null {
  const { width, height, data } = image;
  // 只看最左上角。再往右是游戏自己的资源图标，上次就误认成了 (402, 442)
  const maxX = Math.floor(width * 0.22);
  /**
   * y 上限 20% → 9%（2026-12-24 真机，用户截图取证）：
   * Míntegral 试玩广告游戏 UI 挤在左上 15%~20% 高度一带
   * （蓝色招牌+绿草地+红建筑+黄色$600），恰好凑出「四色同现」，
   * 早检路连点 (242,450)/(186,410)/(203,261) 三个假位，
   * 最后一个点进「前往应用市场」弹窗跳了商店。
   * 真 Play 徽标固定贴屏幕顶端状态条（实测 y < 8%），
   * 搜索域收到 9% 即可排除游戏内容区。
   */
  const maxY = Math.floor(height * 0.09);
  const box = Math.max(28, Math.min(52, Math.floor(width * 0.08)));
  let best: { x: number; y: number; score: number } | null = null;

  for (let y = 0; y + box < maxY; y += 8) {
    for (let x = 0; x + box < maxX; x += 8) {
      let blue = 0;
      let green = 0;
      let yellow = 0;
      let red = 0;

      for (let dy = 0; dy < box; dy += 2) {
        for (let dx = 0; dx < box; dx += 2) {
          const index = ((y + dy) * width + (x + dx)) * 4;
          const kind = playHue(data[index] ?? 0, data[index + 1] ?? 0, data[index + 2] ?? 0);
          if (kind === "blue") {
            blue += 1;
          } else if (kind === "green") {
            green += 1;
          } else if (kind === "yellow") {
            yellow += 1;
          } else if (kind === "red") {
            red += 1;
          }
        }
      }

      // 三角标四种颜色挨在一起。河水只有蓝，草地只有绿，不能算。
      if (blue < 4 || yellow < 3 || red < 3) {
        continue;
      }
      const score = blue + yellow + red + Math.min(green, 20);
      if (!best || score > best.score) {
        best = { x: x + box / 2, y: y + box / 2, score };
      }
    }
  }

  if (!best) {
    return null;
  }
  return { x: Math.round(best.x), y: Math.round(best.y) };
}

/**
 * 顶部那条蓝色 INSTALL / Google Play 条。
 *
 * 试玩广告里它经常不是四色三角，而是一条横着的蓝按钮，写着 INSTALL。
 * 只认屏幕左上方、又宽又扁的蓝色块。游戏中间的小图标、草地和天空对不上这个形状。
 */
export function findInstallPill(image: RgbaImage): { x: number; y: number } | null {
  const { width, height, data } = image;
  const yStart = Math.floor(height * 0.03);
  /**
   * 20% → 14%（2026-12-24 真机，同 findPlayBadge 的收紧理由）：
   * Míntegral 广告左上角的蓝色「MY SUPERMARKET」招牌在 8%~13% 高度，
   * 又宽又扁、纯蓝，正好命中本函数所有形状闸，早检路照着它点下去
   * 触发了商店跳转。真正的 INSTALL 蓝条贴屏幕顶端（y < 10%）。
   * 14% → 11%（2026-12-28 真机，用户截图取证）：ShopBack 海报的
   * 蓝色背景在 12.6% 高度被白色标题字截断出一条「又宽又扁的蓝条」，
   * 假命中 (403,337) 被当 Play 徽标连点两次，点进了应用市场；
   * 真胶囊/蓝条都在 10% 以内（同帧真命中 (122,202)=7.6%），
   * 收到 11% 即可排除海报背景区。
   */
  const yEnd = Math.floor(height * 0.11);
  const xEnd = Math.floor(width * 0.5);
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = yStart; y < yEnd; y += 2) {
    let runStart = -1;
    let bestStart = -1;
    let bestLength = 0;

    const keepRun = (start: number, end: number): void => {
      const length = end - start;
      if (length > bestLength) {
        bestStart = start;
        bestLength = length;
      }
    };

    for (let x = 0; x < xEnd; x += 2) {
      const index = (y * width + x) * 4;
      const blue = isInstallBlue(data[index] ?? 0, data[index + 1] ?? 0, data[index + 2] ?? 0);
      if (blue && runStart < 0) {
        runStart = x;
      }
      if (!blue && runStart >= 0) {
        keepRun(runStart, x);
        runStart = -1;
      }
    }
    if (runStart >= 0) {
      keepRun(runStart, xEnd);
    }

    // 太窄是小图标，横贯半个屏幕多半是天空，都不要
    if (bestLength < width * 0.1 || bestLength > width * 0.42) {
      continue;
    }
    minX = Math.min(minX, bestStart);
    maxX = Math.max(maxX, bestStart + bestLength);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }

  if (maxX < 0 || maxY - minY < 2) {
    return null;
  }
  const pillWidth = maxX - minX;
  const pillHeight = maxY - minY;
  if (pillWidth < pillHeight * 2 || pillHeight > height * 0.08) {
    return null;
  }
  return {
    x: Math.round((minX + maxX) / 2),
    y: Math.round((minY + maxY) / 2),
  };
}

/** Google 蓝按钮：蓝明显压过红和绿，天空那种发白的蓝不算 */
function isInstallBlue(r: number, g: number, b: number): boolean {
  // 截图被压缩后蓝色会发白，所以红不能卡得太死；天空的红更高，草地的绿比蓝高
  return b > 145 && r < 160 && g > 40 && g < 220 && b > r + 35 && b > g + 10;
}

/**
 * 顶部「白底 + 彩色小三角 + 黑字」的 Google Play 胶囊。
 *
 * ══ 真机实测（2026-12-23 轮盘任务，用户截图取证）══
 * zeta 试玩广告倒计时结束后，屏幕最顶端出现一颗白色圆角胶囊：
 * 左边一颗标准四色播放三角，右边黑色「Google Play」字样。
 * 它不是暗底胶囊（findPlayCapsule 要求暗底 ≥50%，白底直接不匹配），
 * 不是蓝条（findInstallPill），四色三角又被 findPlayBadge 的
 * x < 22% 屏宽搜索域排除（实测三角中心约在 23% 处）。
 * 结果徽标亮了两次程序都「看不见」，干等 5 轮判超时。
 *
 * 判据（滑窗限定在屏幕顶端带内，游戏海报内容都在更下方）：
 *   1. y < 14% 屏高：这颗胶囊固定贴在状态条位置；
 *   2. 窗口内四色三角像素同现（蓝≥5、黄≥4、红≥4）——
 *      海报上的草地/天空/水果凑不出四色挤在 48px 窗里的组合；
 *   3. 白底像素占比 ≥25%：胶囊是亮底，进一步排除深色游戏元素。
 * 误判风险由假点黑名单（同点 ≥2 次无效拉黑）兜底。
 *
 * @returns 三角中心（整颗胶囊可点，点三角即可）；找不到返回 null
 */
export function findPlayTopBadge(image: RgbaImage): { x: number; y: number } | null {
  const { width, height, data } = image;
  const maxX = Math.floor(width * 0.7);
  /**
   * 14% → 9%（2026-12-24 真机，同 findPlayBadge 收紧理由）：
   * Míntegral 试玩广告左上游戏 UI（蓝招牌/红建筑/白 PLAY 按钮）
   * 在 10%~14% 高度凑出「四色+白底」假命中 (203,261)，
   * 点下去跳进应用市场。真徽标贴在状态条一带（y < 8%）。
   */
  const maxY = Math.floor(height * 0.09);
  const box = 48;
  let best: { x: number; y: number; score: number } | null = null;

  for (let y = 0; y + box <= maxY; y += 6) {
    for (let x = 0; x + box <= maxX; x += 6) {
      let blue = 0;
      let green = 0;
      let yellow = 0;
      let red = 0;
      let white = 0;

      for (let dy = 0; dy < box; dy += 2) {
        for (let dx = 0; dx < box; dx += 2) {
          const index = ((y + dy) * width + (x + dx)) * 4;
          const r = data[index] ?? 0;
          const g = data[index + 1] ?? 0;
          const b = data[index + 2] ?? 0;
          if (r > 225 && g > 225 && b > 225) {
            white += 1;
            continue;
          }
          const kind = playHue(r, g, b);
          if (kind === "blue") {
            blue += 1;
          } else if (kind === "green") {
            green += 1;
          } else if (kind === "yellow") {
            yellow += 1;
          } else if (kind === "red") {
            red += 1;
          }
        }
      }

      if (blue < 5 || yellow < 4 || red < 4) {
        continue;
      }
      const total = (box / 2) * (box / 2);
      if (white / total < 0.25) {
        continue;
      }
      const score = blue + yellow + red + white / 2;
      if (!best || score > best.score) {
        best = { x: x + box / 2, y: y + box / 2, score };
      }
    }
  }

  if (!best) {
    return null;
  }
  return { x: Math.round(best.x), y: Math.round(best.y) };
}

/**
 * 左下角还有没有一小块倒计时。
 *
 * 游戏广告刚开始时，左下角会有一个很小的倒计时。
 * 它没走完之前，点 Google Play 不会出现关闭按钮。
 * 只认「深色底上有亮色数字」的小块，河水和草地不算。
 */
export function bottomLeftCountdown(image: RgbaImage): boolean {
  const { width, height, data } = image;
  const xLimit = Math.floor(width * 0.2);
  const yStart = Math.floor(height * 0.68);
  const yLimit = Math.floor(height * 0.9);
  const box = 48;

  for (let y = yStart; y + box < yLimit; y += 8) {
    for (let x = 0; x + box < xLimit; x += 8) {
      let dark = 0;
      let bright = 0;
      for (let dy = 0; dy < box; dy += 2) {
        for (let dx = 0; dx < box; dx += 2) {
          const index = ((y + dy) * width + (x + dx)) * 4;
          const r = data[index] ?? 0;
          const g = data[index + 1] ?? 0;
          const b = data[index + 2] ?? 0;
          const light = r + g + b;
          if (light < 180) {
            dark += 1;
          } else if (light > 560) {
            bright += 1;
          }
        }
      }
      if (dark > 30 && bright >= 4 && bright < 70) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 左上角「暗底 + 白三角 + 白字」的 Google Play 胶囊。
 *
 * ══ 真机实测（2026-12-21 转盘任务，用户截图取证）══
 * TikTok 系网页广告播完后，左上角出现一颗深灰圆角胶囊：
 * 里面一颗白色小播放三角 + 白色「Google Play」字样。
 * 它不是蓝色 INSTALL 条（findInstallPill 认不到），三角也不是
 * 四色的（findPlayBadge 要求蓝黄红同现，白色三角同样认不到）。
 * 结果用户都截到图了，程序却判「找不到关闭控件」重启。
 *
 * 判据（滑窗限定在屏幕左上角带内，按屏幕宽度自适应尺度）：
 *   1. 暗底：整窗 ≥50% 像素是深色（深灰胶囊压在任意画面上都成立）；
 *   2. 亮像素按列投影切成簇：第一簇窄（播放三角）、
 *      第二簇宽（文字行），两簇之间有空隙——
 *      「▶ Google Play」的固有结构。高光斑/文字块凑不出
 *      「窄簇+空隙+宽簇」的排布。
 * 只认 y < 22% 屏高、x < 60% 屏宽的窗口——这颗按钮固定出现在左上，
 * 画面中部的白字是广告文案，不是它。
 *
 * ══ 真机实测（2026-12-28 荣耀Magic9 ShopBack 大胶囊，用户截图取证）══
 * 两个旧假设在这台机器上同时崩掉：
 * 1. 「白字」阈值 >200：adb 截图经压缩后胶囊白字灰度只有 140~190，
 *    整行文字一个像素都不达标——唤醒四五次，识别器全程「看不见」；
 * 2. 固定 200×56 窗：这颗胶囊约 380×70（1236 宽屏基准），
 *    小窗只能裁到半截字，永远凑不出「窄团+空隙+宽行」整行结构。
 * 改为：亮像素阈值降到 >140（暗底占比闸不变，误报由假点黑名单兜底），
 * 窗口按屏宽跑两档尺度（基准 200×56 与 1.9×），各自判据随尺度缩放。
 *
 * @returns 胶囊中心（点它即可跳转）；找不到返回 null
 */
export function findPlayCapsule(image: RgbaImage): { x: number; y: number } | null {
  const { width, height, data } = image;
  const maxX = Math.floor(width * 0.6);
  const maxY = Math.floor(height * 0.22);

  const isWhite = (x: number, y: number): boolean => {
    const i = (y * width + x) * 4;
    const r = data[i] ?? 0;
    const g = data[i + 1] ?? 0;
    const b = data[i + 2] ?? 0;
    // >140：真机 adb 截图里胶囊白字被压缩到 140~190（2026-12-28），
    // 旧值 >200 在这类机型上整行失明。
    // 低饱和闸（max-min<45）：胶囊白字是灰白（r≈g≈b），彩色亮背景
    // （黄色海报底 230,210,160 / 蓝色底）通道差大，不算白字——
    // 否则阈值降到 140 后整片亮底都会污染白像素包围盒判据。
    // 误报风险由暗底占比 + 结构判据 + 假点黑名单（同点 ≥3 次无效拉黑）共同兜底。
    const min = Math.min(r, g, b);
    const max = Math.max(r, g, b);
    return min > 140 && max - min < 45;
  };
  const isDark = (x: number, y: number): boolean => {
    const i = (y * width + x) * 4;
    return (data[i] ?? 0) + (data[i + 1] ?? 0) + (data[i + 2] ?? 0) < 210;
  };

  let best: { x: number; y: number; white: number } | null = null;

  /**
   * 两档窗：s=1 是 2026-12-21 TikTok 小胶囊（1236 宽屏约 170×46）；
   * s=1.9 是 2026-12-28 ShopBack 大胶囊（同屏约 380×70）。
   * 其余判据阈值全部随 s 缩放。
   */
  for (const s of [1, 1.9]) {
    const winW = Math.min(Math.round(200 * s), maxX);
    const winH = Math.min(Math.round(56 * s), maxY);
    const stride = Math.max(4, Math.round(8 * s));

    for (let wy = 0; wy + winH <= maxY; wy += stride) {
      for (let wx = 0; wx + winW <= maxX; wx += stride) {
        let dark = 0;
        let total = 0;
        let whiteCount = 0;
        // 列占用（每列是否有白像素）+ 白像素包围盒
        const occupied: boolean[] = new Array(winW).fill(false);
        let minWy = height;
        let maxWy = -1;
        let minWx = width;
        let maxWx = -1;

        for (let y = wy; y < wy + winH; y += 2) {
          for (let x = wx; x < wx + winW; x += 2) {
            total += 1;
            if (isDark(x, y)) {
              dark += 1;
            }
            if (isWhite(x, y)) {
              whiteCount += 1;
              occupied[x - wx] = true;
              if (y < minWy) minWy = y;
              if (y > maxWy) maxWy = y;
              if (x < minWx) minWx = x;
              if (x > maxWx) maxWx = x;
            }
          }
        }

        // 1. 暗底占比（白字/三角本身占去一部分，0.5 已足够排除亮底文案）
        if (dark / total < 0.5 || whiteCount < Math.round(14 * s)) {
          continue;
        }
        // 亮像素整体必须扁：s=1 时胶囊文字行约 26px 高。
        // 上限 38·s 排除大号广告文案（汉字 80~90px，被窗口裁到边缘时
        // 行高虽能变小，但会被下面的「垂直居中」闸挡住）。
        const rowH = maxWy - minWy;
        const rowW = maxWx - minWx;
        if (rowH < 10 * s || rowH > 38 * s) {
          continue;
        }
        // 胶囊整颗要被窗口包住：白字行必须位于窗口竖直方向的中部，
        // 且整行宽度符合「▶ Google Play」的 130~200px 区间（×s）。
        const rowMidY = (minWy + maxWy) / 2;
        const winMidY = wy + winH / 2;
        if (Math.abs(rowMidY - winMidY) > winH * 0.28) {
          continue;
        }
        if (rowW < 100 * s || rowW > 210 * s) {
          continue;
        }
        // 白字行必须被暗底完整包住：上下各留 ≥6·s 暗边。
        // 大号广告文案被窗口裁切时白像素必然贴窗口上下边缘，
        // 而胶囊里的文字行四周都是胶囊暗底。
        if (minWy - wy < 6 * s || wy + winH - maxWy < 6 * s) {
          continue;
        }

        // 2. 列投影切簇：连续 occupied 列 = 一簇，空列 = 间隔
        const clusters: Array<{ start: number; end: number }> = [];
        let runStart = -1;
        for (let col = 0; col <= winW; col += 2) {
          const on = col < winW && occupied[col];
          if (on && runStart < 0) {
            runStart = col;
          }
          if (!on && runStart >= 0) {
            clusters.push({ start: runStart, end: col });
            runStart = -1;
          }
        }
        if (clusters.length < 2) {
          continue;
        }
        // 「▶ Google Play」整行约 150~190px 宽（×s）。短白字条（如 "zeta"、
        // 时间戳）即便凑出窄-宽分界也不算胶囊。
        const firstCluster = clusters[0];
        const lastCluster = clusters[clusters.length - 1];
        if (!firstCluster || !lastCluster) {
          continue;
        }
        const totalW = lastCluster.end - firstCluster.start;
        if (totalW < 90 * s) {
          continue;
        }

        // 结构判据：存在一处「窄-宽」分界。
        // 分界左边的簇合并后 ≤46·s（播放三角，可能和首字粘连），
        // 分界右边的簇合并后 ≥90·s（文字行），分界本身是空隙。
        // 高光斑/纯文字块凑不出「窄团+空隙+宽行」的排布。
        let matched = false;
        for (let split = 1; split < clusters.length && !matched; split += 1) {
          const leftLast = clusters[split - 1];
          const first = clusters[0];
          const rightFirst = clusters[split];
          const last = clusters[clusters.length - 1];
          if (!leftLast || !first || !rightFirst || !last) {
            continue;
          }
          const leftW = leftLast.end - first.start;
          const rightW = last.end - rightFirst.start;
          const gap = rightFirst.start - leftLast.end;
          // 右侧文字行要够宽（"Google Play" 约 130·s px），短标题不算
          if (gap >= 4 && leftW >= 10 * s && leftW <= 46 * s && rightW >= 90 * s) {
            // 左侧窄团必须是实心小图标（播放三角）：
            // 高度与文字行相当、填充密度 ≥0.3（三角约 0.5，笔画碎点更低），
            // 且行宽呈「帐篷形」——中间行明显比上下行宽（▶ 的固有形状，
            // 字母竖条每行等宽、整屏暗底时也能过前面几关，靠这条挡住）。
            let lo = height;
            let hi = -1;
            let leftWhite = 0;
            const rowSpans: number[] = [];
            for (let y = wy; y < wy + winH; y += 2) {
              let rowMin = width;
              let rowMax = -1;
              for (let x = wx + first.start; x < wx + leftLast.end && x < wx + winW; x += 2) {
                if (isWhite(x, y)) {
                  leftWhite += 1;
                  if (x < rowMin) rowMin = x;
                  if (x > rowMax) rowMax = x;
                }
              }
              if (rowMax >= 0) {
                rowSpans.push(rowMax - rowMin);
                lo = Math.min(lo, y);
                hi = Math.max(hi, y);
              }
            }
            const leftH = hi - lo;
            const density = leftWhite / (Math.max(1, leftW / 2) * Math.max(1, leftH / 2));
            let taperOk = false;
            if (rowSpans.length >= 5) {
              const mid = rowSpans[Math.floor(rowSpans.length / 2)] ?? 0;
              const edgeAvg = ((rowSpans[0] ?? 0) + (rowSpans[rowSpans.length - 1] ?? 0)) / 2;
              // ▶ 中间行必须明显宽于上下边缘行
              taperOk = mid >= edgeAvg + 4;
            }
            if (
              leftH >= 6 * s &&
              leftH >= rowH * 0.6 &&
              leftH <= rowH + 8 * s &&
              density >= 0.3 &&
              taperOk
            ) {
              matched = true;
            }
          }
        }
        if (!matched) {
          continue;
        }

        if (!best || whiteCount > best.white) {
          best = {
            x: Math.round(wx + winW / 2),
            y: Math.round(wy + winH / 2),
            white: whiteCount,
          };
        }
      }
    }
  }

  return best ? { x: best.x, y: best.y } : null;
}
