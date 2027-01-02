/**
 * 更新协议：版本清单与校验。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么需要「引导壳 + 载荷分离」
 *
 * 直接替换正在运行的 exe 会失败：Windows 对已加载的可执行文件加了写锁，
 * 复制过去会报 EBUSY。这也是为什么很多程序更新时必须先关闭自身。
 *
 * 分离方案：
 *   wanyaAuto.exe          ← 引导壳，体积小、极少变更，用户双击的就是它
 *   payload/<version>/...  ← 真正的主程序，可随时被替换或新增版本
 *
 * 引导壳启动时只做三件事：校验版本、必要时下载新载荷、启动载荷。
 * 因为壳本身几乎不变，所以「替换载荷」永远不会被文件锁挡住。
 * ═══════════════════════════════════════════════════════════════════════════
 */

import semver from "semver";

/**
 * 载荷形态（2027-01-02 启动慢优化）：
 *   exe     —— 旧格式：载荷本身是 portable exe，拉起后会二次自解压（慢）
 *   zip-dir —— 新格式：win-unpacked 目录打成的 zip，客户端解压后
 *               直接运行目录里的原生 exe，没有二次解压
 * 未声明按 exe 处理（兼容旧清单）。
 */
export type PayloadFormat = "exe" | "zip-dir";

/**
 * 远程版本清单（latest.json）。
 *
 * 由发布脚本 `scripts/make-manifest.mjs` 生成并上传到固定 URL。
 * 所有字段都不可信——必须完整校验后才使用，否则一个被篡改的清单
 * 就能让程序去下载任意文件。
 */
export interface UpdateManifest {
  /** 最新载荷版本号，形如 1.0.2 */
  version: string;
  /** 载荷形态；缺省 = "exe"（旧 portable 载荷，兼容老清单） */
  format?: PayloadFormat;
  /** 载荷 zip 的直链 */
  url: string;
  /**
   * 载荷备用下载地址（按优先级排序，主 url 失败后依次尝试）。
   *
   * 用途：国内直连 GitHub Release 大文件经常断流，发布脚本会把
   * Cloudflare R2 等国内可达的镜像放在最前面。每个地址都必须
   * 指向同一份文件——sha256 校验对所有源统一生效，镜像被篡改也装不上。
   */
  mirrors?: string[];
  /** 载荷 zip 的 SHA-256（小写十六进制），下载后必须逐字节校验 */
  sha256: string;
  /** 载荷 zip 体积（字节），用于进度显示与下载前预估 */
  size?: number;
  /** 更新说明，展示在强制更新弹窗里 */
  notes?: string;
  /**
   * 是否强制更新。
   *
   * 本项目的产品决策是「强制」，即忽略此字段一律按强制处理；
   * 保留该字段是为了将来允许「可选更新」（例如仅修 UI 的补丁）。
   */
  force?: boolean;
  /** 发布时间（ISO 8601），用于展示与灰度判断 */
  publishedAt?: string;
  /** 下载失败时引导用户手动下载的地址（通常是 GitHub Releases 页） */
  fallbackUrl?: string;
  /**
   * 运行本载荷所需的最低引导壳版本。
   *
   * 若用户手上的壳太旧、无法理解新载荷的启动参数，就必须提示用户
   * 去官网重新下载完整程序，而不是下载一个跑不起来的载荷。
   */
  minShellVersion?: string;
}

/** 校验失败的具名原因，便于界面给出精确提示 */
export type ManifestError =
  | "not-object"
  | "missing-version"
  | "invalid-version"
  | "missing-url"
  | "invalid-url"
  | "missing-sha256"
  | "invalid-sha256";

/** 校验结果 */
export type ManifestResult =
  | { ok: true; manifest: UpdateManifest }
  | { ok: false; error: ManifestError };

/** URL 只允许 http/https，杜绝 file:// 之类把本地文件当更新包的攻击 */
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

/** SHA-256 十六进制固定 64 位 */
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

/**
 * 校验并解析远程清单。
 *
 * 之所以做这么严格的校验：latest.json 来自网络，是可被中间人篡改的输入。
 * 若直接把 `url` 交给下载器、把 `version` 交给路径拼接，
 * 攻击者就能让程序下载任意文件或写到任意目录（路径穿越）。
 *
 * @param raw 解析后的 JSON 对象
 * @returns 校验通过时返回规整后的清单
 */
export function parseManifest(raw: unknown): ManifestResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "not-object" };
  }

  const obj = raw as Record<string, unknown>;

  /* ---- 版本号 ---- */
  const version = obj.version;
  if (typeof version !== "string" || version.trim() === "") {
    return { ok: false, error: "missing-version" };
  }
  // 用 semver 严格校验，顺带保证版本号里不含路径分隔符等危险字符
  const normalizedVersion = version.trim().replace(/^v/i, "");
  if (!semver.valid(normalizedVersion)) {
    return { ok: false, error: "invalid-version" };
  }

  /* ---- 下载地址 ---- */
  const url = obj.url;
  if (typeof url !== "string" || url.trim() === "") {
    return { ok: false, error: "missing-url" };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url.trim());
  } catch {
    return { ok: false, error: "invalid-url" };
  }
  if (!ALLOWED_PROTOCOLS.has(parsedUrl.protocol)) {
    return { ok: false, error: "invalid-url" };
  }

  /* ---- 校验和 ---- */
  const sha256 = obj.sha256;
  if (typeof sha256 !== "string" || sha256.trim() === "") {
    return { ok: false, error: "missing-sha256" };
  }
  const normalizedSha = sha256.trim().toLowerCase();
  if (!SHA256_PATTERN.test(normalizedSha)) {
    return { ok: false, error: "invalid-sha256" };
  }

  /* ---- 可选字段：类型不符就丢弃，而不是让后续代码拿到意外的值 ---- */
  const size = typeof obj.size === "number" && obj.size > 0 ? obj.size : undefined;
  /** 载荷形态：只认 "zip-dir"，其它值（包括伪造）一律回落 exe */
  const format: PayloadFormat | undefined =
    obj.format === "zip-dir" ? "zip-dir" : undefined;
  const notes = typeof obj.notes === "string" ? obj.notes.slice(0, 2_000) : undefined;
  const force = typeof obj.force === "boolean" ? obj.force : undefined;
  const publishedAt =
    typeof obj.publishedAt === "string" ? obj.publishedAt.slice(0, 40) : undefined;
  const minShellVersion =
    typeof obj.minShellVersion === "string" && semver.valid(obj.minShellVersion)
      ? obj.minShellVersion
      : undefined;
  /**
   * fallbackUrl 同样要过协议校验：
   * 它会用 shell.openExternal 在系统浏览器打开，
   * 若允许 file:// 或自定义协议，等于给了清单作者一个本地命令执行入口。
   */
  let fallbackUrl: string | undefined;
  if (typeof obj.fallbackUrl === "string") {
    try {
      const fb = new URL(obj.fallbackUrl.trim());
      if (ALLOWED_PROTOCOLS.has(fb.protocol)) {
        fallbackUrl = fb.toString();
      }
    } catch {
      // 非法地址直接丢弃，不影响更新主流程
    }
  }

  /**
   * mirrors 同样逐个过协议校验，规则与 url 一致：
   * 非法条目直接丢弃（宁可少一个备用源，也不能让 file:// 混进下载器）。
   */
  const mirrors: string[] = [];
  if (Array.isArray(obj.mirrors)) {
    for (const m of obj.mirrors.slice(0, 8)) {
      if (typeof m !== "string") {
        continue;
      }
      try {
        const mu = new URL(m.trim());
        if (ALLOWED_PROTOCOLS.has(mu.protocol)) {
          mirrors.push(mu.toString());
        }
      } catch {
        // 非法地址忽略
      }
    }
  }

  return {
    ok: true,
    manifest: {
      version: normalizedVersion,
      url: parsedUrl.toString(),
      ...(format ? { format } : {}),
      mirrors: mirrors.length > 0 ? mirrors : undefined,
      sha256: normalizedSha,
      size,
      notes,
      force,
      publishedAt,
      minShellVersion,
      fallbackUrl,
    },
  };
}

/**
 * 判断是否需要更新。
 *
 * 用 semver.gt 而不是字符串比较：字符串比较会把 "1.0.10" 判成小于 "1.0.9"，
 * 而这正是最容易在版本号跨十时踩到的坑。
 *
 * @param remote 远程版本
 * @param local 本地版本
 * @returns true 表示远程更新
 */
export function isNewerVersion(remote: string, local: string): boolean {
  const r = semver.valid(semver.coerce(remote));
  const l = semver.valid(semver.coerce(local));
  // 任一版本号无法解析时保守地判定「不更新」，避免把用户推到未知版本
  if (!r || !l) {
    return false;
  }
  return semver.gt(r, l);
}

/**
 * 判断引导壳是否满足载荷的版本要求。
 *
 * @param shellVersion 当前壳版本
 * @param required 载荷要求的最低壳版本；未声明则视为满足
 */
export function isShellCompatible(
  shellVersion: string,
  required: string | undefined,
): boolean {
  if (!required) {
    return true;
  }
  const s = semver.valid(semver.coerce(shellVersion));
  const r = semver.valid(semver.coerce(required));
  if (!s || !r) {
    return true;
  }
  // 壳版本必须是「大于等于」要求值
  return semver.gte(s, r);
}

/* -------------------------------------------------------------------------- */
/*                              更新状态（共享）                                */
/* -------------------------------------------------------------------------- */

/**
 * 载荷版本号的命令行参数前缀。
 *
 * ══ 为什么用命令行参数而不是环境变量 ══
 *
 * 实测踩到的真实失败：用环境变量注入版本号，在 electron-builder 的
 * portable 目标下**完全失效**。
 *
 * 原因：portable exe 是 NSIS 自解压启动器，它先解压到
 * %TEMP%\wanyaAuto-<ver>\ 再拉起真正的应用。这一层启动（ShellExecute 语义）
 * 不会继承父进程的环境变量，于是 WANYA_PAYLOAD_VERSION 直接丢失。
 * 后果是灾难性的——新进程仍认为自己是最初的版本，于是反复触发更新，
 * 真机日志表现为每 18 秒一轮的无限重启。
 *
 * 命令行参数则能可靠穿过 NSIS 自解压（启动器会原样转发参数），
 * 因此改用它传递「我实际是哪个版本」。
 *
 * 用法：--wanya-payload=9.9.9
 */
export const PAYLOAD_VERSION_ARG = "--wanya-payload=";

/**
 * 更新阶段。
 *
 * 定义在 shared 而不是主进程模块里，是因为渲染层也要按它渲染不同界面，
 * 双方必须引用同一份类型，否则字段名一改就会出现「界面上不显示」的静默错误。
 */
export type UpdatePhase =
  /** 正在检查 */
  | "checking"
  /** 已是最新，无需更新 */
  | "up-to-date"
  /** 发现新版本，等待用户确认 */
  | "available"
  /** 下载中 */
  | "downloading"
  /** 校验中 */
  | "verifying"
  /** 安装中 */
  | "installing"
  /** 准备重启 */
  | "ready"
  /** 失败 */
  | "failed"
  /** 未配置更新源（开发态） */
  | "disabled";

/** 推送给界面的更新状态 */
export interface UpdateState {
  /** 当前阶段 */
  phase: UpdatePhase;
  /** 当前版本 */
  currentVersion: string;
  /** 远程最新版本（已发现新版时有值） */
  latestVersion?: string;
  /** 更新说明 */
  notes?: string;
  /** 下载进度 0–100，未知时为 -1 */
  percent?: number;
  /** 已下载字节 */
  receivedBytes?: number;
  /** 总字节 */
  totalBytes?: number;
  /** 失败原因（人话） */
  error?: string;
  /** 手动下载兜底地址 */
  fallbackUrl?: string;
  /**
   * 是否需要用户重新下载完整程序。
   *
   * 壳版本过低无法运行新载荷时置 true——此时自动更新无解，
   * 必须引导用户去官网下新的完整包。
   */
  needFullReinstall?: boolean;
}
