/**
 * 载荷管理器（「引导壳 + 载荷分离」的核心）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么必须分离壳与载荷
 *
 * Windows 对「已被进程加载的 exe」加写锁：程序运行期间无法覆盖它自己。
 * 这是所有自动更新方案的根本障碍——你不能在运行时替换自身。
 *
 * 但 Electron 打包后的 exe 无法在运行时切换 app 路径，
 * 所以「载荷」不能是一堆 dist 文件，而必须是一个完整的、可独立运行的 exe。
 * 于是方案变成：
 *
 *   %LOCALAPPDATA%\wanyaAuto\
 *   ├─ payload\
 *   │   ├─ 1.0.1\wanyaAuto.exe     ← 一个完整可运行的版本
 *   │   └─ 1.0.2\wanyaAuto.exe     ← 新版本，与旧版并存互不影响
 *   └─ active.json                 ← 记录该启动哪个 exe
 *
 * 更新流程从不覆盖正在运行的 exe，只是「把新 exe 放到新目录 → 改写 active.json
 * → 启动它 → 自己退出」。文件锁问题因此彻底消失，且旧版本完整保留可回滚。
 * ═══════════════════════════════════════════════════════════════════════════
 */

import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import semver from "semver";
import { extractZip } from "./zip-extract";

/** 载荷文件名，与 electron-builder 的 artifactName 保持一致 */
const PAYLOAD_EXE_NAME = "wanyaAuto.exe";

/**
 * Windows 可执行文件的体积下限。
 *
 * Electron 打包的最小体积也有几十 MB，这里取 1MB 作为「明显不是一个完整程序」的门槛。
 * 但这只是第一道粗筛——真正的判定必须看 PE 头（见 {@link isPortableExecutable}）。
 */
const MIN_EXE_BYTES = 1_000_000;

/**
 * 判断文件是否为合法的 Windows PE 可执行文件。
 *
 * ══ 为什么必须有这道校验 ══
 * 实测踩到的真实问题：只校验文件大小时，一个 3MB 的任意二进制文件
 * 也能通过检查被当作载荷安装，然后程序启动它必然失败——
 * 而且此时 active.json 已经指向了那个坏载荷，用户下次启动仍然失败，
 * 相当于把用户锁死在无法使用的状态。
 *
 * PE 格式特征：
 *   偏移 0x00：'MZ'（DOS 头签名）
 *   偏移 0x3C：PE 头相对偏移（4 字节小端）
 *   该偏移处：'PE\0\0'
 * 两者都对上才可能是可执行文件，这比体积校验可靠得多。
 *
 * @returns true 表示是合法 PE 文件
 */
export function isPortableExecutable(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) {
      return false;
    }
    const stat = statSync(filePath);
    // 文件至少要能装下 DOS 头 + PE 偏移字段
    if (!stat.isFile() || stat.size < 0x40) {
      return false;
    }

    // 只读头部 4KB，避免把上百 MB 整个读进内存
    const fd = openSync(filePath, "r");
    try {
      const head = Buffer.alloc(0x40);
      readSync(fd, head, 0, head.length, 0);

      // 'MZ'
      if (head[0] !== 0x4d || head[1] !== 0x5a) {
        return false;
      }

      // PE 头偏移
      const peOffset = head.readUInt32LE(0x3c);
      // 偏移必须落在文件内，否则是损坏或被构造的文件
      if (peOffset < 0x40 || peOffset > stat.size - 4) {
        return false;
      }

      const sig = Buffer.alloc(4);
      readSync(fd, sig, 0, 4, peOffset);
      return sig[0] === 0x50 && sig[1] === 0x45 && sig[2] === 0x00 && sig[3] === 0x00;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** active.json 的内容 */
export interface ActiveRecord {
  /** 当前启用的载荷版本 */
  version: string;
  /** 载荷 exe 的绝对路径 */
  exePath: string;
  /** 启用时间（ISO），用于排查「什么时候换的版本」 */
  activatedAt: string;
  /** 上一版本，用于回滚 */
  previousVersion?: string;
  /** 上一版本的 exe 路径，回滚时直接用它 */
  previousExePath?: string;
}

/** 载荷管理器 */
export class PayloadManager {
  /** 载荷根目录（%LOCALAPPDATA%\wanyaAuto\payload） */
  private readonly payloadRoot: string;

  /** active.json 路径 */
  private readonly activeFile: string;

  /** 内置（当前正在跑的）版本号 */
  private readonly builtinVersion: string;

  constructor(userDataDir: string, builtinVersion: string) {
    this.payloadRoot = join(userDataDir, "payload");
    this.activeFile = join(userDataDir, "active.json");
    this.builtinVersion = builtinVersion;
  }

  /** 确保载荷根目录存在 */
  ensureRoot(): void {
    if (!existsSync(this.payloadRoot)) {
      mkdirSync(this.payloadRoot, { recursive: true });
    }
  }

  /**
   * 某个版本的载荷 exe 路径。
   *
   * 版本号进路径前必须再校验一次：它来自网络清单，
   * 虽然上游已用 semver 校验，但拼接路径这件事本身就该防御
   * "..\\..\\Windows" 这类输入。semver.valid 只放行 x.y.z(-tag)，
   * 天然不含路径分隔符。
   *
   * @throws 版本号非法时抛出
   */
  payloadExePath(version: string): string {
    const safe = semver.valid(version);
    if (!safe) {
      throw new Error(`非法的版本号：${version}`);
    }
    return join(this.payloadRoot, safe, PAYLOAD_EXE_NAME);
  }

  /**
   * 判断某个版本是否已完整安装。
   *
   * 两种载荷形态并存（2027-01-02 起新发布用 zip-dir）：
   *   - 旧格式：目录里就一个自解压 portable exe；
   *   - 新格式：win-unpacked 目录解压，入口 exe + 一堆 dll。
   * 共同判据：入口文件存在、体积合理、PE 头有效。
   * zip-dir 解压走「临时目录 → 校验 → 原子改名」，半截状态
   * 永远不会出现在版本目录里，无需额外完成标记。
   */
  isInstalled(version: string): boolean {
    try {
      const exePath = this.payloadExePath(version);
      if (!existsSync(exePath)) {
        return false;
      }
      // 第一道：体积粗筛（避免读一个明显不完整的文件）
      if (statSync(exePath).size < MIN_EXE_BYTES) {
        return false;
      }
      // 第二道：PE 头校验。只靠体积会把任意二进制文件当载荷，必须看真实格式
      return isPortableExecutable(exePath);
    } catch {
      return false;
    }
  }

  /** 读取 active.json，失败返回 null（不抛异常，让调用方走回退逻辑） */
  readActive(): ActiveRecord | null {
    try {
      if (!existsSync(this.activeFile)) {
        return null;
      }
      const parsed = JSON.parse(readFileSync(this.activeFile, "utf8")) as Partial<ActiveRecord>;
      if (typeof parsed.version !== "string" || !semver.valid(parsed.version)) {
        return null;
      }
      if (typeof parsed.exePath !== "string") {
        return null;
      }
      return {
        version: parsed.version,
        exePath: parsed.exePath,
        activatedAt:
          typeof parsed.activatedAt === "string" ? parsed.activatedAt : new Date().toISOString(),
        previousVersion:
          typeof parsed.previousVersion === "string" ? parsed.previousVersion : undefined,
        previousExePath:
          typeof parsed.previousExePath === "string" ? parsed.previousExePath : undefined,
      };
    } catch {
      return null;
    }
  }

  /**
   * 找出「应该启动的载荷」。
   *
   * 返回 null 表示当前进程就是最新版本，无需切换。
   * 只有满足全部条件才切换：
   *   1. active.json 存在且指向真实存在的 exe
   *   2. 该 exe 不是当前正在运行的这个（否则会无限自我重启）
   *   3. 该版本高于当前版本
   *
   * @param currentExePath 当前进程的 exe 路径（即 process.execPath）
   * @param currentVersion 当前版本号
   */
  resolveTarget(
    currentExePath: string,
    currentVersion: string,
  ): { version: string; exePath: string } | null {
    const record = this.readActive();
    if (!record) {
      return null;
    }
    if (!existsSync(record.exePath)) {
      return null;
    }
    // 关键防循环：不能启动自己
    if (samePath(record.exePath, currentExePath)) {
      return null;
    }
    // 只有真的更新才切换，避免被降级或同版本反复重启
    if (!semver.gt(record.version, currentVersion)) {
      return null;
    }
    return { version: record.version, exePath: record.exePath };
  }

  /**
   * 把下载好的新 exe 安装到载荷目录。
   *
   * ══ 为什么安装前必须先验 PE 头 ══
   * 实测踩到的真实问题：只校验文件大小时，一个 3MB 的任意二进制文件
   * 也能被当作载荷安装，随后 active.json 指向它，
   * 用户下次启动必然失败——相当于把用户锁死在无法使用的状态。
   * 因此安装前必须确认源文件真的是 Windows 可执行文件。
   *
   * @param sourceExe 已通过 SHA-256 校验的临时 exe
   * @param version 目标版本
   * @returns 安装后的 exe 路径；失败返回 null
   */
  install(sourceExe: string, version: string): string | null {
    let target: string;
    try {
      target = this.payloadExePath(version);
    } catch {
      return null;
    }

    // 安装前最后一道防线：源文件必须是合法 PE
    if (!isPortableExecutable(sourceExe)) {
      return null;
    }

    const safeVersion = semver.valid(version);
    if (!safeVersion) {
      return null;
    }

    const targetDir = join(this.payloadRoot, safeVersion);
    const partialPath = `${target}.partial`;

    try {
      this.ensureRoot();
      if (!existsSync(targetDir)) {
        mkdirSync(targetDir, { recursive: true });
      }
      // 先复制到 .partial，成功后再改名：避免留下半截 exe 被误认为已安装
      copyFileSync(sourceExe, partialPath);
      if (existsSync(target)) {
        rmSync(target, { force: true });
      }
      renameSync(partialPath, target);
    } catch {
      try {
        if (existsSync(partialPath)) {
          rmSync(partialPath, { force: true });
        }
      } catch {
        // 清理失败不影响返回结果
      }
      return null;
    }

    return this.isInstalled(version) ? target : null;
  }

  /**
   * 安装 zip-dir 格式载荷（2027-01-02 启动慢优化，新发布走这里）。
   *
   * 载荷是 win-unpacked 目录打成的 zip：解压到 payload\<version>.partial\，
   * 校验入口 exe 后整目录原子改名进 payload\<version>\。
   * 启动时直接跑目录里的原生 Electron exe——没有旧格式「portable 载荷
   * 二次 NSIS 自解压」那 27 秒，双击更新后下次启动即秒开。
   *
   * @param sourceZip 已通过 SHA-256 校验的 zip 临时文件
   * @param version   目标版本
   * @returns 安装后的入口 exe 路径；失败返回 null（半成品已清理）
   */
  installZip(sourceZip: string, version: string): string | null {
    let safeVersion: string | null = null;
    try {
      safeVersion = semver.valid(version);
    } catch {
      return null;
    }
    if (!safeVersion) {
      return null;
    }

    const targetDir = join(this.payloadRoot, safeVersion);
    const partialDir = `${targetDir}.partial`;
    const target = join(targetDir, PAYLOAD_EXE_NAME);

    try {
      this.ensureRoot();
      // 清掉上次失败留下的半成品
      rmSync(partialDir, { recursive: true, force: true });
      mkdirSync(partialDir, { recursive: true });

      extractZip(sourceZip, { destDir: partialDir, maxFileBytes: 512_000_000 });

      // 入口 exe 必须存在且是合法 PE（zip 里缺 wanyaAuto.exe 视为坏包）
      const partialExe = join(partialDir, PAYLOAD_EXE_NAME);
      if (!existsSync(partialExe) || !isPortableExecutable(partialExe)) {
        throw new Error("zip 载荷缺少合法入口 exe");
      }

      // 旧版本目录若还在（重装同版本场景）先删掉，再原子改名顶上
      if (existsSync(targetDir)) {
        rmSync(targetDir, { recursive: true, force: true });
      }
      renameSync(partialDir, targetDir);
    } catch {
      try {
        rmSync(partialDir, { recursive: true, force: true });
      } catch {
        // 清理失败不影响返回结果
      }
      return null;
    }

    return this.isInstalled(safeVersion) ? target : null;
  }

  /**
   * 切换启用版本（写 active.json）。
   *
   * 先写临时文件再 rename，避免写入过程中断电导致 active.json 变成半截 JSON
   * ——那会让程序下次启动无法判断该加载哪个载荷。
   *
   * @returns true 表示切换成功
   */
  activate(version: string, exePath: string): boolean {
    try {
      const current = this.readActive();
      const record: ActiveRecord = {
        version,
        exePath,
        activatedAt: new Date().toISOString(),
        previousVersion: current?.version,
        previousExePath: current?.exePath,
      };
      const tempFile = `${this.activeFile}.tmp`;
      writeFileSync(tempFile, JSON.stringify(record, null, 2), "utf8");
      if (existsSync(this.activeFile)) {
        rmSync(this.activeFile, { force: true });
      }
      renameSync(tempFile, this.activeFile);
      return true;
    } catch {
      return false;
    }
  }

  /** 列出所有已完整安装的版本 */
  listInstalled(): string[] {
    try {
      if (!existsSync(this.payloadRoot)) {
        return [];
      }
      return readdirSync(this.payloadRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .filter((name) => semver.valid(name) !== null)
        .filter((name) => this.isInstalled(name));
    } catch {
      return [];
    }
  }

  /**
   * 清理旧载荷，只保留当前版本与上一版本。
   *
   * 为什么保留上一版：新版本若启动即崩（例如漏打包了 adb），
   * 用户可以靠回滚自救。保留一份的成本约 120MB，
   * 远低于「更新后完全无法使用」的代价。
   *
   * @returns 被删除的版本列表
   */
  cleanupOld(): string[] {
    const record = this.readActive();
    const keep = new Set<string>();
    if (record?.version) {
      keep.add(record.version);
    }
    if (record?.previousVersion && semver.valid(record.previousVersion)) {
      keep.add(record.previousVersion);
    }
    if (keep.size === 0) {
      keep.add(this.builtinVersion);
    }

    const removed: string[] = [];
    for (const version of this.listInstalled()) {
      if (keep.has(version)) {
        continue;
      }
      try {
        rmSync(join(this.payloadRoot, version), { recursive: true, force: true });
        removed.push(version);
      } catch {
        // 删除失败（如文件被占用）不阻塞启动，下次再清
      }
    }
    return removed;
  }

  /** 载荷目录总占用（字节），供界面展示 */
  totalSize(): number {
    try {
      let total = 0;
      for (const version of this.listInstalled()) {
        // 新格式是多文件目录、旧格式是单 exe，统一递归统计
        total += dirSize(join(this.payloadRoot, semver.valid(version) ?? version));
      }
      return total;
    } catch {
      return 0;
    }
  }
}

/** 递归目录体积（zip-dir 载荷是多文件目录） */
function dirSize(root: string): number {
  let sum = 0;
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const child = join(root, entry.name);
      if (entry.isDirectory()) {
        sum += dirSize(child);
      } else {
        sum += statSync(child).size;
      }
    }
  } catch {
    // 目录不存在/无权限时按 0 计
  }
  return sum;
}

/**
 * 判断两个路径是否指向同一个文件。
 *
 * Windows 路径大小写不敏感，且同一文件可能有短路径与长路径两种写法，
 * 因此统一转小写并归一化分隔符后比较。
 */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => p.replace(/\//g, "\\").toLowerCase();
  return norm(a) === norm(b);
}
