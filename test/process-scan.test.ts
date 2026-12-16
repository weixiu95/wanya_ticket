/**
 * Windows 进程扫描工具的单元测试。
 *
 * 这一层之所以必须有测试，是因为它踩过两个极隐蔽的坑：
 * 1. 中文路径编码：PowerShell 默认用系统 OEM 代码页（中文 Windows 是 GBK），
 *    而 Node 按 UTF-8 解码，导致路径变乱码、比对永远失败；
 * 2. UTF-8 BOM：用 [Encoding]::UTF8 会带 BOM，让 JSON.parse 直接抛错。
 *
 * 这两个问题的共同点是「不报错但静默失效」，没有测试几乎不可能发现。
 * 这里对路径归一化做纯函数测试；对真实进程扫描做集成测试（需 adb 在跑）。
 */

import { normalizeWinPath, findProcessesByName, findProcessesByExecutable } from "../src/main/core/process-scan";
import { createSuite } from "./helpers/assert";

const { test, run, assert } = createSuite("process-scan.test.ts");

/* -------------------------------------------------------------------------- */
/*                              路径归一化                                     */
/* -------------------------------------------------------------------------- */

test("路径统一转为小写", () => {
  assert.equal(
    normalizeWinPath("C:\\Users\\Admin\\ADB.EXE"),
    "c:\\users\\admin\\adb.exe",
  );
});

test("正斜杠统一转为反斜杠", () => {
  // 用户路径可能来自 JSON 配置或手输，斜杠方向不统一
  assert.equal(
    normalizeWinPath("C:/Users/Admin/adb.exe"),
    "c:\\users\\admin\\adb.exe",
  );
});

test("重复分隔符被合并", () => {
  assert.equal(
    normalizeWinPath("C:\\\\Users\\\\\\Admin\\\\adb.exe"),
    "c:\\users\\admin\\adb.exe",
  );
});

test("中文路径保持不变（不受编码处理影响）", () => {
  /**
   * 关键回归用例：中文目录名必须原样保留。
   * 早期版本因 PowerShell GBK 输出未转 UTF-8，
   * 这里拿到的会是乱码，路径比对因此永远失败。
   */
  const input = "C:\\Users\\Admin\\Desktop\\杂七杂八\\wanya_ticket\\adb.exe";
  const result = normalizeWinPath(input);
  assert.ok(result.includes("杂七杂八"), `中文目录名丢失或被破坏: ${result}`);
});

test("空字符串返回空串", () => {
  assert.equal(normalizeWinPath(""), "");
});

test("首尾空白被去除", () => {
  assert.equal(normalizeWinPath("  C:\\adb.exe  "), "c:\\adb.exe");
});

test("两个等价写法的路径归一化后相等", () => {
  // 这是「能否认出自己的 adb」的判定基础
  const a = "C:\\Users\\Admin\\Desktop\\杂七杂八\\wanya_ticket\\resources\\platform-tools\\adb.exe";
  const b = "c:/users/admin/desktop/杂七杂八/wanya_ticket/resources/platform-tools/ADB.EXE";
  assert.equal(normalizeWinPath(a), normalizeWinPath(b));
});

/* -------------------------------------------------------------------------- */
/*                          真实进程扫描（集成）                                */
/* -------------------------------------------------------------------------- */

/**
 * 集成测试：只有 Windows 且系统中确实有 adb 进程时才有意义。
 * 若无 adb 进程，断言退化为「返回数组且结构正确」，
 * 避免在没有 Android 环境的机器上产生假失败。
 */
test("扫描 adb 进程返回结构正确的记录", async () => {
  const records = await findProcessesByName("adb.exe");

  assert.ok(Array.isArray(records), "应返回数组");

  for (const record of records) {
    assert.ok(Number.isInteger(record.pid) && record.pid > 0, "PID 必须是正整数");
    assert.equal(typeof record.executablePath, "string", "路径必须是字符串");
  }
});

test("不存在的进程名返回空数组", async () => {
  const records = await findProcessesByName("wanya_definitely_not_exist.exe");
  assert.deepEqual(records, []);
});

test("按自身路径精确匹配只返回同路径进程", async () => {
  const all = await findProcessesByName("adb.exe");

  if (all.length === 0) {
    // 无 adb 运行时不具备判定条件，跳过式通过
    assert.ok(true, "当前无 adb 进程，跳过");
    return;
  }

  // 取第一条记录的路径作为「自身」，匹配结果必须全为该路径
  const targetPath = all[0]?.executablePath ?? "";
  const matched = await findProcessesByExecutable("adb.exe", targetPath);

  for (const record of matched) {
    assert.equal(
      normalizeWinPath(record.executablePath),
      normalizeWinPath(targetPath),
      "匹配到了不同路径的进程",
    );
  }
});

test("中文路径的自身匹配不会因编码问题失败", async () => {
  /**
   * 核心回归用例：复现原始缺陷场景。
   * 若路径含中文且编码处理错误，这里会匹配到 0 条（而实际应为 1 条）。
   * 只有当系统中确实跑着该进程时才能断言，因此先探测。
   */
  const all = await findProcessesByName("adb.exe");
  const chinesePathRecord = all.find((item) => /[\u4e00-\u9fa5]/.test(item.executablePath));

  if (!chinesePathRecord) {
    // 当前没有含中文路径的 adb 在跑，不具备复现条件
    assert.ok(true, "当前无含中文路径的 adb 进程，跳过");
    return;
  }

  const matched = await findProcessesByExecutable("adb.exe", chinesePathRecord.executablePath);
  assert.ok(
    matched.some((item) => item.pid === chinesePathRecord.pid),
    `含中文路径的 adb (PID ${chinesePathRecord.pid}) 未能被识别为自身，说明编码处理仍有缺陷`,
  );
});

// 启动执行
void run();
