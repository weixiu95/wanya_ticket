/**
 * 设备调试面板。
 *
 * 用途：验证「程序是否真的看得懂手机屏幕」。
 * 这是开发期与用户排障的核心工具——
 * 用户反馈「点了没反应」时，让他截个图 + dump 一下，就能立刻判断
 * 是选择器失效、还是页面结构变了、还是广告页挡住了。
 *
 * 对小白用户来说，这两个按钮也是信心来源：看到自己的手机屏幕出现在电脑上，
 * 才会相信程序真的在工作。
 */

import { useState } from "react";
import type { ScreenshotResult, UiDumpResult } from "../../shared/api";

/** 统一提取 IPC 错误文案 */
function toMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
      .replace(/^Error invoking remote method '[^']+':\s*/, "")
      .replace(/^Error:\s*/, "");
  }
  return String(error);
}

/** 渲染调试面板 */
export function DebugPanel(): React.JSX.Element {
  const [screenshot, setScreenshot] = useState<ScreenshotResult | null>(null);
  const [dump, setDump] = useState<UiDumpResult | null>(null);
  const [busy, setBusy] = useState<"shot" | "dump" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [serial, setSerial] = useState("");

  /**
   * 抓取当前连接的设备序列号。
   * 单独查询而不是依赖父组件传入，是为了让本组件在页面任意位置都能独立使用。
   */
  const resolveSerial = async (): Promise<string> => {
    if (serial) {
      return serial;
    }
    const report = await window.wanya.device.diagnose();
    const device = report.devices.find((item) => item.state === "device");
    if (!device) {
      throw new Error("没有已连接的手机，请先完成连接");
    }
    setSerial(device.serial);
    return device.serial;
  };

  /** 抓取截图 */
  const handleScreenshot = async (): Promise<void> => {
    setBusy("shot");
    setError(null);
    try {
      const target = await resolveSerial();
      const result = await window.wanya.device.screenshot(target);
      setScreenshot(result);
    } catch (err) {
      setError(toMessage(err));
    } finally {
      setBusy(null);
    }
  };

  /** 抓取 UI 树 */
  const handleDump = async (): Promise<void> => {
    setBusy("dump");
    setError(null);
    try {
      const target = await resolveSerial();
      const result = await window.wanya.device.dumpUi(target);
      setDump(result);
    } catch (err) {
      // dump 失败最常见的原因是页面在播放受保护的广告内容，这里给出可读解释
      setError(`${toMessage(err)}\n\n如果手机正在播放广告视频，属于正常现象，等广告结束再试。`);
    } finally {
      setBusy(null);
    }
  };

  // 计算裁剪效果，直观展示「原始节点 → 保留节点」
  const compressionRatio =
    dump && dump.rawNodeCount > 0
      ? `${Math.round((dump.nodes.length / dump.rawNodeCount) * 100)}%`
      : null;

  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">设备调试</h3>
        <div className="row">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={handleScreenshot}
            disabled={busy !== null}
          >
            {busy === "shot" ? "截图中…" : "抓取截图"}
          </button>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={handleDump}
            disabled={busy !== null}
          >
            {busy === "dump" ? "读取中…" : "读取界面节点"}
          </button>
        </div>
      </div>

      <div className="card-body">
        {error && (
          <p
            className="text-sm selectable"
            style={{ color: "var(--color-danger)", whiteSpace: "pre-wrap", marginTop: 0 }}
          >
            {error}
          </p>
        )}

        {/* 截图预览 */}
        {screenshot ? (
          <div className="stack">
            <div className="row row--between">
              <span className="text-sm text-muted">
                截图 {screenshot.width} × {screenshot.height}
              </span>
              <span className="text-xs text-faint">耗时 {screenshot.tookMs} ms</span>
            </div>
            <div className="screenshot-frame">
              <img
                className="screenshot-image"
                src={screenshot.dataUrl}
                alt="手机当前屏幕截图"
              />
            </div>
          </div>
        ) : (
          !error && (
            <p className="text-sm text-muted mb-0">
              点击「抓取截图」可以查看手机当前画面，用来确认程序是否连上了手机。
            </p>
          )
        )}

        {/* UI 树摘要 */}
        {dump && (
          <div className="stack" style={{ marginTop: screenshot ? "var(--space-4)" : 0 }}>
            <div className="row row--between">
              <span className="text-sm text-muted">
                可交互节点 {dump.nodes.length} 个
                {compressionRatio && ` · 已压缩到原始的 ${compressionRatio}`}
              </span>
              <span className="text-xs text-faint">耗时 {dump.tookMs} ms</span>
            </div>

            {/* WebView 型页面必须提示，因为这意味着后续只能靠视觉兜底 */}
            {dump.isWebViewHeavy && (
              <p className="text-sm" style={{ color: "var(--color-warning)", margin: 0 }}>
                当前页面是网页型界面，能读取到的节点很少，后续操作会自动改用截图识别。
              </p>
            )}

            <p className="text-xs text-faint mb-0">
              当前前台应用：
              <span className="mono selectable">{dump.packageName || "未知"}</span>
            </p>

            {/* 列出前若干节点，便于开发期核对选择器 */}
            {dump.nodes.length > 0 && (
              <div
                className="mono text-xs selectable"
                style={{
                  background: "var(--bg-inset)",
                  borderRadius: "var(--radius-sm)",
                  padding: "var(--space-3)",
                  maxHeight: 220,
                  overflowY: "auto",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-all",
                }}
              >
                {dump.nodes
                  .slice(0, 30)
                  .map((node) => {
                    const label = [node.text, node.desc].filter(Boolean).join(" / ");
                    return `[${node.index}] ${node.className.split(".").pop()} | ${label || "(无标签)"}${
                      node.resourceId ? ` | ${node.resourceId}` : ""
                    } | ${node.clickable ? "可点" : "不可点"}`;
                  })
                  .join("\n")}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
