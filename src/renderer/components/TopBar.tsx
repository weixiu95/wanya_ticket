/**
 * 顶部栏。
 *
 * 结构：右侧导航按钮（文档 / 配置专区）。
 *
 * 为什么去掉了左侧品牌区：
 * 窗口标题栏本身已显示程序名与图标，内容区再放一份圆形 logo + 同名文字
 * 会与标题栏在视觉上直接重叠，反而显得杂乱。顶部栏现在只承载导航职责。
 */

import type { PageKey } from "../app-entries";

interface TopBarProps {
  /** 当前页面，用于高亮对应按钮 */
  currentPage: PageKey;
  /** 切换到指定页面 */
  onNavigate: (page: PageKey) => void;
}

/** 渲染顶部栏 */
export function TopBar({ currentPage, onNavigate }: TopBarProps): React.JSX.Element {
  return (
    <header className="top-bar">
      {/*
       * 品牌区已移除。
       *
       * 原因：窗口标题栏本身已显示「完雅Auto」与程序图标，
       * 内容区左上角再放一份圆形 logo + 同名文字，两者在视觉上直接重叠，
       * 用户明确指出这个重复元素影响观感。
       *
       * 移除后顶部栏只剩右侧导航。回首页的入口由各专区页的「← 返回」承担，
       * 因此没有丢失可达性。
       */}
      <nav className="top-actions">
        <button
          type="button"
          className={`chip-button ${currentPage === "docs" ? "chip-button--active" : ""}`}
          onClick={() => onNavigate("docs")}
        >
          文档
        </button>

        <button
          type="button"
          className={`chip-button ${currentPage === "test-zone" ? "chip-button--active" : ""}`}
          onClick={() => onNavigate("test-zone")}
        >
          配置专区
        </button>
      </nav>
    </header>
  );
}
