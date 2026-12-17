/**
 * 界面层的数据定义与路由类型。
 *
 * 把「有哪些 App」「有哪些页面」集中定义，避免散落在各组件里。
 * 新增一款 App 时只需在 {@link APP_ENTRIES} 里加一项。
 */

import idolchampIcon from "./assets/app-idolchamp.jpg";
import mubeatIcon from "./assets/app-mubeat.jpg";
import podoalIcon from "./assets/app-podoal.jpg";

/* -------------------------------------------------------------------------- */
/*                                   页面路由                                  */
/* -------------------------------------------------------------------------- */

/**
 * 页面标识。
 *
 * 用简单的状态机而不是引入路由库：
 * 本程序只有 4 个页面，无深层嵌套、无 URL 需求，
 * 自己管理一个 state 比装个 router 更轻、更可控。
 */
export type PageKey = "home" | "idolchamp" | "docs" | "test-zone";

/* -------------------------------------------------------------------------- */
/*                                  App 入口                                   */
/* -------------------------------------------------------------------------- */

/** 首页展示的一款 App */
export interface AppEntry {
  /** 唯一标识 */
  id: string;
  /** 展示名 */
  name: string;
  /** 圆形图标资源 */
  icon: string;
  /** 是否已开发完成；false 时点击弹「开发中」 */
  ready: boolean;
  /** 已开发时对应的页面；未开发为 null */
  page: PageKey | null;
}

/**
 * 首页 App 列表。
 *
 * 目前只有 IdolChamp 完成，另外两款点击后提示「开发中，敬请期待」。
 * ready 为 false 的项保留了 page: null，后续接入时把 ready 改 true
 * 并填上对应 PageKey 即可，首页无需改动。
 */
export const APP_ENTRIES: AppEntry[] = [
  {
    id: "idolchamp",
    name: "IdolChamp",
    icon: idolchampIcon,
    ready: true,
    page: "idolchamp",
  },
  {
    id: "mubeat",
    name: "Mubeat",
    icon: mubeatIcon,
    ready: false,
    page: null,
  },
  {
    id: "podoal",
    name: "Podoal",
    icon: podoalIcon,
    ready: false,
    page: null,
  },
];

/* -------------------------------------------------------------------------- */
/*                                   常量                                      */
/* -------------------------------------------------------------------------- */

/** 程序展示名 */
export const APP_NAME = "完雅Auto";

/** 程序副标题 */
export const APP_TAGLINE = "愿你我热爱不止，热烈不败";
