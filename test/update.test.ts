/**
 * 更新模块回归测试。
 *
 * ══ 为什么这些用例必须存在 ══
 * 版本清单来自网络，是程序里少有的「完全不可信输入」。
 * 一个校验缺口就能让攻击者：
 *   - 让程序下载任意文件（url 指向恶意 exe）
 *   - 把文件写到任意目录（version 里塞 ..\..\）
 *   - 用 file:// 协议读取本地文件
 *
 * 因此这里逐个攻击面都有对应用例，宁可测得啰嗦也不能漏。
 */

import { createSuite } from "./helpers/assert";
import { parseManifest, isNewerVersion, isShellCompatible } from "../src/shared/update";

const suite = createSuite("update.test.ts");
const { test, assert } = suite;

/** 一份合法的基准清单，各用例在此基础上做单点修改 */
function validManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "1.0.2",
    url: "https://example.com/wanyaAuto.exe",
    sha256: "a".repeat(64),
    size: 125_000_000,
    notes: "修复广告关闭问题",
    fallbackUrl: "https://github.com/weixiu95/wanya_ticket/releases",
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/*                            用例 1：正常清单放行                              */
/* -------------------------------------------------------------------------- */

test("合法清单能被正确解析并规整字段", () => {
  const result = parseManifest(validManifest());
  assert.equal(result.ok, true);
  if (!result.ok) {
    return;
  }

  assert.equal(result.manifest.version, "1.0.2");
  assert.equal(result.manifest.url, "https://example.com/wanyaAuto.exe");
  assert.equal(result.manifest.sha256, "a".repeat(64));
  assert.equal(result.manifest.size, 125_000_000);
  assert.equal(result.manifest.notes, "修复广告关闭问题");
});

test("版本号允许带 v 前缀，会被规整掉", () => {
  const result = parseManifest(validManifest({ version: "v1.0.2" }));
  assert.equal(result.ok, true);
  if (!result.ok) {
    return;
  }
  // 规整后不能留 v，否则拼路径与 semver 比较都会出问题
  assert.equal(result.manifest.version, "1.0.2");
});

test("SHA-256 会统一转成小写", () => {
  const result = parseManifest(validManifest({ sha256: "A".repeat(64) }));
  assert.equal(result.ok, true);
  if (!result.ok) {
    return;
  }
  assert.equal(result.manifest.sha256, "a".repeat(64));
});

/* -------------------------------------------------------------------------- */
/*                        用例 2：恶意/损坏清单必须被拒                          */
/* -------------------------------------------------------------------------- */

test("非对象输入被拒绝", () => {
  assert.equal(parseManifest(null).ok, false);
  assert.equal(parseManifest("string").ok, false);
  assert.equal(parseManifest([1, 2, 3]).ok, false);
  assert.equal(parseManifest(123).ok, false);
});

test("缺少版本号被拒绝", () => {
  const result = parseManifest(validManifest({ version: undefined }));
  assert.equal(result.ok, false);
  if (result.ok) {
    return;
  }
  assert.equal(result.error, "missing-version");
});

test("非法版本号（含路径穿越）被拒绝", () => {
  /**
   * 这是最关键的一条：版本号会被拼进文件路径。
   * 若允许 "..\\..\\Windows\\System32" 通过，
   * 载荷就会被写到系统目录，等于任意文件写入漏洞。
   */
  const attacks = [
    "../../evil",
    "..\\..\\Windows\\System32",
    "1.0/../../evil",
    "1.0.2; rm -rf /",
    "abc",
    "",
  ];

  for (const attack of attacks) {
    const result = parseManifest(validManifest({ version: attack }));
    assert.equal(result.ok, false, `恶意版本号 "${attack}" 必须被拒绝`);
  }
});

test("非 http/https 协议的下载地址被拒绝", () => {
  /**
   * file:// 会让程序去读本地文件当更新包；
   * javascript:/data: 等协议更是直接的注入面。
   */
  const attacks = [
    "file:///C:/Windows/System32/calc.exe",
    "ftp://example.com/a.exe",
    "javascript:alert(1)",
    "data:application/octet-stream;base64,AAAA",
  ];

  for (const attack of attacks) {
    const result = parseManifest(validManifest({ url: attack }));
    assert.equal(result.ok, false, `非法协议地址 "${attack}" 必须被拒绝`);
  }
});

test("格式错误的下载地址被拒绝", () => {
  const result = parseManifest(validManifest({ url: "not a url" }));
  assert.equal(result.ok, false);
  if (result.ok) {
    return;
  }
  assert.equal(result.error, "invalid-url");
});

test("缺失或格式错误的 SHA-256 被拒绝", () => {
  assert.equal(parseManifest(validManifest({ sha256: undefined })).ok, false);
  assert.equal(parseManifest(validManifest({ sha256: "" })).ok, false);
  // 长度不足
  assert.equal(parseManifest(validManifest({ sha256: "abc123" })).ok, false);
  // 含非十六进制字符
  assert.equal(parseManifest(validManifest({ sha256: "z".repeat(64) })).ok, false);
});

test("非法的 fallbackUrl 被丢弃但不影响整体解析", () => {
  const result = parseManifest(validManifest({ fallbackUrl: "file:///etc/passwd" }));
  assert.equal(result.ok, true);
  if (!result.ok) {
    return;
  }
  // 清单本身可用，只是危险的兜底地址被丢掉
  assert.equal(result.manifest.fallbackUrl, undefined);
});

test("非法类型size与notes被丢弃而不是让解析失败", () => {
  const result = parseManifest(
    validManifest({ size: "125MB", notes: 12345, force: "yes" }),
  );
  assert.equal(result.ok, true);
  if (!result.ok) {
    return;
  }
  assert.equal(result.manifest.size, undefined);
  assert.equal(result.manifest.notes, undefined);
  assert.equal(result.manifest.force, undefined);
});

test("超长更新说明被截断，避免撑爆界面", () => {
  const longNotes = "あ".repeat(5_000);
  const result = parseManifest(validManifest({ notes: longNotes }));
  assert.equal(result.ok, true);
  if (!result.ok) {
    return;
  }
  assert.equal(result.manifest.notes?.length, 2_000);
});

/* -------------------------------------------------------------------------- */
/*                           用例 3：版本号比较                                */
/* -------------------------------------------------------------------------- */

test("新版本被正确识别为更新", () => {
  assert.equal(isNewerVersion("1.0.2", "1.0.1"), true);
  assert.equal(isNewerVersion("1.1.0", "1.0.9"), true);
  assert.equal(isNewerVersion("2.0.0", "1.9.9"), true);
});

test("同版本与旧版本不触发更新", () => {
  assert.equal(isNewerVersion("1.0.1", "1.0.1"), false);
  assert.equal(isNewerVersion("1.0.0", "1.0.1"), false);
});

test("跨十的版本号比较正确（字符串比较会在这里出错）", () => {
  /**
   * 这是必须用 semver 而非字符串比较的原因：
   * 字符串比较会认为 "1.0.10" < "1.0.9"（因为 '1' < '9'），
   * 导致用户永远收不到第 10 个小版本的更新。
   */
  assert.equal(isNewerVersion("1.0.10", "1.0.9"), true);
  assert.equal(isNewerVersion("1.0.9", "1.0.10"), false);
});

test("无法解析的版本号保守地判定不更新", () => {
  // 宁可不让用户更新，也不要把他推到一个看不懂的版本
  assert.equal(isNewerVersion("abc", "1.0.1"), false);
  assert.equal(isNewerVersion("1.0.2", "xyz"), false);
});

/* -------------------------------------------------------------------------- */
/*                        用例 4：引导壳兼容性判断                             */
/* -------------------------------------------------------------------------- */

test("未声明最低壳版本时视为兼容", () => {
  assert.equal(isShellCompatible("1.0.1", undefined), true);
});

test("壳版本足够时兼容", () => {
  assert.equal(isShellCompatible("1.0.5", "1.0.1"), true);
  assert.equal(isShellCompatible("1.0.1", "1.0.1"), true);
  assert.equal(isShellCompatible("2.0.0", "1.9.0"), true);
});

test("壳版本过旧时判定不兼容", () => {
  // 此时必须让用户重新下载完整程序，自动更新无解
  assert.equal(isShellCompatible("1.0.0", "1.0.5"), false);
  assert.equal(isShellCompatible("0.9.9", "1.0.0"), false);
});

/* -------------------------------------------------------------------------- */
/*                        用例 5：mirrors 备用源解析                            */
/* -------------------------------------------------------------------------- */

test("mirrors 合法地址按序保留", () => {
  const r = parseManifest(
    validManifest({
      mirrors: ["https://mirror.r2.dev/wanyaAuto.exe", "https://gh-proxy.com/https://github.com/a/b"],
    }),
  );
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.manifest.mirrors?.length, 2);
    assert.equal(r.manifest.mirrors?.[0], "https://mirror.r2.dev/wanyaAuto.exe");
  }
});

test("mirrors 中的非法协议条目被丢弃（file:// 绝不能进下载器）", () => {
  const r = parseManifest(
    validManifest({ mirrors: ["file:///C:/evil.exe", "https://good.example/a.exe", "javascript:alert(1)"] }),
  );
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.manifest.mirrors?.length, 1);
    assert.equal(r.manifest.mirrors?.[0], "https://good.example/a.exe");
  }
});

test("mirrors 类型全非法时视为未提供，不影响整体解析", () => {
  const r = parseManifest(validManifest({ mirrors: "not-an-array" }));
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.manifest.mirrors, undefined);
  }
});

test("mirrors 数量封顶 8 个，防止坏清单塞爆回退循环", () => {
  const many = Array.from({ length: 20 }, (_, i) => `https://m${i}.example/a.exe`);
  const r = parseManifest(validManifest({ mirrors: many }));
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.manifest.mirrors?.length, 8);
  }
});

void suite.run();
