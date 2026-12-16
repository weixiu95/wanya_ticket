/**
 * 极简测试框架。
 *
 * 为什么不引入 vitest / jest：
 * 1. 项目规则要求引入新依赖必须先获用户批准；
 * 2. 本项目需要测的是纯逻辑函数（延迟分布、XML 解析、命令输出解析），
 *    自带 assert + 一个顺序执行器已经完全够用；
 * 3. 零依赖意味着测试启动快、不会因测试框架版本问题阻塞交付。
 *
 * 设计：test() 只登记用例，run() 按登记顺序串行执行并汇总。
 * 串行而非并行，是因为部分用例依赖时序（如中断、休眠），并行会互相干扰。
 */

import assert from "node:assert/strict";

/** 单个用例定义 */
interface TestCase {
  /** 用例名 */
  name: string;
  /** 用例体，可为同步或异步 */
  fn: () => void | Promise<void>;
}

/** 一组测试的执行入口 */
export interface TestSuite {
  /** 登记一个用例 */
  test: (name: string, fn: () => void | Promise<void>) => void;
  /** 串行执行全部已登记用例并输出汇总 */
  run: () => Promise<void>;
  /** 断言库，直接透传 node:assert/strict */
  assert: typeof assert;
}

/** 创建一组测试 */
export function createSuite(fileName: string): TestSuite {
  const cases: TestCase[] = [];

  /** 登记用例：仅入队，不立即执行 */
  const test = (name: string, fn: () => void | Promise<void>): void => {
    cases.push({ name, fn });
  };

  /** 串行执行并汇总 */
  const run = async (): Promise<void> => {
    let passed = 0;
    const failures: Array<{ name: string; error: unknown }> = [];

    for (const testCase of cases) {
      try {
        // await 保证异步用例（如休眠、中断）能正确串行
        await testCase.fn();
        passed += 1;
        console.log(`  PASS  ${testCase.name}`);
      } catch (error) {
        failures.push({ name: testCase.name, error });
        console.log(`  FAIL  ${testCase.name}`);
        const message = error instanceof Error ? error.message : String(error);
        // 只打印首行，完整堆栈留到汇总里统一输出
        console.log(`        ${message.split("\n")[0]}`);
      }
    }

    console.log("");
    console.log(`[${fileName}] 通过 ${passed} 个，失败 ${failures.length} 个`);

    if (failures.length > 0) {
      console.log("");
      console.log("失败详情：");
      for (const failure of failures) {
        console.log(`  - ${failure.name}`);
        const detail =
          failure.error instanceof Error
            ? (failure.error.stack ?? failure.error.message)
            : String(failure.error);
        console.log(`    ${detail.split("\n").join("\n    ")}`);
      }
      // 非零退出码让运行器能判断失败
      process.exitCode = 1;
    }
  };

  return { test, run, assert };
}
