/**
 * 顶部栏组件。
 *
 * 左侧是品牌标识，右侧是连接状态与快捷操作。
 * 状态徽标是用户最关心的信息，所以放在最显眼的位置，
 * 且文案必须是人话（「已连接」而不是「state: device」）。
 */

import type { DiagnosticReport } from "../../shared/types";
import logoUrl from "../assets/logo.png";

interface AppHeaderProps {
  /** 诊断报告，用于推导连接状态 */
  report: DiagnosticReport | null;
  /** 是否正在检测 */
  busy: boolean;
  /** 手动刷新 */
  onRefresh: () => void;
  /** 打开日志目录 */
  onOpenLogs: () => void;
}

/** 根据可用设备数推导一个总状态 */
function deriveStatus(report: DiagnosticReport | null, busy: boolean): {
  label: string;
  badge: string;
  pulse: boolean;
} {
  if (busy) {
    return { label: "检测中", badge: "badge--info", pulse: false };
  }
  if (!report) {
    return { label: "初始化中", badge: "badge--neutral", pulse: false };
  }
  if (report.usableCount > 0) {
    return { label: "手机已连接", badge: "badge--success", pulse: true };
  }
  // 有设备但不可用，说明卡在授权或异常状态
  if (report.devices.length > 0) {
    return { label: "需要处理", badge: "badge--warning", pulse: false };
  }
  return { label: "未连接手机", badge: "badge--neutral", pulse: false };
}

/** 渲染顶部栏 */
export function AppHeader({
  report,
  busy,
  onRefresh,
  onOpenLogs,
}: AppHeaderProps): React.JSX.Element {
  const status = deriveStatus(report, busy);

  return (
    <header className="app-header">
      <div className="app-brand">
        {/* 品牌图标：使用项目内置 logo.png，圆角裁切以贴合圆形徽标观感 */}
        <img className="app-logo-img" src={logoUrl} alt="" aria-hidden="true" />
        <div>
          <h1 className="app-title">完雅Auto</h1>
          <p className="app-subtitle">看广告攒心 · 自动完成</p>
        </div>
      </div>

      <div className="row">
        <span className={`badge ${status.badge}`}>
          <span className={`dot ${status.pulse ? "dot--pulse" : ""}`} aria-hidden="true" />
          {status.label}
        </span>

        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={onOpenLogs}
          title="打开日志目录，遇到问题时可以把日志发给作者"
        >
          日志
        </button>

        <button
          type="button"
          className="btn btn--secondary btn--sm"
          onClick={onRefresh}
          disabled={busy}
        >
          {busy ? "检测中…" : "重新检测"}
        </button>
      </div>
    </header>
  );
}
