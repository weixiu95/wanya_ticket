/**
 * UI 树解析与元素定位。
 *
 * 为什么需要这一层：
 * uiautomator dump 出来的原始 XML 节点动辄上千个，直接把整棵树丢给大模型
 * 既贵又慢还容易超上下文。这里做三件事：
 * 1. 解析成扁平结构，并做深度优先遍历保证顺序稳定。
 * 2. 裁剪：只保留「可交互 / 有文字 / 有关键信息」的节点，节点数通常能压到 5% 以内。
 * 3. 定位：提供按 resource-id、文本、无障碍描述、位置启发式的多级匹配。
 *
 * WebView 型页面要特别处理：整个页面可能只有一个 WebView 节点，
 * 此时 UI 树里没有任何可定位信息，必须告诉上层「该走视觉兜底了」。
 */

import { XMLParser } from "fast-xml-parser";
import type { UiNode } from "../../shared/api";
import { foldHan } from "../text/han";

/** uiautomator XML 中一个节点的原始属性 */
interface RawNode {
  "@_text"?: string;
  "@_resource-id"?: string;
  "@_class"?: string;
  "@_content-desc"?: string;
  "@_clickable"?: string;
  "@_selected"?: string;
  "@_enabled"?: string;
  "@_bounds"?: string;
  "@_package"?: string;
  node?: RawNode | RawNode[];
}

/** 解析结果，含裁剪后的节点与统计信息 */
export interface ParsedUiTree {
  /** 裁剪后的节点列表 */
  nodes: UiNode[];
  /** 原始节点总数 */
  rawNodeCount: number;
  /** 页面包名，从根节点属性读取 */
  packageName: string;
  /** 是否为 WebView 重度页面（几乎拿不到有效节点） */
  isWebViewHeavy: boolean;
}

/** bounds 属性解析后的矩形 */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 解析 bounds 字符串，格式固定为 "[x1,y1][x2,y2]"。
 * 解析失败返回 null，由调用方决定跳过该节点。
 */
export function parseBounds(bounds: string): Rect | null {
  const match = bounds.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
  if (!match) {
    return null;
  }
  const [, x1, y1, x2, y2] = match;
  if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) {
    return null;
  }
  const left = Number(x1);
  const top = Number(y1);
  const right = Number(x2);
  const bottom = Number(y2);
  // 宽高为负说明坐标异常，直接丢弃避免后续计算出错误点击点
  if (right <= left || bottom <= top) {
    return null;
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * 解析完整的 uiautomator XML。
 * @param xml dump 出的原始 XML
 */
export function parseUiTree(xml: string): ParsedUiTree {
  const parser = new XMLParser({
    ignoreAttributes: false,
    // 保留属性顺序无关，但必须保留空字符串值，否则无法区分「无此属性」与「空值」
    attributeValueProcessor: (_name, value) => value,
    parseAttributeValue: false,
    parseTagValue: false,
    trimValues: false,
  });

  let root: RawNode | undefined;
  try {
    const parsed = parser.parse(xml) as { hierarchy?: RawNode };
    root = parsed.hierarchy;
  } catch {
    // 解析异常说明 XML 已损坏，返回空结果让上层走兜底
    return { nodes: [], rawNodeCount: 0, packageName: "", isWebViewHeavy: true };
  }

  if (!root) {
    return { nodes: [], rawNodeCount: 0, packageName: "", isWebViewHeavy: true };
  }

  const nodes: UiNode[] = [];
  let rawNodeCount = 0;
  let webViewCount = 0;

  /**
   * 包名需要从节点上取，而不是从 <hierarchy> 根节点。
   *
   * 实测确认：真实 uiautomator 输出的根节点只有 rotation 属性，
   * package 属性挂在每个 <node> 上。早期版本从根节点读，
   * 结果永远是空字符串，导致「校验当前是否在目标 App」完全失效。
   * 这里取第一个非空的 package 值——正常页面所有节点包名一致。
   */
  let packageName = "";

  /**
   * 深度优先遍历。
   * 用显式索引而不是递归回调，保证在大页面上不会爆栈。
   */
  const walk = (node: RawNode, depth: number): void => {
    rawNodeCount += 1;

    // 首个非空包名即为页面所属应用，后续节点包名通常一致
    if (!packageName && node["@_package"]) {
      packageName = node["@_package"];
    }

    const className = node["@_class"] ?? "";
    const text = (node["@_text"] ?? "").trim();
    const desc = (node["@_content-desc"] ?? "").trim();
    const resourceId = node["@_resource-id"] ?? "";
    const clickable = node["@_clickable"] === "true";
    const selected = node["@_selected"] === "true";
    const enabled = node["@_enabled"] !== "false";
    const rect = parseBounds(node["@_bounds"] ?? "");

    // 识别 WebView：广告页与 H5 活动页常整页只有这一个节点
    if (className.includes("WebView")) {
      webViewCount += 1;
    }

    /**
     * 裁剪策略：只保留满足下列任一条件的节点
     * - 可点击（用户能操作的目标）
     * - 有可见文字（需要读取内容，例如星星数量）
     * - 有内容描述（图标按钮的语义）
     * 其余布局容器一律丢弃，这是压缩比的主要来源。
     */
    const shouldKeep = clickable || text.length > 0 || desc.length > 0;

    if (shouldKeep && rect) {
      nodes.push({
        index: nodes.length,
        text,
        desc,
        resourceId,
        className,
        clickable,
        selected,
        enabled,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        depth,
      });
    }

    // 继续遍历子节点
    const children = node.node;
    if (!children) {
      return;
    }
    if (Array.isArray(children)) {
      for (const child of children) {
        walk(child, depth + 1);
      }
    } else {
      walk(children, depth + 1);
    }
  };

  walk(root, 0);

  return {
    nodes,
    rawNodeCount,
    // 使用遍历中收集到的包名（根节点上没有该属性）
    packageName,
    // 有节点但绝大多数是 WebView，或几乎没抓到节点，都判定为需要视觉兜底
    isWebViewHeavy: webViewCount > 0 && nodes.length <= 2,
  };
}

/* -------------------------------------------------------------------------- */
/*                                  元素定位                                   */
/* -------------------------------------------------------------------------- */

/** 定位策略，按可靠性从高到低排列 */
export type Locator =
  | { by: "id"; value: string }
  | { by: "idSuffix"; value: string }
  | { by: "text"; value: string; exact?: boolean }
  | { by: "textAny"; values: string[]; exact?: boolean }
  | { by: "desc"; value: string }
  | { by: "descAny"; values: string[] }
  | { by: "index"; value: number }
  | { by: "region"; region: "topLeft" | "topRight" | "bottomRight" | "bottomLeft" | "center" };

/**
 * 在节点列表中查找第一个匹配项。
 *
 * resource-id 匹配采用「后缀匹配」为主：不同渠道包的 id 前缀可能不同，
 * 但 "id/btn_spin" 这段通常稳定，所以 idSuffix 是最常用的策略。
 * 文本匹配默认忽略大小写与首尾空白，并对中韩英多语言同时支持。
 */
export function findNode(nodes: UiNode[], locator: Locator): UiNode | null {
  switch (locator.by) {
    case "id":
      return nodes.find((n) => n.resourceId === locator.value) ?? null;

    case "idSuffix":
      return nodes.find((n) => n.resourceId.endsWith(locator.value)) ?? null;

    case "text": {
      const target = normalizeText(locator.value);
      const exact = locator.exact ?? true;
      return (
        nodes.find((n) => {
          const value = normalizeText(n.text);
          return exact ? value === target : value.includes(target);
        }) ?? null
      );
    }

    case "textAny": {
      const targets = locator.values.map(normalizeText);
      const exact = locator.exact ?? true;
      return (
        nodes.find((n) => {
          const value = normalizeText(n.text);
          return targets.some((t) => (exact ? value === t : value.includes(t)));
        }) ?? null
      );
    }

    case "desc": {
      const target = normalizeText(locator.value);
      return nodes.find((n) => normalizeText(n.desc).includes(target)) ?? null;
    }

    case "descAny": {
      const targets = locator.values.map(normalizeText);
      return nodes.find((n) => targets.some((t) => normalizeText(n.desc).includes(t))) ?? null;
    }

    case "index":
      return nodes[locator.value] ?? null;

    case "region":
      return findNodeInRegion(nodes, locator.region);

    default:
      return null;
  }
}

/**
 * 文本归一化：去首尾空白、转小写、全角空格转半角，并把繁体折成简体。
 * 查找「确认」时，界面上的「確認」也能命中。
 */
function normalizeText(value: string): string {
  return foldHan(value).trim().toLowerCase().replace(/\u3000/g, " ");
}

/**
 * 按屏幕区域查找节点。
 * 用于处理「关闭按钮固定在右上角」这类没有 id 也没有描述的广告关闭图标。
 * 只考虑可点击节点，避免命中背景容器。
 */
function findNodeInRegion(
  nodes: UiNode[],
  region: "topLeft" | "topRight" | "bottomRight" | "bottomLeft" | "center",
): UiNode | null {
  if (nodes.length === 0) {
    return null;
  }

  // 以所有节点的最大边界估算屏幕尺寸，避免额外传参
  const screenWidth = Math.max(...nodes.map((n) => n.x + n.width));
  const screenHeight = Math.max(...nodes.map((n) => n.y + n.height));

  // 区域划分按屏幕四分位，边缘区域取外侧 35% 内的可点击元素
  const candidates = nodes.filter((n) => n.clickable);
  const pool = candidates.length > 0 ? candidates : nodes;

  const inRegion = pool.filter((n) => {
    const cx = n.x + n.width / 2;
    const cy = n.y + n.height / 2;
    switch (region) {
      case "topLeft":
        return cx < screenWidth * 0.35 && cy < screenHeight * 0.25;
      case "topRight":
        return cx > screenWidth * 0.65 && cy < screenHeight * 0.25;
      case "bottomLeft":
        return cx < screenWidth * 0.35 && cy > screenHeight * 0.75;
      case "bottomRight":
        return cx > screenWidth * 0.65 && cy > screenHeight * 0.75;
      case "center":
        return (
          cx > screenWidth * 0.25 &&
          cx < screenWidth * 0.75 &&
          cy > screenHeight * 0.25 &&
          cy < screenHeight * 0.75
        );
      default:
        return false;
    }
  });

  if (inRegion.length === 0) {
    return null;
  }

  // 区域内有多个候选时，优先取面积最小的——广告关闭按钮通常是最小的那个点击热区
  return inRegion.reduce((smallest, current) => {
    const smallestArea = smallest.width * smallest.height;
    const currentArea = current.width * current.height;
    return currentArea < smallestArea ? current : smallest;
  });
}

/**
 * 把 UI 树压缩成给大模型看的紧凑文本。
 *
 * 格式设计成「序号 | 类名简称 | 文本/描述 | 是否可点」，
 * 让模型只需要回答序号，避免它输出坐标造成偏移。
 * 这样做显著降低了 Token 消耗，也降低了模型点错位置的风险。
 */
export function serializeForLlm(nodes: UiNode[], maxNodes = 120): string {
  // 优先保留可点击节点，其余作为上下文补充，总数超限则截断
  const clickable = nodes.filter((n) => n.clickable);
  const others = nodes.filter((n) => !n.clickable);
  const selected = [...clickable, ...others].slice(0, maxNodes);

  return selected
    .map((n) => {
      const label = [n.text, n.desc].filter(Boolean).join(" / ");
      const shortClass = n.className.split(".").pop() ?? n.className;
      const flag = n.clickable ? "可点" : "文本";
      return `[${n.index}] ${shortClass} | ${label || "(无标签)"} | ${flag} | ${n.x},${n.y},${n.width}x${n.height}`;
    })
    .join("\n");
}

/** 计算节点的点击中心点，返回整数坐标 */
export function centerOf(node: UiNode): { x: number; y: number } {
  return {
    x: Math.round(node.x + node.width / 2),
    y: Math.round(node.y + node.height / 2),
  };
}
