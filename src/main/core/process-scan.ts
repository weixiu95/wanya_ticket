/**
 * Windows 进程扫描工具。
 *
 * 抽成独立模块的原因：冲突检测（diagnostics）与残留清理（index）都需要
 * 「找出所有 adb.exe 及其可执行路径」，两份实现容易逐渐走偏。
 *
 * 这里踩过一个必须记录的坑：
 * Node 通过管道调用 powershell.exe 时，PowerShell 的默认输出编码是
 * 系统 OEM 代码页（简体中文 Windows 上是 GBK/936），而 Node 按 UTF-8 解码，
 * 于是含中文的路径（如 C:\Users\Admin\Desktop\杂七杂八\...）会变成乱码。
 * 后果是路径比对永远不相等，程序无法识别「自己的 adb」，
 * 表现为：残留进程清不掉、自身被误报为冲突。
 *
 * 解决方案：脚本开头强制 `[Console]::OutputEncoding = UTF8`，
 * 并用 -EncodedCommand（Base64 UTF-16LE）传递脚本，
 * 顺带彻底规避引号与换行在 -Command 参数里被重新解析的问题。
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 一条进程记录 */
export interface ProcessRecord {
  /** 进程 ID */
  pid: number;
  /** 可执行文件绝对路径，读不到时为空串 */
  executablePath: string;
}

/**
 * 把脚本编码为 PowerShell 的 -EncodedCommand 参数（Base64 的 UTF-16LE）。
 * 这是官方推荐的「免转义」调用方式。
 */
function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/**
 * 查询指定进程名的全部实例。
 *
 * @param processName 进程名，例如 "adb.exe"
 * @returns 进程列表；查询失败返回空数组（调用方应视为「无法判断」而非「没有」）
 */
export async function findProcessesByName(processName: string): Promise<ProcessRecord[]> {
  if (process.platform !== "win32") {
    return [];
  }

  /**
   * 脚本要点：
   * 1. 强制 UTF-8 输出，否则中文路径会乱码（实测 GBK 代码页会把
   *    「杂七杂八」解码成乱码，导致路径比对永远失败）；
   * 2. 必须用 `UTF8Encoding $false` 而不是 `[Encoding]::UTF8`——
   *    后者带 BOM，会让输出开头多出 U+FEFF，JSON.parse 直接抛错；
   * 3. 语句之间必须用分号分隔：这里把多行拼成单行执行，
   *    若只用空格连接，PowerShell 会把相邻语句连成一条并报语法错误
   *    （实测报 "表达式或语句中包含意外的标记"）；
   * 4. 进程名通过环境变量传入，避免字符串拼接产生注入风险。
   */
  const script = [
    "$ErrorActionPreference = 'Stop';",
    // 无 BOM 的 UTF-8，保证输出可被 JSON.parse 直接解析
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false;",
    "Get-CimInstance Win32_Process",
    "| Where-Object { $_.Name -eq $env:WANYA_SCAN_NAME }",
    "| Select-Object ProcessId,ExecutablePath",
    "| ConvertTo-Json -Compress",
  ].join(" ");

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(script)],
      {
        timeout: 8_000,
        windowsHide: true,
        encoding: "utf8",
        // 通过环境变量传递进程名，避免把用户输入拼进脚本
        env: { ...process.env, WANYA_SCAN_NAME: processName },
      },
    );

    const text = stripBom(stdout).trim();
    if (!text) {
      return [];
    }

    // ConvertTo-Json 单条记录时返回对象而非数组，必须统一成数组
    const parsed = JSON.parse(text) as
      | { ProcessId?: number; ExecutablePath?: string | null }
      | Array<{ ProcessId?: number; ExecutablePath?: string | null }>;
    const list = Array.isArray(parsed) ? parsed : [parsed];

    return list
      .filter((item) => typeof item.ProcessId === "number" && item.ProcessId > 0)
      .map((item) => ({
        pid: item.ProcessId as number,
        // ExecutablePath 可能因权限不足为 null，统一成空串便于比较时跳过
        executablePath: item.ExecutablePath ?? "",
      }));
  } catch {
    // 查询失败不抛错：调用方据此判断「无法判断」，不应当作「没有进程」
    return [];
  }
}

/**
 * 按可执行文件路径精确匹配进程（Windows 路径大小写不敏感）。
 *
 * 用途：找出「我们自己那份 adb.exe」的全部进程，
 * 绝不误伤用户其它工具（Android Studio、手机助手）的 adb。
 */
export async function findProcessesByExecutable(
  processName: string,
  ownExecutablePath: string,
): Promise<ProcessRecord[]> {
  const all = await findProcessesByName(processName);
  const ownNormalized = normalizeWinPath(ownExecutablePath);

  return all.filter((item) => {
    const path = normalizeWinPath(item.executablePath);
    // 路径读不到时不认领，避免误杀无法确认身份的进程
    return path !== "" && path === ownNormalized;
  });
}

/**
 * 排除自身路径后返回「其它」进程。
 * 用于冲突检测：找出占着 USB 却属于别的工具的 adb。
 */
export async function findOtherProcesses(
  processName: string,
  ownExecutablePath: string,
): Promise<ProcessRecord[]> {
  const all = await findProcessesByName(processName);
  const ownNormalized = normalizeWinPath(ownExecutablePath);

  return all.filter((item) => {
    const path = normalizeWinPath(item.executablePath);
    return path !== "" && path !== ownNormalized;
  });
}

/** 强制结束进程，失败不抛错（进程可能已自行退出） */
export async function killProcess(pid: number): Promise<void> {
  if (process.platform !== "win32" || !Number.isInteger(pid) || pid <= 0) {
    return;
  }
  await execFileAsync("taskkill", ["/PID", String(pid), "/F"], {
    timeout: 5_000,
    windowsHide: true,
  }).catch(() => {
    // 进程已退出或无权限时忽略，不影响后续流程
  });
}

/**
 * 去掉字符串开头的 BOM（U+FEFF）。
 *
 * 防御性处理：PowerShell 一旦用带 BOM 的 UTF-8 编码输出，
 * 首字符会多出不可见的 BOM，导致 JSON.parse 抛 "Unexpected token"。
 * 虽然脚本里已经用无 BOM 编码，但不同 PowerShell 版本行为可能有差异，
 * 这里再兜一层，确保解析不会因为一个不可见字符而失败。
 */
function stripBom(input: string): string {
  return input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
}

/** Windows 路径归一化：统一小写、反斜杠、去掉重复分隔符 */
export function normalizeWinPath(input: string): string {
  if (!input) {
    return "";
  }
  return input.trim().toLowerCase().replace(/\//g, "\\").replace(/\\+/g, "\\");
}
