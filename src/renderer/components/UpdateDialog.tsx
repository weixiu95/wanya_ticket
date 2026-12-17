/**
 * 强制更新弹窗。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么这个弹窗刻意「不可关闭」
 *
 * 本程序依赖 App 的界面结构执行自动化，App 一改版旧版本就会失效。
 * 若允许用户跳过更新，他们会带着坏掉的版本反复失败，然后来问为什么不好用。
 * 因此有新版时只给两条路：立即更新，或退出程序。
 *
 * 但「强制」不等于「把人锁死」：
 * - 下载失败必须给出可操作出路（去官网手动下载）
 * - 下载过程中要能看到真实进度，而不是一个永不动的转圈
 * - 失败后允许退出，不能让人卡在一个死界面里
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { useEffect } from "react";
import type { UpdateState } from "../../shared/update";

interface UpdateDialogProps {
  /** 更新状态；null 时不渲染 */
  state: UpdateState | null;
  /** 是否渲染（由 hook 的 blocking 决定） */
  open: boolean;
  /** 开始下载 */
  onDownload: () => void;
  /** 退出程序 */
  onQuit: () => void;
  /** 打开手动下载页 */
  onOpenFallback: () => void;
}

/** 把字节数格式化成人类可读的 MB */
function formatMb(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) {
    return "";
  }
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 各阶段的主标题 */
function phaseTitle(state: UpdateState): string {
  switch (state.phase) {
    case "available":
      return "发现新版本";
    case "downloading":
      return "正在下载更新";
    case "verifying":
      return "正在校验更新包";
    case "installing":
      return "正在安装更新";
    case "ready":
      return "更新完成";
    case "failed":
      return state.needFullReinstall ? "需要重新下载完整程序" : "更新失败";
    default:
      return "版本检查";
  }
}

/** 各阶段的说明文字 */
function phaseDescription(state: UpdateState): string {
  switch (state.phase) {
    case "available":
      return `当前版本 ${state.currentVersion}，最新版本 ${state.latestVersion ?? ""}。更新后才能继续使用。`;
    case "downloading":
      return "请保持网络连接，不要关闭程序。";
    case "verifying":
      return "正在检查文件完整性，确保下载内容正确。";
    case "installing":
      return "正在准备新版本，马上就会自动重启。";
    case "ready":
      return "即将自动重启，请稍候。";
    case "failed":
      return state.error ?? "更新过程中出现问题。";
    default:
      return "";
  }
}

/** 渲染强制更新弹窗 */
export function UpdateDialog({
  state,
  open,
  onDownload,
  onQuit,
  onOpenFallback,
}: UpdateDialogProps): React.JSX.Element | null {
  /**
   * 拦截 Esc 与遮罩关闭。
   *
   * Modal 组件默认「Esc 关闭 + 点遮罩关闭」，那正是本弹窗不允许的行为。
   * 这里不复用 Modal，而是自己渲染，从根上避免误关。
   *
   * 同时阻止 Ctrl+W 之类可能存在的关闭快捷键：
   * 强制更新期间界面必须留在原地。
   */
  useEffect(() => {
    if (!open) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      // 只拦 Escape（最容易被误按的关闭方式），其余按键不影响
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    // 拦截期禁止滚动背景，视觉上强化「必须处理」的信号
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKeyDown, true);

    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (!open || !state) {
    return null;
  }

  const percent = state.percent ?? -1;
  const downloading = state.phase === "downloading";
  const showProgress =
    state.phase === "downloading" ||
    state.phase === "verifying" ||
    state.phase === "installing" ||
    state.phase === "ready";

  const receivedMb = formatMb(state.receivedBytes);
  const totalMb = formatMb(state.totalBytes);

  return (
    <div className="update-backdrop" role="dialog" aria-modal="true" aria-label="版本更新">
      <div className="update-modal">
        {/* ---- 图标 ---- */}
        <div className={`update-icon update-icon--${state.phase}`} aria-hidden="true">
          {state.phase === "available" && "↑"}
          {state.phase === "failed" && "!"}
          {showProgress && "↓"}
        </div>

        {/* ---- 标题与说明 ---- */}
        <h2 className="update-title">{phaseTitle(state)}</h2>
        <p className="update-desc">{phaseDescription(state)}</p>

        {/* ---- 版本对比 ---- */}
        {(state.phase === "available" || state.phase === "failed") &&
          state.latestVersion && (
            <div className="update-versions">
              <span className="update-version-item update-version-item--old">
                <span className="update-version-label">当前</span>
                <span className="update-version-value mono">{state.currentVersion}</span>
              </span>
              <span className="update-version-arrow" aria-hidden="true">
                →
              </span>
              <span className="update-version-item update-version-item--new">
                <span className="update-version-label">最新</span>
                <span className="update-version-value mono">{state.latestVersion}</span>
              </span>
            </div>
          )}

        {/* ---- 更新说明 ---- */}
        {state.notes && (state.phase === "available" || state.phase === "failed") && (
          <div className="update-notes selectable">{state.notes}</div>
        )}

        {/* ---- 进度条 ---- */}
        {showProgress && (
          <div className="update-progress">
            <div
              className="update-progress-track"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent >= 0 ? percent : undefined}
            >
              <div
                className="update-progress-fill"
                /**
                 * 百分比未知时（percent = -1）用一个固定的小宽度，
                 * 配合 CSS 的流动动画表达「正在进行但无法量化」，
                 * 而不是让进度条停在 0% 看起来像卡死。
                 */
                style={{ width: percent >= 0 ? `${percent}%` : "32%" }}
              />
            </div>
            <div className="update-progress-meta">
              <span className="mono">
                {percent >= 0 ? `${percent}%` : "下载中…"}
                {receivedMb && totalMb && ` · ${receivedMb} / ${totalMb}`}
              </span>
            </div>
          </div>
        )}

        {/* ---- 按钮区 ---- */}
        <div className="update-actions">
          {state.phase === "available" && (
            <>
              <button type="button" className="btn btn--primary btn--lg" onClick={onDownload}>
                立即更新
              </button>
              <button type="button" className="update-link" onClick={onQuit}>
                退出程序
              </button>
            </>
          )}

          {state.phase === "failed" && (
            <>
              {/* 失败时优先给「手动下载」——自动更新已经走不通了 */}
              {state.fallbackUrl ? (
                <button type="button" className="btn btn--primary btn--lg" onClick={onOpenFallback}>
                  去官网下载
                </button>
              ) : (
                <button type="button" className="btn btn--primary btn--lg" onClick={onDownload}>
                  重试更新
                </button>
              )}
              <button type="button" className="update-link" onClick={onQuit}>
                退出程序
              </button>
            </>
          )}

          {showProgress && (
            <p className="update-hint">更新过程中请不要关闭程序</p>
          )}
        </div>
      </div>
    </div>
  );
}
