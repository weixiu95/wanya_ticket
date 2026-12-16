/**
 * 设备状态卡片。
 *
 * 展示设备型号、连接状态、屏幕规格与前台应用，
 * 并根据状态给出对应的操作按钮（重启服务 / 关闭冲突程序）。
 */

import type { DeviceInfo } from "../../shared/types";

/** 状态到中文文案与徽标样式的映射 */
const STATE_META: Record<DeviceInfo["state"], { label: string; badge: string }> = {
  device: { label: "已连接", badge: "badge--success" },
  unauthorized: { label: "未授权", badge: "badge--warning" },
  offline: { label: "连接异常", badge: "badge--warning" },
  bootloader: { label: "刷机模式", badge: "badge--danger" },
  recovery: { label: "恢复模式", badge: "badge--danger" },
  unknown: { label: "未知状态", badge: "badge--neutral" },
};

interface DeviceCardProps {
  /** 设备信息 */
  device: DeviceInfo;
  /** 是否正在执行操作 */
  busy: boolean;
  /** 重启连接服务 */
  onRestartAdb: () => void;
}

/** 把分辨率与密度合成易读文案 */
function formatScreen(device: DeviceInfo): string {
  if (!device.spec) {
    return "—";
  }
  const { width, height, density } = device.spec;
  return `${width} × ${height} (${density} dpi)`;
}

/** 渲染单台设备卡片 */
export function DeviceCard({ device, busy, onRestartAdb }: DeviceCardProps): React.JSX.Element {
  const meta = STATE_META[device.state] ?? STATE_META.unknown;
  const isReady = device.state === "device";

  // 型号缺失时用序列号兜底，保证标题区不出现空白
  const title = device.spec?.model || device.spec?.brand || "安卓设备";

  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">
          <span className={`dot ${isReady ? "dot--pulse" : ""}`} aria-hidden="true" />
          手机连接状态
        </h3>
        <span className={`badge ${meta.badge}`}>{meta.label}</span>
      </div>

      <div className="card-body">
        <div className="device-card">
          <div className="device-headline">
            <div>
              <p className="device-model">{title}</p>
              <p className="device-serial selectable">{device.serial}</p>
            </div>
            {/* 仅在连接异常时提供「一键修复」，正常状态不干扰用户 */}
            {(device.state === "offline" || device.state === "unknown") && (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={onRestartAdb}
                disabled={busy}
              >
                一键修复
              </button>
            )}
          </div>

          {device.spec ? (
            <dl className="spec-grid">
              <div className="spec-item">
                <p className="spec-label">系统版本</p>
                <p className="spec-value">Android {device.spec.androidVersion}</p>
              </div>
              <div className="spec-item">
                <p className="spec-label">屏幕分辨率</p>
                <p className="spec-value">{formatScreen(device)}</p>
              </div>
              <div className="spec-item">
                <p className="spec-label">厂商</p>
                <p className="spec-value">{device.spec.manufacturer || "—"}</p>
              </div>
              <div className="spec-item">
                <p className="spec-label">当前前台应用</p>
                {/* 前台包名很长，用 title 提供完整信息 */}
                <p className="spec-value" title={device.foregroundPackage ?? undefined}>
                  {device.foregroundPackage ?? "未知"}
                </p>
              </div>
            </dl>
          ) : (
            <p className="text-sm text-muted mb-0">
              {device.state === "unauthorized"
                ? "手机已连上但还没授权，请在手机上点「允许」后再刷新。"
                : "暂时读不到设备信息，请检查连接状态。"}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
