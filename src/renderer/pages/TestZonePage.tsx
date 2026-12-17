/**
 * 配置专区。
 *
 * ══ 结构（按用户明确要求）══
 *
 * 用户原话：「直接做一整块的白色背景，然后整个专区的内容就在背景区域进行滚动，
 *           不要弄这种鼠标悬停上去的效果」。
 *
 * 因此这一页只有一个纯白面板（.panel），所有区块在面板内部滚动，
 * 不再使用多张各自带背景的悬浮卡片。
 *
 * ══ 内容（三件「出问题时来调」的事）══
 *
 * 1. 手机连接状态：设备型号、分辨率、前台应用、真实故障提示
 * 2. 大模型配置：用自己的 token 驱动 AI 判断未知弹窗
 * 3. 检测更新：手动触发版本检查
 *
 * ══ 刻意不做的事 ══
 *
 * 不再渲染教程类提示（「打开开发者选项」「开启 USB 调试」等）。
 * 用户指出：「教程不是在文档里说过了吗，这里再写就重复了」。
 * 那些步骤统一放在文档专区，本页只显示当前环境的真实问题。
 */

import { useCallback, useEffect, useState } from "react";
import type { AppRuntimeInfo } from "../../shared/types";
import { DebugPanel } from "../components/DebugPanel";
import { DeviceCard } from "../components/DeviceCard";
import { EnvPanel } from "../components/EnvPanel";
import type { UseDiagnosticsResult } from "../hooks/useDiagnostics";
import type { UseUpdateResult } from "../hooks/useUpdate";

interface TestZonePageProps {
  /** 诊断数据与操作 */
  diagnostics: UseDiagnosticsResult;
  /** 运行环境信息 */
  appInfo: AppRuntimeInfo | null;
  /** 更新状态与操作 */
  update: UseUpdateResult;
  /** 返回上一页 */
  onBack: () => void;
}

/** 大模型服务商预设。选一个即自动填好 baseURL 与默认模型 */
const PROVIDER_PRESETS = [
  { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  },
  {
    id: "moonshot",
    label: "Kimi / 月之暗面",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "moonshot-v1-8k",
  },
  {
    id: "dashscope",
    label: "通义千问",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
  },
  {
    id: "zhipu",
    label: "智谱 GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-flash",
  },
  { id: "custom", label: "自定义 / 第三方中转", baseUrl: "", model: "" },
] as const;

/**
 * AI 配置结构。
 *
 * `apiKey` 在界面上是「只写不读」的：主进程从不回传明文密钥，
 * 所以这里初始值永远是空字符串。用户不填表示沿用已保存的密钥。
 */
interface AiConfig {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
}

/** 主进程返回的脱敏配置 */
interface StoredAiConfig {
  configured: boolean;
  provider: string;
  baseUrl: string;
  model: string;
}

/** 渲染配置专区 */
export function TestZonePage({
  diagnostics,
  appInfo,
  update,
  onBack,
}: TestZonePageProps): React.JSX.Element {
  const { report, busy, restartAdb, refresh } = diagnostics;
  const isDev = appInfo?.isDev ?? false;

  /* ------------------------------ 设备 ------------------------------ */

  const primaryDevice =
    report?.devices.find((item) => item.state === "device") ?? report?.devices[0] ?? null;

  // 连接徽标只留在这一处。未授权和掉线不能再显示成「已连接」
  let connectionBadge = { label: "未连接", badge: "badge--neutral" };
  if (primaryDevice?.state === "device") {
    connectionBadge = { label: "已连接", badge: "badge--success" };
  } else if (primaryDevice?.state === "unauthorized") {
    connectionBadge = { label: "未授权", badge: "badge--warning" };
  } else if (primaryDevice) {
    connectionBadge = { label: "连接异常", badge: "badge--warning" };
  }

  /* ---------------------------- 大模型配置 ---------------------------- */

  const [ai, setAi] = useState<AiConfig>({
    provider: "deepseek",
    baseUrl: "",
    model: "",
    apiKey: "",
  });
  const [aiConfigured, setAiConfigured] = useState(false);
  const [saveTip, setSaveTip] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [showKey, setShowKey] = useState(false);

  /** 挂载时读取已保存的配置（只取脱敏信息，密钥不回显） */
  useEffect(() => {
    void window.wanya.ai
      .getConfig()
      .then((stored: StoredAiConfig) => {
        setAiConfigured(stored.configured);
        setAi((prev) => ({
          ...prev,
          provider: stored.provider || prev.provider,
          baseUrl: stored.baseUrl,
          model: stored.model,
          apiKey: "",
        }));
      })
      .catch(() => {
        // 读取失败不影响手动填写
      });
  }, []);

  /** 切换服务商时自动带出 baseURL 与默认模型 */
  const handleProviderChange = useCallback((providerId: string) => {
    const preset = PROVIDER_PRESETS.find((p) => p.id === providerId);
    setAi((prev) => ({
      ...prev,
      provider: providerId,
      baseUrl: preset && preset.id !== "custom" ? preset.baseUrl : prev.baseUrl,
      model: preset && preset.id !== "custom" ? preset.model : prev.model,
    }));
    setTestResult(null);
  }, []);

  /**
   * 保存配置到主进程。
   *
   * 密钥交给主进程用 DPAPI 加密落盘，自动化流程才能真正读到它。
   * 存在渲染层 localStorage 里的密钥主进程读不到，等于配了也没用。
   */
  const handleSaveAi = useCallback(async () => {
    try {
      const result = await window.wanya.ai.saveConfig({
        provider: ai.provider,
        baseUrl: ai.baseUrl,
        model: ai.model,
        apiKey: ai.apiKey,
      });
      if (!result.ok) {
        setTestResult({ ok: false, message: result.reason ?? "保存失败" });
        return;
      }
      setAiConfigured(true);
      setSaveTip(true);
      window.setTimeout(() => setSaveTip(false), 2000);
      // 保存后清空密钥输入框，避免明文长期停留在界面上
      setAi((prev) => ({ ...prev, apiKey: "" }));
    } catch (error) {
      setTestResult({
        ok: false,
        message: error instanceof Error ? error.message : "保存失败",
      });
    }
  }, [ai]);

  /**
   * 测试连通性。请求在主进程发出，避免 CORS 与密钥外泄。
   * 密钥框为空时把空字符串传过去，主进程会改用已保存的密钥。
   */
  const handleTestAi = useCallback(async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await window.wanya.ai.testConnection({
        baseUrl: ai.baseUrl,
        model: ai.model,
        apiKey: ai.apiKey,
      });
      setTestResult(result);
    } catch (error) {
      setTestResult({
        ok: false,
        message: error instanceof Error ? error.message : "测试失败",
      });
    } finally {
      setTesting(false);
    }
  }, [ai]);

  /* ---------------------------- 检测更新 ---------------------------- */

  const [checking, setChecking] = useState(false);
  const [checkMsg, setCheckMsg] = useState<string | null>(null);

  const handleCheckUpdate = useCallback(async () => {
    setChecking(true);
    setCheckMsg(null);
    try {
      const result = await window.wanya.update.check();
      setCheckMsg(
        result.hasUpdate ? "发现新版本，正在准备更新…" : "已是最新版本，无需更新。",
      );
    } catch (error) {
      setCheckMsg(
        error instanceof Error ? `检查失败：${error.message}` : "检查失败，请稍后重试。",
      );
    } finally {
      setChecking(false);
    }
  }, []);

  /* --------------------------- 运行信息 --------------------------- */

  const [copied, setCopied] = useState(false);

  const handleCopyRuntimeInfo = useCallback(async () => {
    if (!appInfo) {
      return;
    }
    const text = [
      `版本: ${appInfo.version}`,
      `Electron: ${appInfo.electronVersion}`,
      `平台: ${appInfo.platform} / ${appInfo.arch}`,
      `adb 端口: ${appInfo.adbPort}`,
      `adb 路径: ${appInfo.adbPath}`,
      `数据目录: ${appInfo.userDataPath}`,
      `设备数: ${report?.devices.length ?? 0}`,
    ].join("\n");

    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // 剪贴板不可用时不做处理
    }
  }, [appInfo, report]);

  const handleOpenLogs = useCallback(async () => {
    try {
      await window.wanya.shell.openLogDir();
    } catch {
      // 打开失败时用户仍可复制信息
    }
  }, []);

  return (
    <div className="page page-enter">
      <div className="panel">
        <div className="panel-head">
          <button type="button" className="back-link" onClick={onBack}>
            <span aria-hidden="true">←</span>
            返回首页
          </button>
        </div>

        <div className="panel-body">
          {/* ==================== 1. 手机连接状态 ==================== */}

          <section className="panel-section">
            <h3 className="panel-section-title">
              <span>手机连接状态</span>
              <span className={`badge ${connectionBadge.badge}`}>{connectionBadge.label}</span>
            </h3>

            {primaryDevice ? (
              <DeviceCard device={primaryDevice} busy={busy} onRestartAdb={restartAdb} />
            ) : (
              <div className="empty-state">
                <div className="empty-icon" aria-hidden="true">
                  📱
                </div>
                <p className="empty-title">还没有连接手机</p>
                <p className="empty-desc">
                  插上数据线并允许 USB 调试后，点下方按钮重新检测。具体步骤见「文档」专区。
                </p>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => void refresh(true)}
                  disabled={busy}
                >
                  {busy ? "检测中…" : "重新检测"}
                </button>
              </div>
            )}

            {/**
             * 检测失败时的错误显示。
             *
             * ══ 这是修掉的一个真实缺陷 ══
             * hooks 里一直有 error 状态，但从未被任何组件渲染。
             * 于是用户插上手机点「重新检测」→ 检测出错 → 界面毫无变化
             * → 用户以为「点了没反应」。现在把错误明确展示出来。
             */}
            {diagnostics.error && (
              <div className="hint hint--error" style={{ marginTop: 0 }} role="alert">
                <span className="hint-icon" aria-hidden="true">
                  ×
                </span>
                <div className="hint-content">
                  <p className="hint-title">检测失败</p>
                  <p className="hint-detail selectable">{diagnostics.error}</p>
                </div>
              </div>
            )}

            {/* 检测完成但没设备时也给一条明确反馈，避免「界面没变化」的错觉 */}
            {!busy && !diagnostics.error && !primaryDevice && (
              <p className="text-xs text-faint" style={{ margin: 0 }}>
                已检测完成，但没有发现已授权的设备。若手机已插线，请检查是否漏了授权弹窗。
              </p>
            )}
          </section>

          {/* ==================== 2. 大模型配置 ==================== */}

          <section className="panel-section">
            <h3 className="panel-section-title">
              <span>大模型配置</span>
              <span className={`badge ${aiConfigured ? "badge--success" : "badge--neutral"}`}>
                {aiConfigured ? "已配置" : "未配置"}
              </span>
            </h3>

            <p className="text-sm text-muted" style={{ margin: 0 }}>
              自动化进行中时，程序会调用你配置的大模型判断该点哪里，此行为会消耗一定的 Token。
              <strong>程序不内置任何密钥</strong>。
            </p>

            <div className="field-row">
              <label className="field-label" htmlFor="ai-provider">
                服务商
              </label>
              <select
                id="ai-provider"
                className="field-input"
                value={ai.provider}
                onChange={(event) => handleProviderChange(event.target.value)}
              >
                {PROVIDER_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>

            {ai.provider !== "custom" && (
              <div className="field-row field-row--note">
                <span className="field-label">调用模型</span>
                <div className="field-stack">
                  <p className="field-fixed">{ai.model.trim() || "未设置"}</p>
                  <p className="field-note">
                    选官方服务商时自动使用这一项，不用手填。要换成别的模型，打开下面的高级设置。
                  </p>
                </div>
              </div>
            )}

            <div className="field-row">
              <label className="field-label" htmlFor="ai-key">
                密钥
              </label>
              <div className="field-inline">
                <input
                  id="ai-key"
                  className="field-input selectable"
                  type={showKey ? "text" : "password"}
                  placeholder={
                    aiConfigured ? "已保存，留空则沿用" : "粘贴你的 API Key，例如 sk-..."
                  }
                  value={ai.apiKey}
                  onChange={(event) => {
                    setAi((prev) => ({ ...prev, apiKey: event.target.value }));
                    setTestResult(null);
                  }}
                />
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => setShowKey((v) => !v)}
                  aria-label={showKey ? "隐藏密钥" : "显示密钥"}
                >
                  {showKey ? "隐藏" : "显示"}
                </button>
              </div>
            </div>

            {/**
             * 高级设置：接口地址与模型名，默认折叠。
             * 这两项已由服务商预设填好，只有用第三方中转才需要改。
             */}
            <details className="field-advanced">
              <summary>高级设置（接口地址 / 模型名）</summary>

              <div className="field-row" style={{ marginTop: "var(--space-3)" }}>
                <label className="field-label" htmlFor="ai-baseurl">
                  接口地址
                </label>
                <input
                  id="ai-baseurl"
                  className="field-input selectable"
                  type="text"
                  placeholder="https://api.openai.com/v1"
                  value={ai.baseUrl}
                  onChange={(event) => {
                    setAi((prev) => ({ ...prev, baseUrl: event.target.value }));
                    setTestResult(null);
                  }}
                />
              </div>

              <div className="field-row">
                <label className="field-label" htmlFor="ai-model">
                  模型名称
                </label>
                <input
                  id="ai-model"
                  className="field-input selectable"
                  type="text"
                  placeholder="gpt-4o-mini"
                  value={ai.model}
                  onChange={(event) => {
                    setAi((prev) => ({ ...prev, model: event.target.value }));
                    setTestResult(null);
                  }}
                />
              </div>
            </details>

            <div className="row row--wrap">
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={() => void handleSaveAi()}
                disabled={ai.apiKey.trim() === "" && !aiConfigured}
              >
                {saveTip ? "已保存" : "保存配置"}
              </button>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => void handleTestAi()}
                disabled={(ai.apiKey.trim() === "" && !aiConfigured) || testing}
              >
                {testing ? "测试中…" : "测试连通性"}
              </button>
            </div>

            {testResult && (
              <div
                className={`hint ${testResult.ok ? "hint--success" : "hint--error"}`}
                style={{ marginTop: 0 }}
                role="status"
                aria-live="polite"
              >
                <span className="hint-icon" aria-hidden="true">
                  {testResult.ok ? "✓" : "×"}
                </span>
                <div className="hint-content">
                  <p className="hint-title">{testResult.ok ? "连接成功" : "连接失败"}</p>
                  <p className="hint-detail selectable">{testResult.message}</p>
                </div>
              </div>
            )}

            <p className="text-xs text-faint" style={{ margin: 0 }}>
              密钥仅保存在本机，不会上传到任何服务器。日志中也会自动脱敏。
            </p>
          </section>

          {/* ==================== 3. 检测更新 ==================== */}

          <section className="panel-section">
            <h3 className="panel-section-title">
              <span>版本更新</span>
              <span className="badge badge--neutral">当前 {appInfo?.version ?? "—"}</span>
            </h3>

            <p className="text-sm text-muted" style={{ margin: 0 }}>
              程序启动时会自动检查更新；你也可以手动检查一次。
            </p>

            <div className="row row--wrap">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => void handleCheckUpdate()}
                disabled={checking}
              >
                {checking ? "检查中…" : "检查更新"}
              </button>

              {update.state?.phase === "failed" && update.state.fallbackUrl && (
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => void update.openFallback()}
                >
                  手动下载最新版本
                </button>
              )}
            </div>

            {checkMsg && (
              <p className="text-sm" style={{ margin: 0 }}>
                {checkMsg}
              </p>
            )}
          </section>

          {/* ==================== 4. 运行信息 ==================== */}

          <section className="panel-section">
            <h3 className="panel-section-title">
              <span>运行信息</span>
              <span className="row" style={{ gap: "var(--space-2)" }}>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => void handleCopyRuntimeInfo()}
                >
                  {copied ? "已复制" : "复制信息"}
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => void handleOpenLogs()}
                >
                  打开日志
                </button>
              </span>
            </h3>

            <div className="meta-list">
              <div className="meta-row">
                <span className="meta-key">程序版本</span>
                <span className="meta-value">{appInfo?.version ?? "—"}</span>
              </div>
              <div className="meta-row">
                <span className="meta-key">系统</span>
                <span className="meta-value">
                  {appInfo?.platform ?? "—"} / {appInfo?.arch ?? "—"}
                </span>
              </div>
              <div className="meta-row">
                <span className="meta-key">识别设备数</span>
                <span className="meta-value">{report?.devices.length ?? 0}</span>
              </div>
            </div>
          </section>

          {/* ==================== 5. 开发态专属调试 ==================== */}

          {/**
           * 只在开发态渲染。
           * 判断依据是运行时 appInfo.isDev，打包后自动为 false，
           * 上线版无需单独维护一套代码。
           */}
          {isDev && (
            <>
              <section className="panel-section">
                <EnvPanel
                  info={appInfo}
                  onOpenUserData={() => {
                    void window.wanya.shell.openUserData();
                  }}
                />
              </section>

              <section className="panel-section">
                <DebugPanel />
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
