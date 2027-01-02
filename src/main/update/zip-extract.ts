/**
 * 最小 ZIP 解压器（零第三方依赖）。
 *
 * ══ 为什么不用现成库 ══
 * 项目运行时依赖刻意保持极小（better-sqlite3 / fast-xml-parser / react /
 * semver / zod），为一次解压功能引入 yauzl/adm-zip 不值得：
 * 载荷 zip 由我们自己的发布脚本用 .NET ZipFile 以「标准 deflate +
 * 数据描述符」生成，格式子集可控，手写约 200 行即可完全覆盖，
 * 而且能针对安全边界（zip slip、越界读、zip bomb）写死校验。
 *
 * 支持的 zip 特性：
 *   - Stored（method 0，仅目录项）与 Deflate（method 8）
 *   - 数据描述符（bit 11，流式打包时大小/哈希在本地头后补写——
 *     .NET ZipFile 默认就是这样，必须以中央目录为准）
 *   - UTF-8 文件名标志（bit 11）
 * 不支持（发布端也不会生成）：加密、zstd/bzip2 等扩展方法、spanned。
 *
 * 安全：
 *   - zip slip：任何条目路径包含 ".."、绝对路径、盘符、反斜杠逃逸
 *     一律拒绝整包（抛错），绝不允许解压到目标目录之外；
 *   - 越界读：中央目录与本地头的偏移/长度都对照文件大小核验；
 *   - 单文件解压上限 maxFileBytes（默认 1GB，防 zip bomb 撑爆内存），
 *     超限抛错、调用方清理半成品。
 */

import { inflateRawSync } from "node:zlib";
import { openSync, readSync, closeSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/** zip 内单个条目 */
export interface ZipEntry {
  /** 相对路径（'/' 分隔，已去除盘符等，校验通过后才返回） */
  name: string;
  /** 压缩数据在 zip 文件中的起始偏移 */
  dataOffset: number;
  /** 压缩数据长度 */
  compressedSize: number;
  /** 解压后长度 */
  uncompressedSize: number;
  /** 压缩方法：0=stored（仅目录）、8=deflate */
  method: number;
  /** 是否目录条目 */
  isDir: boolean;
}

/** End of Central Directory 记录定位（从尾部最多回看 64KB + 22B） */
const EOCD_SIGNATURE = 0x06054b50;
const EOCD_MIN_SIZE = 22;
const CD_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const MAX_COMMENT = 0xffff;
const LOCAL_HEADER_FIXED = 30;

/** 在文件尾部窗口内找 EOCD 记录偏移 */
function findEocd(fd: number, fileSize: number): { offset: number; cdSize: number; cdOffset: number; totalEntries: number } | null {
  const windowSize = Math.min(fileSize, EOCD_MIN_SIZE + MAX_COMMENT);
  const buf = Buffer.alloc(windowSize);
  readSync(fd, buf, 0, windowSize, fileSize - windowSize);
  // 从后往前扫签名
  for (let i = windowSize - EOCD_MIN_SIZE; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) {
      const totalEntries = buf.readUInt16LE(i + 10);
      const cdSize = buf.readUInt32LE(i + 12);
      const cdOffset = buf.readUInt32LE(i + 16);
      if (cdOffset + cdSize <= fileSize) {
        return { cdOffset, cdSize, totalEntries, offset: fileSize - windowSize + i };
      }
    }
  }
  return null;
}

/** zip slip 与非法路径检查 */
function sanitizeEntryName(raw: string): string | null {
  if (!raw || raw.includes("\0")) {
    return null;
  }
  // 统一分隔符再检查
  const normalized = raw.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    return null;
  }
  const isDir = normalized.endsWith("/");
  const parts = normalized.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.some((p) => p === "..")) {
    return null;
  }
  if (parts.length === 0) {
    return null;
  }
  return parts.join("/") + (isDir ? "/" : "");
}

/** 列出 zip 中央目录的全部条目（已通过路径安全检查） */
export function listZipEntries(zipPath: string): ZipEntry[] {
  const fd = openSync(zipPath, "r");
  try {
    const fileSize = statSync(zipPath).size;
    const eocd = findEocd(fd, fileSize);
    if (!eocd) {
      throw new Error("zip 文件损坏：找不到中央目录");
    }
    const cd = Buffer.alloc(eocd.cdSize);
    readSync(fd, cd, 0, eocd.cdSize, eocd.cdOffset);

    const entries: ZipEntry[] = [];
    let cursor = 0;
    for (let n = 0; n < eocd.totalEntries; n += 1) {
      if (cursor + 46 > cd.length || cd.readUInt32LE(cursor) !== CD_SIGNATURE) {
        throw new Error("zip 中央目录结构异常");
      }
      const flags = cd.readUInt16LE(cursor + 8);
      const method = cd.readUInt16LE(cursor + 10);
      const compressedSize = cd.readUInt32LE(cursor + 20);
      const uncompressedSize = cd.readUInt32LE(cursor + 24);
      const nameLen = cd.readUInt16LE(cursor + 28);
      const extraLen = cd.readUInt16LE(cursor + 30);
      const commentLen = cd.readUInt16LE(cursor + 32);
      const localHeaderOffset = cd.readUInt32LE(cursor + 42);
      const rawName = cd
        .subarray(cursor + 46, cursor + 46 + nameLen)
        .toString(flags & 0x800 ? "utf8" : "latin1");
      cursor += 46 + nameLen + extraLen + commentLen;

      const name = sanitizeEntryName(rawName);
      if (name === null) {
        throw new Error(`zip 含非法路径条目，拒绝整包解压：${rawName.slice(0, 80)}`);
      }
      if (method !== 0 && method !== 8) {
        throw new Error(`zip 含不支持的压缩方法（${method}）：${name}`);
      }
      const isDir = name.endsWith("/");
      if (!isDir && method === 0 && uncompressedSize !== compressedSize) {
        throw new Error(`zip stored 条目大小不一致：${name}`);
      }

      // 数据描述符场景下本地头字段可能是 0，压缩数据起点
      // 必须按本地头结构现场解析（签名+固定头+文件名+扩展区）。
      const local = Buffer.alloc(LOCAL_HEADER_FIXED);
      readSync(fd, local, 0, LOCAL_HEADER_FIXED, localHeaderOffset);
      if (local.readUInt32LE(0) !== LOCAL_SIGNATURE) {
        throw new Error(`zip 本地头签名损坏：${name}`);
      }
      const localNameLen = local.readUInt16LE(26);
      const localExtraLen = local.readUInt16LE(28);
      const dataOffset = localHeaderOffset + LOCAL_HEADER_FIXED + localNameLen + localExtraLen;
      if (dataOffset + compressedSize > fileSize) {
        throw new Error(`zip 条目数据越界：${name}`);
      }

      entries.push({ name, dataOffset, compressedSize, uncompressedSize, method, isDir });
    }
    return entries;
  } finally {
    closeSync(fd);
  }
}

/** 解压选项 */
export interface ExtractOptions {
  /** 目标根目录 */
  destDir: string;
  /** 单文件解压后大小上限（字节），防 zip bomb；默认 1GB */
  maxFileBytes?: number;
  /** 只解压指定前缀（如去掉公共顶层目录后的相对名集合）；缺省全解压 */
  filter?: (entry: ZipEntry) => boolean;
}

/**
 * 把 zip 解压到目标目录。任何一条失败直接抛错，
 * 调用方负责删除半成品目录（原子安装流程保证目标路径不会看到残次品）。
 */
export function extractZip(zipPath: string, options: ExtractOptions): void {
  const { destDir, maxFileBytes = 1_000_000_000, filter } = options;
  const entries = listZipEntries(zipPath);
  const fd = openSync(zipPath, "r");
  try {
    for (const entry of entries) {
      if (filter && !filter(entry)) {
        continue;
      }
      const outPath = join(destDir, ...entry.name.split("/").filter(Boolean));
      if (entry.isDir) {
        mkdirSync(outPath, { recursive: true });
        continue;
      }
      if (entry.uncompressedSize > maxFileBytes) {
        throw new Error(`zip 条目过大（疑似 zip bomb）：${entry.name}`);
      }
      mkdirSync(dirname(outPath), { recursive: true });
      const raw = Buffer.alloc(entry.compressedSize);
      readSync(fd, raw, 0, entry.compressedSize, entry.dataOffset);
      let data: Buffer;
      if (entry.method === 8) {
        // 用 chunked 上限保护：inflateRawSync 自带 maxOutputLength
        data = inflateRawSync(raw, { maxOutputLength: maxFileBytes });
        if (data.length !== entry.uncompressedSize) {
          throw new Error(`zip 条目解压尺寸不符：${entry.name}`);
        }
      } else {
        data = raw;
      }
      writeFileSync(outPath, data);
    }
  } finally {
    closeSync(fd);
  }
}
