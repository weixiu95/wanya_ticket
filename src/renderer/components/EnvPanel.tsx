/**
 * 环境信息侧栏。
 *
 * 展示版本号、路径等排障信息。
 * 对普通用户是「不用管」的信息，但一旦出问题，
 * 让他们截图发过来就能立刻定位环境差异，省掉大量来回沟通。
 */

import type { AppRuntimeInfo } from "../../shared/types";

interface EnvPanelProps {
  /** 环境信息，加载完成前为 null */
  info: AppRuntimeInfo | null;
  /** 打开用户数据目录 */
  onOpenUserData: () => void;
}

/** 渲染环境信息卡 */
export function EnvPanel({ info, onOpenUserData }: EnvPanelProps): React.JSX.Element {
  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">运行环境</h3>
        <button type="button" className="btn btn--ghost btn--sm" onClick={onOpenUserData}>
          打开数据目录
        </button>
      </div>

      <div className="card-body card-body--tight">
        {info ? (
          <div className="meta-list">
            <div className="meta-row">
              <span className="meta-key">程序版本</span>
              <span className="meta-value selectable">{info.version}</span>
            </div>
            <div className="meta-row">
              <span className="meta-key">运行模式</span>
              <span className="meta-value">{info.isDev ? "开发模式" : "正式版"}</span>
            </div>
            <div className="meta-row">
              <span className="meta-key">系统架构</span>
              <span className="meta-value selectable">
                {info.platform} / {info.arch}
              </span>
            </div>
            <div className="meta-row">
              <span className="meta-key">连接服务端口</span>
              <span className="meta-value selectable">{info.adbPort}</span>
            </div>
            <div className="meta-row">
              <span className="meta-key">adb 组件</span>
              {/* 只显示文件名，完整路径太长会撑破布局；title 提供完整信息 */}
              <span
                className="meta-value selectable"
                title={info.adbPath}
                style={{ maxWidth: 190 }}
              >
                {info.adbPath.split(/[\\/]/).pop() ?? info.adbPath}
              </span>
            </div>
          </div>
        ) : (
          <p className="text-sm text-muted mb-0">正在读取环境信息…</p>
        )}
      </div>
    </div>
  );
}
