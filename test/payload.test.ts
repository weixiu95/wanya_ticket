/**
 * 载荷安装与 PE 校验的回归测试。
 *
 * ══ 为什么必须有这组用例 ══
 * 实测踩到的真实缺陷：只校验文件大小时，一个 3MB 的任意二进制文件
 * 也被当作合法载荷安装，随后 active.json 指向它，
 * 用户下次启动必然失败——相当于把用户锁死在打不开的状态。
 *
 * 本文件用真实临时文件验证：
 *   1. 非 PE 文件必须被拒绝
 *   2. 伪造 MZ 头但 PE 头假的文件必须被拒绝
 *   3. 合法 PE 结构必须被接受
 *   4. 路径穿越的版本号必须无法拼出路径
 */

import { createSuite } from "./helpers/assert";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPortableExecutable, PayloadManager } from "../src/main/update/payload-manager";

const suite = createSuite("payload.test.ts");
const { test, assert } = suite;

/** 临时工作目录，全部用例结束后清理 */
const workDir = mkdtempSync(join(tmpdir(), "wanya-payload-test-"));

/**
 * 构造一个最小的合法 PE 文件。
 *
 * 结构（够通过 PE 校验即可，不需要真能运行）：
 *   0x00  'MZ'
 *   0x3C  PE 头偏移（小端 4 字节）→ 0x40
 *   0x40  'PE\0\0'
 * 之后填充若干字节让体积看起来正常。
 *
 * @param peValid 是否写入真正的 'PE\0\0' 签名（false 时写垃圾，用于验证拒绝）
 * @param sizeBytes 文件总大小
 */
function buildFakeExe(peValid: boolean, sizeBytes = 2_000_000): Buffer {
  const buf = Buffer.alloc(sizeBytes, 0);
  // DOS 头 MZ
  buf[0] = 0x4d;
  buf[1] = 0x5a;
  // PE 头偏移 = 0x40
  buf.writeUInt32LE(0x40, 0x3c);
  if (peValid) {
    buf[0x40] = 0x50; // P
    buf[0x41] = 0x45; // E
    buf[0x42] = 0x00;
    buf[0x43] = 0x00;
  } else {
    buf[0x40] = 0x00; // 故意写错，模拟伪造的假文件
    buf[0x41] = 0x00;
  }
  return buf;
}

/* -------------------------------------------------------------------------- */
/*                          用例 1：PE 头校验                                  */
/* -------------------------------------------------------------------------- */

test("合法的 PE 结构被接受", () => {
  const file = join(workDir, "good.exe");
  writeFileSync(file, buildFakeExe(true));
  assert.equal(isPortableExecutable(file), true);
});

test("纯垃圾字节（无 MZ 头）被拒绝", () => {
  const file = join(workDir, "junk.bin");
  // 这正是实测中假服务器下发的 3MB 垃圾文件
  writeFileSync(file, Buffer.alloc(3 * 1024 * 1024, 0x57));
  assert.equal(isPortableExecutable(file), false);
});

test("只有 MZ 头但 PE 签名错误被拒绝", () => {
  const file = join(workDir, "fake-mz.bin");
  writeFileSync(file, buildFakeExe(false));
  assert.equal(
    isPortableExecutable(file),
    false,
    "伪造 MZ 头但 PE 签名不对，必须拒绝",
  );
});

test("PE 偏移指向文件外被拒绝（防止畸形文件导致越界读）", () => {
  const file = join(workDir, "bad-offset.bin");
  const buf = Buffer.alloc(1024, 0);
  buf[0] = 0x4d;
  buf[1] = 0x5a;
  // 偏移 0xFFFFFF00 远超文件长度
  buf.writeUInt32LE(0xffffff00, 0x3c);
  writeFileSync(file, buf);
  assert.equal(isPortableExecutable(file), false);
});

test("文件过小被拒绝", () => {
  const file = join(workDir, "tiny.bin");
  writeFileSync(file, Buffer.alloc(10, 0));
  assert.equal(isPortableExecutable(file), false);
});

test("不存在的文件返回 false 而不抛异常", () => {
  assert.equal(isPortableExecutable(join(workDir, "not-exist.exe")), false);
});

/* -------------------------------------------------------------------------- */
/*                        用例 2：载荷安装必须拒绝坏文件                        */
/* -------------------------------------------------------------------------- */

test("载荷安装拒绝非 PE 文件（核心回归点）", () => {
  /**
   * 这是本次修复的核心：改造前 install() 不验 PE 头，
   * 3MB 垃圾文件会被装进 payload/9.9.9/ 并写入 active.json，
   * 导致程序下次启动加载失败。
   */
  const manager = new PayloadManager(workDir, "1.0.1");
  const junk = join(workDir, "junk-payload.bin");
  writeFileSync(junk, Buffer.alloc(3 * 1024 * 1024, 0x57));

  const installed = manager.install(junk, "9.9.9");
  assert.equal(installed, null, "非 PE 文件不得被安装");
  assert.equal(manager.isInstalled("9.9.9"), false, "安装失败后不应留下可用载荷");
});

test("合法的 PE 文件能正常安装", () => {
  const manager = new PayloadManager(workDir, "1.0.1");
  const good = join(workDir, "good-payload.exe");
  writeFileSync(good, buildFakeExe(true));

  const installed = manager.install(good, "1.0.2");
  assert.ok(installed !== null, "合法 PE 应安装成功");
  assert.equal(manager.isInstalled("1.0.2"), true);
});

/* -------------------------------------------------------------------------- */
/*                      用例 3：版本号路径穿越防护                              */
/* -------------------------------------------------------------------------- */

test("非法版本号无法拼出载荷路径", () => {
  const manager = new PayloadManager(workDir, "1.0.1");

  /**
   * semver.valid 只放行 x.y.z(-tag) 形式，天然不含路径分隔符，
   * 因此 "..\\..\\Windows" 这类输入在读路径时就应抛错。
   */
  const attacks = ["../../evil", "..\\..\\Windows", "1.0/../../x"];
  for (const attack of attacks) {
    let threw = false;
    try {
      manager.payloadExePath(attack);
    } catch {
      threw = true;
    }
    assert.equal(threw, true, `版本号 "${attack}" 应被拒绝拼路径`);
  }
});

test("合法版本号能正确拼出路径", () => {
  const manager = new PayloadManager(workDir, "1.0.1");
  const path = manager.payloadExePath("1.2.3");
  assert.ok(path.includes("1.2.3"), "路径应包含版本号");
  assert.ok(path.endsWith("wanyaAuto.exe"), "路径应以载荷文件名结尾");
});

/* -------------------------------------------------------------------------- */
/*            用例 4：zip-dir 载荷（2027-01-02 启动慢优化）                    */
/* -------------------------------------------------------------------------- */

/**
 * 手工构造最小 zip 文件（Stored + Deflate 混合，中央目录齐全）。
 * 条目 [{ name, data, deflate? }]；不写数据描述符，本地头大小字段完整。
 */
function buildZip(entries: Array<{ name: string; data: Buffer; deflate?: boolean }>): Buffer {
  const { deflateRawSync } = require("node:zlib") as typeof import("node:zlib");
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const isDir = e.name.endsWith("/");
    const nameBuf = Buffer.from(e.name, "utf8");
    const payload = isDir ? Buffer.alloc(0) : e.deflate ? deflateRawSync(e.data) : e.data;
    const method = isDir ? 0 : e.deflate ? 8 : 0;
    const local = Buffer.alloc(LOCAL_FIXED + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.deflate && !isDir ? 0x800 : 0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14); // crc（解压器不校验，载荷完整性由 sha256 兜底）
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(isDir ? 0 : e.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, LOCAL_FIXED);
    locals.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(e.deflate && !isDir ? 0x800 : 0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 14);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(isDir ? 0 : e.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + payload.length;
  }
  const cdStart = offset;
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(cdStart, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

const LOCAL_FIXED = 30;
/** 最小合法 PE 的字节（体积粗筛要 ≥1MB，这里填充到 1MB+） */
const fakeExe20 = (() => {
  const buf = Buffer.alloc(1_100_000, 0);
  buf[0] = 0x4d;
  buf[1] = 0x5a;
  buf.writeUInt32LE(0x40, 0x3c);
  buf[0x40] = 0x50;
  buf[0x41] = 0x45;
  return buf;
})();

test("zip-dir 载荷解压安装成功，入口指向目录内原生 exe", () => {
  const root = join(workDir, "ziptest");
  mkdirSync(root, { recursive: true });
  const manager = new PayloadManager(root, "1.0.1");
  const zip = buildZip([
    { name: "resources/", data: Buffer.alloc(0) },
    { name: "resources/app.asar", data: Buffer.from("asar-fake"), deflate: true },
    { name: "wanyaAuto.exe", data: fakeExe20 },
  ]);
  const zipFile = join(root, "payload.zip");
  writeFileSync(zipFile, zip);

  const installed = manager.installZip(zipFile, "2.0.0");
  assert.ok(installed !== null, "zip-dir 载荷应安装成功");
  assert.ok(installed!.endsWith("wanyaAuto.exe"));
  assert.ok(installed!.includes(join("payload", "2.0.0")), `入口应在版本目录内：${installed}`);
  assert.equal(manager.isInstalled("2.0.0"), true);
  assert.ok(existsSync(join(root, "payload", "2.0.0", "resources", "app.asar")), "子文件应解压到位");
});

test("zip slip 攻击条目（../逃逸路径）整包拒绝", () => {
  const root = join(workDir, "ziptest2");
  mkdirSync(root, { recursive: true });
  const manager = new PayloadManager(root, "1.0.1");
  const zip = buildZip([
    { name: "../../evil.txt", data: Buffer.from("pwn") },
    { name: "wanyaAuto.exe", data: fakeExe20 },
  ]);
  const zipFile = join(root, "slip.zip");
  writeFileSync(zipFile, zip);
  const installed = manager.installZip(zipFile, "2.0.1");
  assert.equal(installed, null, "含逃逸路径的 zip 必须整包拒绝");
  assert.equal(existsSync(join(root, "payload", "2.0.1")), false, "拒绝后不得留下版本目录");
  assert.equal(existsSync(join(root, "payload", "2.0.1.partial")), false, "半成品必须清理");
});

test("zip 缺入口 exe 视为坏包", () => {
  const root = join(workDir, "ziptest3");
  mkdirSync(root, { recursive: true });
  const manager = new PayloadManager(root, "1.0.1");
  const zip = buildZip([{ name: "readme.txt", data: Buffer.from("no exe here") }]);
  const zipFile = join(root, "noexe.zip");
  writeFileSync(zipFile, zip);
  assert.equal(manager.installZip(zipFile, "2.0.2"), null);
});

void suite.run();
