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
  const maxY = Math.floor(height * 0.2);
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
  const yEnd = Math.floor(height * 0.2);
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
