/**
 * IdolChamp 专区页。
 *
 * ══ 信息架构调整（按用户要求）══
 *
 * 改造前这一页塞了三块内容：
 *   1. 诊断引导与冲突提示（HintList）
 *   2. 手机连接状态（DeviceCard，含型号、分辨率、前台应用等）
 *   3. 任务运行面板（TaskPanel，含时间线）
 * 外加机型设置引导（VendorGuidePanel）。
 *
 * 问题：用户打开这个专区是想「跑任务」，结果先看到一大堆设备参数，
 * 真正的操作按钮被挤到下面，视觉焦点完全错了。
 *
 * 现在按职责拆开：
 *   - 软件专区（本页）    → 只保留任务运行与可视化时间线
 *   - 配置专区            → 手机连接状态、诊断、机型引导、大模型密钥、检测更新
 *   - 文档专区            → 完整操作流程与故障排查
 *
 * 这样每页只有一个主题，用户不会在错误的页面上找东西。
 */

import type { DiagnosticReport } from "../../shared/types";
import type { UseTaskRunResult } from "../hooks/useTaskRun";
import { TaskPanel } from "../components/TaskPanel";

interface IdolChampPageProps {
  /** 诊断报告；仅用于判断设备是否就绪，不再渲染设备详情 */
  report: DiagnosticReport | null;
  /** 任务运行状态 */
  task: UseTaskRunResult;
  /** 返回首页 */
  onBack: () => void;
  /** 跳转到配置专区（设备未就绪时引导用户去那里处理） */
  onOpenTestZone: () => void;
}

/** 渲染 IdolChamp 专区 */
export function IdolChampPage({
  report,
  task,
  onBack,
  onOpenTestZone,
}: IdolChampPageProps): React.JSX.Element {
  // 取第一台可用设备，仅用于判断能否启动任务
  const readyDevice = report?.devices.find((item) => item.state === "device") ?? null;
  const readySerial = readyDevice?.serial ?? null;
  const deviceReady = readyDevice !== null;
  const foregroundPackage = readyDevice?.foregroundPackage ?? null;

  // 选中技能对应的目标包名，用于判断手机是否停在正确的 App
  const selectedSkill = task.skills.find((s) => s.id === task.selectedSkillId) ?? null;
  const targetPackage = selectedSkill?.packageName ?? "";

  return (
    <div className="page page-enter">
      <button type="button" className="back-link" onClick={onBack}>
        <span aria-hidden="true">←</span>
        返回首页
      </button>

      <div className="stack">
        {/**
         * 设备未就绪提示。
         *
         * 只给结论与去处，不重复教程步骤 ——
         * 用户明确指出「教程不是在文档里说过了吗，这里再写就重复了」。
         */}
        {!deviceReady && (
          <div className="hint hint--warning">
            <span className="hint-icon" aria-hidden="true">
              !
            </span>
            <div className="hint-content">
              <p className="hint-title">还没有检测到可用的手机</p>
              <p className="hint-detail">
                请用数据线连接手机并允许 USB 调试，然后到「配置专区」查看连接状态。
              </p>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                style={{ marginTop: "var(--space-2)" }}
                onClick={onOpenTestZone}
              >
                前往配置专区
              </button>
            </div>
          </div>
        )}

        {/* 任务运行与可视化时间线 */}
        <TaskPanel
          task={task}
          serial={readySerial}
          deviceReady={deviceReady}
          foregroundPackage={foregroundPackage}
          targetPackage={targetPackage}
        />
      </div>
    </div>
  );
}
