/**
 * 最小 PNG 解码器。
 *
 * 为什么自己写而不是装依赖：
 * 项目规则要求新增依赖需用户批准，而这里只需要「把截图读成像素」这一个能力。
 * PNG 解码的核心只有两步：zlib 解压 + 逐行还原过滤器，用 Node 内置 zlib 即可完成。
 *
 * 支持范围（覆盖安卓 screencap 的实际输出）：
 * - 8bit 位深
 * - colorType 2（RGB）与 6（RGBA）
 * - 非隔行
 * 遇到其它格式返回 null，由调用方降级处理，绝不抛异常打断主流程。
 */

import { inflateSync } from "node:zlib";

/**
 * 解码 PNG Buffer。
 *
 * @param {Buffer} buf PNG 文件字节
 * @returns {{width:number,height:number,data:Uint8Array}|null} RGBA 像素（4 字节/像素），失败返回 null
 */
export function decodePng(buf) {
  try {
    // PNG 魔数校验：89 50 4E 47
    if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
      return null;
    }

    let pos = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idat = [];

    // 遍历所有数据块，收集 IHDR 与 IDAT
    while (pos + 8 <= buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString("ascii", pos + 4, pos + 8);
      const body = buf.subarray(pos + 8, pos + 8 + len);

      if (type === "IHDR") {
        width = body.readUInt32BE(0);
        height = body.readUInt32BE(4);
        bitDepth = body[8];
        colorType = body[9];
      } else if (type === "IDAT") {
        idat.push(body);
      } else if (type === "IEND") {
        break;
      }

      pos += 12 + len; // 长度(4) + 类型(4) + 数据 + CRC(4)
    }

    // 只处理本项目会遇到的两类格式
    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
    if (!channels || bitDepth !== 8 || idat.length === 0) {
      return null;
    }

    const raw = inflateSync(Buffer.concat(idat));
    const stride = width * channels;
    const out = Buffer.alloc(height * stride);

    let prev = Buffer.alloc(stride);
    let rp = 0;

    // 逐行还原 PNG 过滤器（0=None 1=Sub 2=Up 3=Average 4=Paeth）
    for (let y = 0; y < height; y += 1) {
      const filter = raw[rp];
      rp += 1;
      const line = Buffer.from(raw.subarray(rp, rp + stride));
      rp += stride;

      for (let i = 0; i < stride; i += 1) {
        const a = i >= channels ? line[i - channels] : 0; // 左
        const b = prev[i]; // 上
        const c = i >= channels ? prev[i - channels] : 0; // 左上
        let v = line[i];

        if (filter === 1) {
          v += a;
        } else if (filter === 2) {
          v += b;
        } else if (filter === 3) {
          v += (a + b) >> 1;
        } else if (filter === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }

        line[i] = v & 0xff;
      }

      line.copy(out, y * stride);
      prev = line;
    }

    // 统一输出 RGBA，简化上层按 4 字节步进
    if (channels === 4) {
      return { width, height, data: new Uint8Array(out) };
    }

    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0, j = 0; i < out.length; i += 3, j += 4) {
      rgba[j] = out[i];
      rgba[j + 1] = out[i + 1];
      rgba[j + 2] = out[i + 2];
      rgba[j + 3] = 255;
    }
    return { width, height, data: rgba };
  } catch {
    return null;
  }
}
