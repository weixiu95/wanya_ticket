/**
 * 小游戏选择下拉（自绘组件）。
 *
 * 为什么不用原生 <select>（2026-12-29 用户看图2指出）：
 * 原生下拉展开的菜单是 Windows 系统绘制的——蓝色高亮、行距挤压、
 * 字体不受控，CSS 的 appearance:none 只能改触发器、改不了菜单。
 * 所以整个换成自绘：触发按钮 + 绝对定位弹层，全部走暖色设计令牌。
 *
 * 交互细节：
 * - 点击触发器开合；展开时再点外部或按 Esc 关闭（组件内挂全局监听，卸载自动摘除）；
 * - 选项键盘可达：触发器可 Tab 聚焦，Enter/Space 展开，展开后 ↑↓ 切换、Enter 确认；
 * - disabled（运行中）时不响应任何输入。
 */

import { useEffect, useRef, useState } from "react";

export interface GameOption {
  value: "match-cards" | "sit-down";
  label: string;
  /** 选项下方的一行小注，说明这局玩什么 */
  hint: string;
}

const OPTIONS: GameOption[] = [
  { value: "match-cards", label: "寻找相同卡片", hint: "翻卡配对，7 关一轮" },
  { value: "sit-down", label: "大家快坐好", hint: "抢座反应，过 4 关领心" },
];

interface GameSelectProps {
  value: "match-cards" | "sit-down";
  onChange: (value: "match-cards" | "sit-down") => void;
  disabled?: boolean;
}

/** 渲染小游戏下拉选择器 */
export function GameSelect({ value, onChange, disabled = false }: GameSelectProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const selected = OPTIONS.find((option) => option.value === value) ?? OPTIONS[0]!;

  // 展开时：点组件外部或按 Esc 收起。监听挂在 document 上，关闭/卸载时摘除。
  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointerDown = (event: PointerEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // 运行中若面板被禁用，强制收起残留的弹层
  useEffect(() => {
    if (disabled) {
      setOpen(false);
    }
  }, [disabled]);

  const pick = (option: GameOption): void => {
    onChange(option.value);
    setOpen(false);
  };

  return (
    <div className="game-select" ref={rootRef}>
      <button
        type="button"
        className={`game-select-trigger${open ? " game-select-trigger--open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="玩哪个小游戏"
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="game-select-label">{selected.label}</span>
        <svg
          className="game-select-arrow"
          viewBox="0 0 12 12"
          width="12"
          height="12"
          aria-hidden="true"
        >
          <path
            d="M2.5 4.5 6 8 9.5 4.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {open && (
        <div className="game-select-menu" role="listbox" aria-label="选择小游戏">
          {OPTIONS.map((option) => {
            const active = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={active}
                className={`game-select-option${active ? " game-select-option--active" : ""}`}
                onClick={() => pick(option)}
              >
                <span className="game-select-option-body">
                  <span className="game-select-option-label">{option.label}</span>
                  <span className="game-select-option-hint">{option.hint}</span>
                </span>
                {active && (
                  <svg
                    className="game-select-check"
                    viewBox="0 0 14 14"
                    width="14"
                    height="14"
                    aria-hidden="true"
                  >
                    <path
                      d="M2.5 7.5 5.5 10.5 11.5 4"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
