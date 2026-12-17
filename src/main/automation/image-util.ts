import { deflateSync } from "node:zlib";

/**
 * 一张解出来的屏幕图。
 * 广告关闭只在四个角里找按钮，所以会先裁开再拿去比对。
 */
export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

/** PNG 每块末尾的校验，按规范对「类型 + 内容」计算 */
const CRC_TABLE = buildCrcTable();

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const name = Buffer.from(type, "ascii");
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  name.copy(head, 4);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
  return Buffer.concat([head, data, crc]);
}

/**
 * 把像素压回 PNG。
 * 只用来把四个角的小图交给大模型，不依赖额外的图片库。
 */
export function encodePngRgba(image: RgbaImage): Buffer {
  const { width, height, data } = image;
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    const from = y * width * 4;
    raw.set(data.subarray(from, from + width * 4), row + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 裁出一块。越界的部分会被夹回画面里 */
export function cropImage(image: RgbaImage, x: number, y: number, width: number, height: number): RgbaImage {
  const left = Math.max(0, Math.min(image.width - 1, Math.round(x)));
  const top = Math.max(0, Math.min(image.height - 1, Math.round(y)));
  const right = Math.max(left + 1, Math.min(image.width, left + Math.round(width)));
  const bottom = Math.max(top + 1, Math.min(image.height, top + Math.round(height)));
  const cropWidth = right - left;
  const cropHeight = bottom - top;
  const data = new Uint8Array(cropWidth * cropHeight * 4);

  for (let row = 0; row < cropHeight; row += 1) {
    const from = ((top + row) * image.width + left) * 4;
    const to = row * cropWidth * 4;
    data.set(image.data.subarray(from, from + cropWidth * 4), to);
  }
  return { width: cropWidth, height: cropHeight, data };
}

/** 按整数倍缩小，给模板比对和大模型省时间 */
export function downscaleImage(image: RgbaImage, factor: number): RgbaImage {
  const step = Math.max(1, Math.round(factor));
  const width = Math.max(1, Math.floor(image.width / step));
  const height = Math.max(1, Math.floor(image.height / step));
  const data = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y += 1) {
    const sy = Math.min(image.height - 1, y * step);
    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(image.width - 1, x * step);
      const from = (sy * image.width + sx) * 4;
      const to = (y * width + x) * 4;
      data[to] = image.data[from] ?? 0;
      data[to + 1] = image.data[from + 1] ?? 0;
      data[to + 2] = image.data[from + 2] ?? 0;
      data[to + 3] = image.data[from + 3] ?? 0;
    }
  }
  return { width, height, data };
}

/**
 * 两张图差多少。0 表示几乎一样。
 * 游戏画面自己会动，所以这个数只用来发现「完全没点上」的静止页面。
 */
export function frameDistance(before: RgbaImage, after: RgbaImage): number {
  if (before.width !== after.width || before.height !== after.height) {
    return 255;
  }
  let sum = 0;
  let count = 0;
  const step = 10;
  for (let y = 0; y < before.height; y += step) {
    for (let x = 0; x < before.width; x += step) {
      const index = (y * before.width + x) * 4;
      const left = (before.data[index] ?? 0) + (before.data[index + 1] ?? 0) + (before.data[index + 2] ?? 0);
      const right = (after.data[index] ?? 0) + (after.data[index + 1] ?? 0) + (after.data[index + 2] ?? 0);
      sum += Math.abs(left - right) / 3;
      count += 1;
    }
  }
  return count === 0 ? 0 : sum / count;
}
