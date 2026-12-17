/**
 * 启动崩溃断路器测试。
 *
 * ══ 为什么这组用例最关键 ══
 * 断路器位于启动关键路径最早期：一旦判定「上次崩溃」，它会调用 app.exit()。
 * 如果它误判，用户就**打不开软件**——这比功能少一个严重得多。
 *
 * 因此这里重点验证：
 *   1. 首次启动不应误判为崩溃
 *   2. 单次失败不触发回滚（可能是用户强杀、断电等偶发原因）
 *   3. 连续失败达到阈值才回滚
 *   4. 回滚后清理标记，避免在旧版本上再次触发
 *   5. 无可回滚版本时清除标记，保证程序仍能打开
 *   6. 损坏的标记文件不能让程序崩掉
 */

import { createSuite } from "./helpers/assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  guardRepeatedBootFailure,
  markBootAttempt,
  markBootSuccess,
} from "../src/main/update/boot-guard";
import { PayloadManager } from "../src/main/update/payload-manager";
import type { Logger } from "../src/main/core/logger";

const suite = createSuite("boot-guard.test.ts");
const { test, assert } = suite;

/** 静默日志器：测试里不需要输出，只记录调用次数便于断言 */
function silentLogger(): Logger & { errors: string[] } {
  const errors: string[] = [];
  const logger = {
    errors,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (scope: string, message: string) => {
      errors.push(`${scope}:${message}`);
    },
    write: () => undefined,
  };
  return logger as unknown as Logger & { errors: string[] };
}

/** 建立独立的临时用户目录，避免用例间互相污染 */
function makeUserDir(): string {
  return mkdtempSync(join(tmpdir(), "wanya-guard-"));
}

/** 构造一个合法 PE 文件（够通过 isPortableExecutable） */
function buildFakeExe(sizeBytes = 1_200_000): Buffer {
  const buf = Buffer.alloc(sizeBytes, 0);
  buf[0] = 0x4d;
  buf[1] = 0x5a;
  buf.writeUInt32LE(0x40, 0x3c);
  buf[0x40] = 0x50;
  buf[0x41] = 0x45;
  buf[0x42] = 0x00;
  buf[0x43] = 0x00;
  return buf;
}

/** 在指定用户目录里安装一个可用载荷 */
function installPayload(userDir: string, version: string): string {
  const source = join(userDir, `src-${version}.exe`);
  writeFileSync(source, buildFakeExe());
  const manager = new PayloadManager(userDir, version);
  const installed = manager.install(source, version);
  assert.ok(installed !== null, `应能安装载荷 ${version}`);
  return installed as string;
}

/* -------------------------------------------------------------------------- */
/*                        用例 1：正常启动不应误判                              */
/* -------------------------------------------------------------------------- */

test("全新用户目录首次启动不触发回滚", () => {
  const userDir = makeUserDir();
  try {
    const result = guardRepeatedBootFailure(userDir, silentLogger());
    assert.equal(result.rollbackTriggered, false, "首次启动绝不能触发回滚");
  } finally {
    rmSync(userDir, { recursive: true, force: true });
  }
});

test("标记启动后立刻标记成功，下次仍不触发回滚", () => {
  const userDir = makeUserDir();
  try {
    markBootAttempt(userDir, "1.0.2");
    markBootSuccess(userDir);
    const result = guardRepeatedBootFailure(userDir, silentLogger());
    assert.equal(result.rollbackTriggered, false, "已正常完成的启动不得被判为失败");
  } finally {
    rmSync(userDir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/*                      用例 2：单次失败容忍，连续失败回滚                      */
/* -------------------------------------------------------------------------- */

test("单次启动失败不触发回滚（容忍偶发强杀/断电）", () => {
  const userDir = makeUserDir();
  try {
    // 模拟：标记了启动但没走到成功（进程被杀）
    markBootAttempt(userDir, "1.0.2");

    const result = guardRepeatedBootFailure(userDir, silentLogger());
    assert.equal(
      result.rollbackTriggered,
      false,
      "单次失败可能只是用户强杀，不应立刻回滚",
    );
  } finally {
    rmSync(userDir, { recursive: true, force: true });
  }
});

test("连续两次失败触发回滚到上一版本", () => {
  const userDir = makeUserDir();
  try {
    /* 准备：已安装 1.0.1 与 1.0.2，active 指向 1.0.2 */
    const exe101 = installPayload(userDir, "1.0.1");
    const exe102 = installPayload(userDir, "1.0.2");
    const manager = new PayloadManager(userDir, "1.0.1");
    manager.activate("1.0.1", exe101);
    manager.activate("1.0.2", exe102);

    /* 模拟两次启动都失败 */
    markBootAttempt(userDir, "1.0.2");
    guardRepeatedBootFailure(userDir, silentLogger()); // 第一次：计数 1，不回滚
    markBootAttempt(userDir, "1.0.2");
    const result = guardRepeatedBootFailure(userDir, silentLogger()); // 第二次：回滚

    assert.equal(result.rollbackTriggered, true, "连续失败应触发回滚");
    assert.equal(result.rolledBackTo, "1.0.1", "应回滚到上一版本");

    /* active.json 必须已指向旧版本 */
    const after = manager.readActive();
    assert.equal(after?.version, "1.0.1", "active.json 应指向回滚后的版本");
  } finally {
    rmSync(userDir, { recursive: true, force: true });
  }
});

test("回滚后标记被清除，避免在旧版本上再次触发回滚", () => {
  const userDir = makeUserDir();
  try {
    const exe101 = installPayload(userDir, "1.0.1");
    const exe102 = installPayload(userDir, "1.0.2");
    const manager = new PayloadManager(userDir, "1.0.1");
    manager.activate("1.0.1", exe101);
    manager.activate("1.0.2", exe102);

    markBootAttempt(userDir, "1.0.2");
    guardRepeatedBootFailure(userDir, silentLogger());
    markBootAttempt(userDir, "1.0.2");
    guardRepeatedBootFailure(userDir, silentLogger());

    /* 回滚后再启动一次，必须是干净的（不触发回滚） */
    const third = guardRepeatedBootFailure(userDir, silentLogger());
    assert.equal(
      third.rollbackTriggered,
      false,
      "回滚后标记应已清除，不能在旧版本上再次触发回滚",
    );
  } finally {
    rmSync(userDir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/*                    用例 3：无可回滚版本时保证程序可开                       */
/* -------------------------------------------------------------------------- */

test("没有上一版本时不回滚，但清除标记让程序能打开", () => {
  const userDir = makeUserDir();
  try {
    /**
     * 这是最坏情况：首次安装的版本就启动失败，无处可退。
     * 此时绝不能把用户锁死——清除标记，让他至少能打开程序看到更新弹窗。
     */
    markBootAttempt(userDir, "1.0.1");
    guardRepeatedBootFailure(userDir, silentLogger());
    markBootAttempt(userDir, "1.0.1");
    const result = guardRepeatedBootFailure(userDir, silentLogger());

    assert.equal(result.rollbackTriggered, false, "无上一版本时不应声称回滚成功");

    // 标记必须已清除，否则下次启动会继续累加、永远失败
    const markPath = join(userDir, "boot-attempt.json");
    assert.equal(existsSync(markPath), false, "无回滚时也应清除标记以保证可启动");
  } finally {
    rmSync(userDir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/*                        用例 4：损坏输入不能崩程序                            */
/* -------------------------------------------------------------------------- */

test("损坏的标记文件被安全忽略", () => {
  const userDir = makeUserDir();
  try {
    writeFileSync(join(userDir, "boot-attempt.json"), "{ this is not json", "utf8");
    const result = guardRepeatedBootFailure(userDir, silentLogger());
    assert.equal(result.rollbackTriggered, false, "损坏标记不得导致崩溃或误回滚");
  } finally {
    rmSync(userDir, { recursive: true, force: true });
  }
});

test("标记里版本号非法时被忽略", () => {
  const userDir = makeUserDir();
  try {
    writeFileSync(
      join(userDir, "boot-attempt.json"),
      JSON.stringify({ version: "../../evil", attempts: 99 }),
      "utf8",
    );
    const result = guardRepeatedBootFailure(userDir, silentLogger());
    assert.equal(result.rollbackTriggered, false, "非法版本号不得触发任何动作");
  } finally {
    rmSync(userDir, { recursive: true, force: true });
  }
});

test("用户目录不可写时不抛异常（断路器自身绝不能阻断启动）", () => {
  /**
   * 传入一个不存在且无法创建的路径，模拟极端环境。
   * 断路器必须静默失败，让启动流程继续。
   */
  const bogus = join(makeUserDir(), "deep", "not", "exist");
  let threw = false;
  try {
    guardRepeatedBootFailure(bogus, silentLogger());
  } catch {
    threw = true;
  }
  assert.equal(threw, false, "断路器出错不得抛出异常阻断启动");
});

/* -------------------------------------------------------------------------- */
/*                      用例 5：切换版本时重新计数                              */
/* -------------------------------------------------------------------------- */

test("换了版本号后失败计数重新开始", () => {
  const userDir = makeUserDir();
  try {
    // 1.0.2 失败一次
    markBootAttempt(userDir, "1.0.2");
    guardRepeatedBootFailure(userDir, silentLogger());

    // 换成 1.0.3 后重新计数，不应继承 1.0.2 的失败次数
    markBootAttempt(userDir, "1.0.3");
    const mark = JSON.parse(readFileSync(join(userDir, "boot-attempt.json"), "utf8")) as {
      version: string;
      attempts: number;
    };
    assert.equal(mark.version, "1.0.3");
    assert.equal(mark.attempts, 0, "新版本的失败计数应从 0 开始");
  } finally {
    rmSync(userDir, { recursive: true, force: true });
  }
});

void suite.run();
