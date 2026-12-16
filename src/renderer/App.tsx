/**
 * 根组件。
 *
 * 页面结构（M1 阶段目标：让用户自己把手机连上）：
 * ┌──────────────────────────────────────────────┐
 * │ 顶部栏：品牌 / 连接状态 / 重新检测            │
 * ├───────────────────────────┬──────────────────┤
 * │ 主区                      │ 侧栏             │
 * │  连接诊断提示（最重要）    │  运行环境        │
 * │  设备状态卡片              │  今日统计        │
 * │  按机型的设置引导          │                  │
 * │  设备调试（截图/节点）     │                  │
 * └───────────────────────────┴──────────────────┘
 *
 * 信息层级的设计原则：把「用户下一步要做什么」放最上面，
 * 把「排障用的技术信息」放最下面，避免小白用户被吓到。
 */

import { useCallback, useEffect, useState } from "react";
import type { AppRuntimeInfo } from "../shared/types";
import { AppHeader } from "./components/AppHeader";
import { DebugPanel } from "./components/DebugPanel";
import { DeviceCard } from "./components/DeviceCard";
import { EnvPanel } from "./components/EnvPanel";
import { HintList } from "./components/HintList";
import { TaskPanel } from "./components/TaskPanel";
import { VendorGuidePanel } from "./components/VendorGuidePanel";
import { useDiagnostics } from "./hooks/useDiagnostics";
import { useTaskRun } from "./hooks/useTaskRun";

/** 根组件 */
export function App(): React.JSX.Element {
  const { report, busy, busyAction, error, refresh, restartAdb, killConflicting, clearError } =
    useDiagnostics();
  const task = useTaskRun();
  const [appInfo, setAppInfo] = useState<AppRuntimeInfo | null>(null);

  // 应用环境信息只需读一次，后续不会变化
  useEffect(() => {
    let cancelled = false;
    void window.wanya
      .getAppInfo()
      .then((info) => {
        if (!cancelled) {
          setAppInfo(info);
        }
      })
      .catch((err: unknown) => {
        // 环境信息读取失败不影响主流程，仅记录
        // eslint-disable-next-line no-console
        console.error("[renderer] 读取环境信息失败", err);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** 打开日志目录，失败时给出提示而不是静默 */
  const handleOpenLogs = useCallback(async (): Promise<void> => {
    try {
      await window.wanya.shell.openLogDir();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[renderer] 打开日志目录失败", err);
    }
  }, []);

  /** 打开用户数据目录 */
  const handleOpenUserData = useCallback(async (): Promise<void> => {
    try {
      await window.wanya.shell.openUserData();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[renderer] 打开数据目录失败", err);
    }
  }, []);

  // 取第一台可用设备用于展示；M1 阶段先支持单设备
  const primaryDevice = report?.devices.find((item) => item.state === "device") ?? report?.devices[0];
  const detectedVendor = primaryDevice?.spec?.vendor ?? null;

  // 任务面板需要的信息：可运行设备序列号、是否就绪、当前前台
  const readyDevice = report?.devices.find((item) => item.state === "device") ?? null;
  const readySerial = readyDevice?.serial ?? null;
  const deviceReady = readyDevice !== null;
  const foregroundPackage = readyDevice?.foregroundPackage ?? null;
  // 选中技能对应的目标包名，用于判断手机是否停在正确的 App
  const selectedSkill = task.skills.find((s) => s.id === task.selectedSkillId) ?? null;
  const targetPackage = selectedSkill?.packageName ?? "";

  // 是否检测到需要处理的冲突进程，决定是否显示处理按钮
  const hasConflict = (report?.conflictingAdbPids.length ?? 0) > 0;

  /**
   * 从通用提示列表中剔除冲突类提示。
   *
   * 原因：冲突提示需要一个「一键关闭」按钮才有可操作性，
   * 因此它由下方独立区块承载。若同时留在列表里，同一问题会出现两次，
   * 反而让用户困惑。数据里仍保留该提示，便于日志与诊断包完整记录。
   */
  const visibleHints = (report?.hints ?? []).filter((hint) => hint.code !== "ADB_CONFLICT");

  return (
    <div className="app-shell">
      <AppHeader
        report={report}
        busy={busy}
        onRefresh={() => {
          clearError();
          void refresh();
        }}
        onOpenLogs={handleOpenLogs}
      />

      <div className="app-body">
        {/* --------------------------------- 主区 --------------------------------- */}
        <main className="app-main">
          {/* 操作错误提示：放在最顶部，用户点完按钮立刻能看到 */}
          {error && (
            <div className="hint hint--error" role="alert">
              <span className="hint-icon" aria-hidden="true">
                ×
              </span>
              <div className="hint-content">
                <p className="hint-title">操作没有成功</p>
                <p className="hint-detail selectable">{error}</p>
              </div>
            </div>
          )}

          {/* 诊断引导：用户下一步该做什么 */}
          {visibleHints.length > 0 && <HintList hints={visibleHints} />}

          {/* 冲突处理：只有真的检测到冲突才出现，避免无谓的按钮干扰 */}
          {hasConflict && (
            <div className="hint hint--warning">
              <span className="hint-icon" aria-hidden="true">
                !
              </span>
              <div className="hint-content">
                <p className="hint-title">
                  检测到 {report?.conflictingAdbPids.length} 个其它 adb 程序占用连接
                </p>
                <p className="hint-detail">
                  其它手机助手或自动化工具正在使用 adb，会独占手机连接，导致本程序看不到设备。
                </p>
                <ol className="hint-steps">
                  <li>点击下方按钮自动关闭这些冲突程序</li>
                  <li>或手动退出其它手机助手类软件</li>
                  <li>处理完成后点击「重新检测」</li>
                </ol>
                <div className="row" style={{ marginTop: "var(--space-3)" }}>
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    onClick={() => void killConflicting()}
                    disabled={busy}
                  >
                    {busy && busyAction === "处理中" ? "处理中…" : "关闭冲突程序"}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 设备状态 */}
          {primaryDevice ? (
            <DeviceCard
              device={primaryDevice}
              busy={busy}
              onRestartAdb={() => void restartAdb()}
            />
          ) : (
            <div className="card">
              <div className="card-header">
                <h3 className="card-title">手机连接状态</h3>
                <span className="badge badge--neutral">未连接</span>
              </div>
              <div className="empty-state" style={{ padding: "var(--space-8) var(--space-6)" }}>
                <div className="empty-icon" aria-hidden="true">
                  📱
                </div>
                <p className="empty-title">还没有连接手机</p>
                <p className="empty-desc">
                  用数据线把手机连到电脑，并在手机弹出的授权窗口里点「允许」。
                  第一次用的话，请照着下面的设置步骤做一遍。
                </p>
              </div>
            </div>
          )}

          {/* 任务运行区：用户的核心操作入口，放在设备状态之后 */}
          <TaskPanel
            task={task}
            serial={readySerial}
            deviceReady={deviceReady}
            foregroundPackage={foregroundPackage}
            targetPackage={targetPackage}
          />

          {/* 按机型的设置引导 */}
          <VendorGuidePanel detectedVendor={detectedVendor} />

          {/* 调试工具：放最后，普通用户不需要关心 */}
          {primaryDevice && <DebugPanel />}
        </main>

        {/* --------------------------------- 侧栏 --------------------------------- */}
        <aside className="app-side">
          <EnvPanel info={appInfo} onOpenUserData={handleOpenUserData} />

          {/* adb 健康状况：内部细节，但对排障很有用 */}
          {report && (
            <div className="card">
              <div className="card-header">
                <h3 className="card-title">连接服务</h3>
                <span
                  className={`badge ${
                    report.server.running ? "badge--success" : "badge--danger"
                  }`}
                >
                  {report.server.running ? "正常" : "异常"}
                </span>
              </div>
              <div className="card-body card-body--tight">
                <div className="meta-list">
                  <div className="meta-row">
                    <span className="meta-key">组件状态</span>
                    <span className="meta-value">
                      {report.server.available ? "已就绪" : "缺失"}
                    </span>
                  </div>
                  <div className="meta-row">
                    <span className="meta-key">服务端口</span>
                    <span className="meta-value selectable">{report.server.port}</span>
                  </div>
                  {report.server.version && (
                    <div className="meta-row">
                      <span className="meta-key">adb 版本</span>
                      <span className="meta-value selectable">{report.server.version}</span>
                    </div>
                  )}
                  <div className="meta-row">
                    <span className="meta-key">识别设备数</span>
                    <span className="meta-value">{report.devices.length}</span>
                  </div>
                </div>

                {/* 服务异常时提供修复入口 */}
                {!report.server.running && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm btn--block"
                    style={{ marginTop: "var(--space-3)" }}
                    onClick={() => void restartAdb()}
                    disabled={busy}
                  >
                    {busy && busyAction === "重启服务中" ? "重启中…" : "重启连接服务"}
                  </button>
                )}

                {/* adb 缺失属于严重问题，引导用户重新下载 */}
                {!report.server.available && (
                  <p
                    className="text-xs"
                    style={{ color: "var(--color-danger)", marginTop: "var(--space-2)" }}
                  >
                    程序文件不完整，请重新下载完整安装包。
                  </p>
                )}
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
