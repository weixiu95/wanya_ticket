/**
 * 引导提示列表组件。
 *
 * 每条提示都包含「标题 + 说明 + 分步操作」，
 * 这样小白用户不需要理解技术原因，照着步骤做就能解决。
 */

import type { DiagnosticHint, HintLevel } from "../../shared/types";

/** 级别到图标与样式后缀的映射 */
const LEVEL_META: Record<HintLevel, { icon: string; className: string }> = {
  info: { icon: "ℹ", className: "hint--info" },
  warning: { icon: "!", className: "hint--warning" },
  error: { icon: "×", className: "hint--error" },
};

interface HintListProps {
  /** 要展示的提示 */
  hints: DiagnosticHint[];
}

/** 渲染一组引导提示 */
export function HintList({ hints }: HintListProps): React.JSX.Element | null {
  // 没有提示时什么都不渲染，避免出现空容器占位
  if (hints.length === 0) {
    return null;
  }

  return (
    <div className="stack">
      {hints.map((hint) => {
        const meta = LEVEL_META[hint.level] ?? LEVEL_META.info;
        return (
          <div key={hint.code} className={`hint ${meta.className}`} role="status">
            <span className="hint-icon" aria-hidden="true">
              {meta.icon}
            </span>
            <div className="hint-content">
              <p className="hint-title">{hint.title}</p>
              <p className="hint-detail selectable">{hint.detail}</p>
              {hint.steps.length > 0 && (
                <ol className="hint-steps selectable">
                  {hint.steps.map((step, index) => (
                    // 步骤文本本身可能重复，用索引拼接保证 key 唯一
                    <li key={`${hint.code}-${index}`}>{step}</li>
                  ))}
                </ol>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
