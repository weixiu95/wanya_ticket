/**
 * 星星广告的入口定位。
 *
 * 操作顺序来自真机界面：
 * 1. 停在首页，点右上角商店图标（菜单在它右边）。
 * 2. 进入商店后应落在「免费」。不在这个分页就点「免费」。
 * 3. 点 “Watch a video and get Star” 进入广告。
 *
 * 这里只根据节点算出该点哪里，不直接点屏幕，方便离线核对。
 */

import type { UiNode } from "../../shared/api";
import { foldHan, hanTest } from "../text/han";

/**
 * 商店图标中心在屏幕上的比例。
 * 按首页截图量过：图标在右上角，圆心大约在宽 84.2%、高 7.8%。
 * 再往右是三条线的菜单，不能点到菜单。
 */
const SHOP_ICON_X_RATIO = 0.842;
const SHOP_ICON_Y_RATIO = 0.078;

/** 「免费」分页的写法。页脚「免费充电站」是长句子，不能靠包含来认。 */
const FREE_TAB_LABELS = ["免费", "免費", "free", "무료"];

/**
 * 免费页里那一行的标题。
 * 不单独认 “star”，否则首页横幅 “NEW STAR” 会被当成入口。
 */
const STAR_VIDEO_PATTERN =
  /watch a video and get star|watch a video|get star|观看视频|觀看視頻|看视频|看視頻|获得星星|獲得星星/i;

/** 商店图标自己可能带的文字或 id。页面正中的标题「商店」要另外排除。 */
const SHOP_ICON_PATTERN = /商店|shop|store|상점|매장/i;

/** 从节点边界推出屏幕大小。整页根节点通常铺满屏幕。 */
export function screenBox(nodes: UiNode[]): { width: number; height: number } {
  let width = 0;
  let height = 0;

  for (const node of nodes) {
    const right = node.x + node.width;
    const bottom = node.y + node.height;
    if (right > width) {
      width = right;
    }
    if (bottom > height) {
      height = bottom;
    }
  }

  return { width, height };
}

/**
 * 读 PNG 宽高。
 * 宽高写在文件头 IHDR，偏移固定，不必把整张图解出来。
 */
export function pngSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24 || buffer[0] !== 0x89) {
    return null;
  }

  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width < 100 || height < 100) {
    return null;
  }

  return { width, height };
}

/** 节点中心，用来判断它落在屏幕哪一带。 */
function centerOf(node: UiNode): { x: number; y: number } {
  return {
    x: node.x + node.width / 2,
    y: node.y + node.height / 2,
  };
}

/**
 * 文字和无障碍描述拼在一起，图标经常只写在描述里。
 * 先把繁体折成简体，后面的规则只写简体也能对上。
 */
function labelOf(node: UiNode): string {
  return foldHan(`${node.text} ${node.desc}`).trim();
}

/**
 * 当前是不是**星星商店**页。
 * 标题「商店」在顶部，或者同时看得到「免费」和旁边的分页。
 *
 * 游戏券页（GameShopActivity）必须先排除：它也是「商店」性质的页面，
 * 真机实测曾让星星任务误判「已经在商店页」，随后找不到「免费」分页
 * 就报「已无广告可看」提前完成——一次广告都没看却算成功。
 */
export function isShopPage(nodes: UiNode[]): boolean {
  // 游戏券页的独有文字，出现即不是星星商店
  if (nodes.some((node) => hanTest(/今日剩余游戏券|观看广告获取游戏券/, labelOf(node)))) {
    return false;
  }

  const { height } = screenBox(nodes);
  const titleLimit = height > 0 ? height * 0.22 : 500;
  const hasTitle = nodes.some((node) => node.text.trim() === "商店" && node.y < titleLimit);

  if (hasTitle) {
    return true;
  }

  const hasFreeTab = findFreeTab(nodes) !== null;
  const hasNeighborTab = nodes.some((node) => {
    const text = foldHan(node.text.trim()).toLowerCase();
    return text === "chamsim" || text === "i-champass" || text === "礼品卡" || text === "使用券";
  });

  return hasFreeTab && hasNeighborTab;
}

/**
 * 找顶部的「免费」分页。
 * 只认短标签，并且必须在屏幕上方，避免点到页脚的「免费充电站」。
 */
export function findFreeTab(nodes: UiNode[]): UiNode | null {
  const { height } = screenBox(nodes);
  const tabLimit = height > 0 ? height * 0.28 : 700;
  const hits = nodes.filter((node) => {
    const text = foldHan(node.text.trim()).toLowerCase();
    const labels = FREE_TAB_LABELS.map((label) => foldHan(label).toLowerCase());
    return labels.includes(text) && node.text.trim().length <= 6 && node.y < tabLimit;
  });

  // 已经选中的优先，这样不会为了确认分页再点一次。
  return hits.find((node) => node.selected) ?? hits[0] ?? null;
}

/**
 * 找 “Watch a video and get Star” 这一行。
 * 整句优先，避免点到卡片角落单独的数字。
 */
export function findStarVideo(nodes: UiNode[]): UiNode | null {
  const hits = nodes.filter((node) => hanTest(STAR_VIDEO_PATTERN, labelOf(node)));
  if (hits.length === 0) {
    return null;
  }

  const phrase = hits.find((node) => /watch a video/i.test(labelOf(node)));
  return phrase ?? hits[0] ?? null;
}

/**
 * 找首页右上角的商店图标。
 * 先认文字或 id；没有字时，取菜单左边那一颗小图标。
 * 最右边那颗是三条线菜单，点它会打开侧栏，不是商店。
 */
export function findShopIcon(nodes: UiNode[]): UiNode | null {
  const { width, height } = screenBox(nodes);
  if (width <= 0 || height <= 0) {
    return null;
  }

  const named = nodes.find((node) => {
    const blob = foldHan(`${node.text} ${node.desc} ${node.resourceId}`);
    if (!hanTest(SHOP_ICON_PATTERN, blob)) {
      return false;
    }
    const point = centerOf(node);
    // 标题「商店」在页面中部，入口必须靠右上，而且本身是一颗小图标。
    return point.x > width * 0.6 && point.y < height * 0.18 && node.width < width * 0.22;
  });

  if (named) {
    return named;
  }

  const icons = nodes
    .filter((node) => {
      if (!node.clickable || !node.enabled) {
        return false;
      }
      const point = centerOf(node);
      const blob = labelOf(node).toLowerCase();
      if (hanTest(/投票|vote|菜单|menu/i, blob)) {
        return false;
      }
      return (
        point.x > width * 0.68 &&
        point.y > height * 0.04 &&
        point.y < height * 0.15 &&
        node.width > 24 &&
        node.height > 24 &&
        node.width < width * 0.16 &&
        node.height < height * 0.08
      );
    })
    .sort((left, right) => left.x - right.x);

  if (icons.length >= 2) {
    return icons[icons.length - 2] ?? null;
  }

  return null;
}

/** 控件树里没有图标时，按首页截图的比例点商店。 */
export function shopIconPoint(width: number, height: number): { x: number; y: number } {
  return {
    x: Math.round(width * SHOP_ICON_X_RATIO),
    y: Math.round(height * SHOP_ICON_Y_RATIO),
  };
}

/**
 * 这个坐标是不是压在投票按钮上。
 * 底部「投票」分页绝不能被当成商店入口。
 */
export function pointHitsVote(nodes: UiNode[], x: number, y: number): boolean {
  return nodes.some((node) => {
    const inside =
      x >= node.x &&
      y >= node.y &&
      x <= node.x + node.width &&
      y <= node.y + node.height;
    return inside && hanTest(/投票|vote/i, labelOf(node));
  });
}
