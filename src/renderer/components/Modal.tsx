/**
 * 通用弹窗组件。
 *
 * 用途：未开发 App 的提示、确认操作等。
 *
 * 交互要求：
 * - 点遮罩关闭
 * - 按 Esc 关闭
 * - 打开时锁定背景滚动
 *
 * 这三点是桌面应用的基本预期，缺任何一个都会让人觉得「不像正经软件」。
 */

import { useEffect } from "react";

interface ModalProps {
  /** 是否显示 */
  open: boolean;
  /** 图标（emoji 或字符） */
  icon?: string;
  /** 标题 */
  title: string;
  /** 描述文字 */
  description?: string;
  /** 关闭回调 */
  onClose: () => void;
  /** 主按钮文案，默认「知道了」 */
  confirmText?: string;
}

/** 渲染弹窗 */
export function Modal({
  open,
  icon,
  title,
  description,
  onClose,
  confirmText = "知道了",
}: ModalProps): React.JSX.Element | null {
  // Esc 关闭 + 锁定背景滚动
  useEffect(() => {
    if (!open) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };

    // 记录原值，关闭时还原，避免影响其它滚动区域
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKeyDown);

    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <div
      className="modal-backdrop"
      // 点遮罩关闭；用 currentTarget 判断，避免点弹窗内部也触发
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="modal">
        {icon && (
          <div className="modal-icon" aria-hidden="true">
            {icon}
          </div>
        )}
        <h2 className="modal-title">{title}</h2>
        {description && <p className="modal-desc">{description}</p>}
        <button type="button" className="btn btn--primary btn--lg btn--block" onClick={onClose}>
          {confirmText}
        </button>
      </div>
    </div>
  );
}
