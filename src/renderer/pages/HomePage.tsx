/**
 * 首页。
 *
 * 结构：品牌标题图 + 副标题 + 三个圆形 App 图标（带专区名）。
 *
 * 标题用图片而不是文字：
 * 用户提供了品牌书法字（HeartChoco · 完雅），这套字形无法用系统字体还原。
 * 图片由 scripts/cutout-title.mjs 从 title.jpg 抠出透明背景，
 * 再裁掉四周空白、缩放到 720px 宽，避免直接放原图导致体积与对齐问题。
 */

import titleUrl from "../assets/title.png";
import type { AppEntry } from "../app-entries";
import { APP_ENTRIES, APP_TAGLINE } from "../app-entries";

interface HomePageProps {
  /** 点击某个 App 图标 */
  onOpenApp: (entry: AppEntry) => void;
}

/** 渲染首页 */
export function HomePage({ onOpenApp }: HomePageProps): React.JSX.Element {
  return (
    <div className="page page--home page-enter">
      <section className="hero">
        {/*
         * 品牌标题：透明 PNG。
         * alt 用程序名而不是空，保证屏幕阅读器与图片加载失败时仍有语义。
         */}
        <img className="hero-logo" src={titleUrl} alt="完雅Auto" />
        <p className="hero-tagline">{APP_TAGLINE}</p>
      </section>

      {/* App 图标区：圆形图标 + 专区名 */}
      <div className="desktop-grid">
        {APP_ENTRIES.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className="app-tile"
            onClick={() => onOpenApp(entry)}
            aria-label={`${entry.name}${entry.ready ? "" : "（开发中）"}`}
            title={entry.ready ? entry.name : `${entry.name}（开发中）`}
          >
            <span className={`app-icon-wrap ${entry.ready ? "" : "app-icon-wrap--disabled"}`}>
              <img className="app-icon" src={entry.icon} alt="" aria-hidden="true" />
            </span>
            {/* 专区名 + 开发状态 */}
            <span className="app-name">
              {entry.name}
              {!entry.ready && <span className="app-name-tag">开发中</span>}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
