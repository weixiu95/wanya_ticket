/**
 * 日志脱敏与 adb 输出解析的单元测试。
 *
 * 脱敏是本项目的安全底线：用户会把日志发给我排查问题，
 * 如果日志里带着他们的 API 密钥、手机号、账号邮箱，
 * 那就是一次实打实的密钥泄露事故。因此这部分必须有测试兜住。
 */

import { redact } from "../src/main/core/logger";
import { parseWmSize, parseWmDensity } from "../src/main/device/adb";
import { createSuite } from "./helpers/assert";

const { test, run, assert } = createSuite("security.test.ts");

/* -------------------------------------------------------------------------- */
/*                                  密钥脱敏                                   */
/* -------------------------------------------------------------------------- */

test("OpenAI 风格密钥被脱敏", () => {
  const output = redact("调用失败 key=sk-abcdefghijklmnop1234567890");
  assert.ok(!output.includes("sk-abcdefghijklmnop1234567890"), "密钥明文泄露");
  assert.ok(output.includes("sk-***"), "未替换为掩码");
});

test("带 proj 前缀的密钥被脱敏", () => {
  const output = redact("sk-proj-AbCdEf12345678901234567890");
  assert.ok(!output.includes("AbCdEf12345678901234567890"), "密钥明文泄露");
});

test("Bearer Token 被脱敏", () => {
  const output = redact("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig");
  assert.ok(!output.includes("eyJhbGciOiJIUzI1NiJ9"), "Token 明文泄露");
});

test("JSON 中的 apiKey 字段被脱敏", () => {
  const output = redact('{"apiKey":"my-super-secret-key-value","model":"gpt-4o"}');
  assert.ok(!output.includes("my-super-secret-key-value"), "apiKey 明文泄露");
  // 非敏感字段必须保留，否则日志失去排查价值
  assert.ok(output.includes("gpt-4o"), "正常字段被误删");
});

test("URL 参数中的 token 被脱敏", () => {
  const output = redact("https://api.example.com/v1?token=abcdef123456&model=x");
  assert.ok(!output.includes("token=abcdef123456"), "URL token 明文泄露");
  assert.ok(output.includes("model=x"), "其它参数被误删");
});

test("手机号中间四位被掩码", () => {
  const output = redact("用户手机号 13812345678 登录");
  assert.ok(!output.includes("13812345678"), "手机号明文泄露");
  assert.ok(output.includes("138****5678"), "掩码格式不符合预期");
});

test("邮箱保留首字符与域名", () => {
  const output = redact("账号 someone@example.com 已登录");
  assert.ok(!output.includes("someone@example.com"), "邮箱明文泄露");
  // 保留域名便于判断是哪个服务商，保留首字母便于关联
  assert.ok(output.includes("@example.com"), "域名被误删");
});

test("不含敏感信息的文本原样保留", () => {
  const text = "设备 Redmi K60 已连接，端口 5038";
  assert.equal(redact(text), text, "正常文本被误改");
});

test("多个敏感字段同时出现都能脱敏", () => {
  const output = redact(
    'key=sk-1234567890abcdef Bearer abcdefgh12345678 手机 13912345678 邮箱 a@b.com',
  );
  assert.ok(!output.includes("sk-1234567890abcdef"), "密钥未脱敏");
  assert.ok(!output.includes("abcdefgh12345678"), "Token 未脱敏");
  assert.ok(!output.includes("13912345678"), "手机号未脱敏");
  assert.ok(!output.includes("a@b.com"), "邮箱未脱敏");
});

test("短横线连接的数字串不被误判为手机号", () => {
  // 避免过度脱敏导致日志失去价值：订单号、时间戳不应被当成手机号
  const text = "任务耗时 1381-2345 毫秒";
  const output = redact(text);
  assert.ok(output.includes("1381"), "正常的数字被误脱敏");
});

/* -------------------------------------------------------------------------- */
/*                             adb 输出解析                                    */
/* -------------------------------------------------------------------------- */

test("解析 wm size 的 Physical size", () => {
  const result = parseWmSize("Physical size: 1080x2400");
  assert.deepEqual(result, { width: 1080, height: 2400 });
});

test("存在 Override size 时优先采用", () => {
  /**
   * 用户可能手动改过显示分辨率。
   * 截图与点击坐标都基于 override 后的逻辑尺寸，
   * 若误用 Physical size 会导致所有坐标偏移。
   */
  const result = parseWmSize("Physical size: 1080x2400\nOverride size: 720x1600");
  assert.deepEqual(result, { width: 720, height: 1600 });
});

test("wm size 输出异常时给出保守默认值", () => {
  // 不能让上层拿到 NaN，否则所有点击坐标都会变成 NaN
  const result = parseWmSize("Unexpected format");
  assert.ok(Number.isInteger(result.width), "宽度不是整数");
  assert.ok(Number.isInteger(result.height), "高度不是整数");
  assert.ok(result.width > 0 && result.height > 0, "尺寸必须为正");
});

test("解析 wm density 的 Physical density", () => {
  assert.equal(parseWmDensity("Physical density: 440"), 440);
});

test("存在 Override density 时优先采用", () => {
  assert.equal(parseWmDensity("Physical density: 440\nOverride density: 420"), 420);
});

test("wm density 输出异常时给出保守默认值", () => {
  const density = parseWmDensity("garbage");
  assert.ok(Number.isInteger(density) && density > 0, "密度必须是正整数");
});

// 启动执行
void run();
