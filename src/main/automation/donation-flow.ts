/**
 * 明星捐赠页面上的纯判断。
 *
 * 首页要滑到最底下才看得到「明星捐赠」。
 * 点进去之后再滑到「贡献」区域，按「我的 CHAMSIM」上的黄星数量，
 * 填不超过它的最大 5 的倍数，再点贡献和确认。
 */

import type { UiNode } from "../../shared/api";
import type { RgbaImage } from "./image-util";
import { hanTest } from "../text/han";

/**
 * 列表页标题。只写简体，比较时会把繁体「捐贈」折成「捐赠」。
 * 「使用 Star CHAMSIM 捐赠」是标题下面那一行，也说明已经滑到这一块。
 */
const HEADER_PATTERN = /明星捐赠|使用\s*star\s*chamsim\s*捐/i;

/** 一张捐赠专区卡片上会有的字。标题「使用 Star CHAMSIM 捐赠」不算卡片 */
const CAMPAIGN_PATTERN = /已募得|ALL IDOL|FAN PD|Donation/i;

/** 拥有的黄星写在这一行，不能拿「已募得」的大数字 */
const OWNED_PATTERN = /我的\s*CHAMSIM/i;

/** 贡献按钮只有这两个字。带「者」的是人数，不是按钮 */
const CONTRIBUTE_PATTERN = /^(贡献|貢獻)$/;

/** 不可逆确认弹窗里的句子。简繁都认 */
const CONFIRM_DIALOG_PATTERN = /不可回收|参与集资|集资吗|您的\s*chamsim/;

/** 弹窗上的确认。取消不能点 */
const CONFIRM_BUTTON_PATTERN = /^(确认|確認)$/;

/** 输入框上的提示 */
const INPUT_PATTERN = /输入\s*star\s*chamsim/i;

/** 输入框里是不是刚好这个数字。日期里的 5 不能算填对了 */
export function showsDonationAmount(nodes: UiNode[], amount: number): boolean {
  const expect = String(amount);
  return nodes.some((node) => {
    const text = node.text.replace(/,/g, "").trim();
    const desc = node.desc.replace(/,/g, "").trim();
    return text === expect || desc === expect;
  });
}

function labelOf(node: UiNode): string {
  return `${node.text} ${node.desc}`.trim();
}

/**
 * 黄星数量向下取成 5 的倍数。
 * 6 颗填 5，20 颗填 20，23 颗填 20。不足 5 颗就不能捐。
 */
export function toDonationAmount(stars: number): number {
  if (!Number.isFinite(stars) || stars < 5) {
    return 0;
  }
  return Math.floor(stars / 5) * 5;
}

/**
 * 首页或列表上的「明星捐赠」标题。
 * 繁体「明星捐贈」同样算。标题被拆成「明星」和「捐贈」两个节点时，拼在同一行再认。
 */
export function findDonationHeader(nodes: UiNode[]): UiNode | null {
  const direct = nodes.find((node) => hanTest(HEADER_PATTERN, labelOf(node)));
  if (direct) {
    return direct;
  }

  const sorted = [...nodes].sort((left, right) => left.y - right.y || left.x - right.x);
  for (let index = 0; index < sorted.length; index += 1) {
    const first = sorted[index];
    if (!first) {
      continue;
    }
    let joined = labelOf(first);
    for (let next = index + 1; next < sorted.length && next < index + 4; next += 1) {
      const neighbor = sorted[next];
      if (!neighbor || Math.abs(neighbor.y - first.y) > 48) {
        break;
      }
      joined += labelOf(neighbor);
      if (hanTest(HEADER_PATTERN, joined)) {
        return first;
      }
    }
  }
  return null;
}

/**
 * 标题下面最靠上、最靠左的那张专区卡片。
 * 并排时左边那张是第一个，右边露出来的半张不点。
 */
export function findFirstCampaign(nodes: UiNode[]): UiNode | null {
  const header = findDonationHeader(nodes);
  const minY = header ? header.y + Math.max(header.height, 1) : 0;
  const cards = nodes.filter((node) => {
    if (!hanTest(CAMPAIGN_PATTERN, labelOf(node))) {
      return false;
    }
    if (node.y + node.height <= minY) {
      return false;
    }
    return true;
  });
  if (cards.length === 0) {
    return null;
  }

  const top = Math.min(...cards.map((node) => node.y));
  const row = cards.filter((node) => node.y <= top + 160);
  row.sort((left, right) => left.x - right.x);
  return row[0] ?? null;
}

/** 「输入 Star CHAMSIM」那个框 */
export function findStarInput(nodes: UiNode[]): UiNode | null {
  const byHint = nodes.find((node) => hanTest(INPUT_PATTERN, labelOf(node)));
  if (byHint) {
    return byHint;
  }
  return nodes.find((node) => node.className.includes("EditText")) ?? null;
}

/** 粉色「贡献」按钮。人数上的「贡献者」不算 */
export function findContributeButton(nodes: UiNode[]): UiNode | null {
  const matches = nodes.filter(
    (node) => hanTest(CONTRIBUTE_PATTERN, node.text.trim()) || hanTest(CONTRIBUTE_PATTERN, node.desc.trim()),
  );
  if (matches.length === 0) {
    return null;
  }
  // 标题和按钮都会写「贡献」。按钮在更下面，并且通常可点
  const clickable = matches.filter((node) => node.clickable);
  const pool = clickable.length > 0 ? clickable : matches;
  pool.sort((left, right) => right.y - left.y);
  return pool[0] ?? null;
}

/**
 * 读「我的 CHAMSIM」旁边的黄星。
 * 募得的几十万颗不在这一行，不能拿来当拥有数量。
 */
export function readOwnedStars(nodes: UiNode[]): number | null {
  const mine = nodes.find((node) => hanTest(OWNED_PATTERN, labelOf(node)));
  if (!mine) {
    return null;
  }

  const inline = labelOf(mine).match(/[★⭐]\s*(\d+)/);
  if (inline?.[1]) {
    return Number(inline[1]);
  }

  const mineMid = mine.y + mine.height / 2;
  const neighbor = nodes
    .filter((node) => {
      const mid = node.y + node.height / 2;
      const text = `${node.text} ${node.desc}`.replace(/,/g, "").trim();
      return Math.abs(mid - mineMid) < 100 && node.x >= mine.x && /^\d+$/.test(text);
    })
    .sort((left, right) => left.x - right.x)[0];

  if (!neighbor) {
    return null;
  }
  const value = Number(neighbor.text.replace(/[^\d]/g, ""));
  return value < 100_000 ? value : null;
}

/**
 * 贡献之后的确认弹窗。
 * 必须先看到「不可回收」，再点确认，避免把别的确认点掉。
 */
export function findDonateConfirm(nodes: UiNode[]): UiNode | null {
  const blob = nodes.map((node) => labelOf(node)).join("\n");
  if (!hanTest(CONFIRM_DIALOG_PATTERN, blob)) {
    return null;
  }
  return (
    nodes.find(
      (node) =>
        hanTest(CONFIRM_BUTTON_PATTERN, node.text.trim()) || hanTest(CONFIRM_BUTTON_PATTERN, node.desc.trim()),
    ) ?? null
  );
}

/** 当前是不是首页，用来决定要不要先返回 */
export function looksLikeHome(nodes: UiNode[]): boolean {
  const blob = nodes.map((node) => labelOf(node)).join("\n");
  return hanTest(/今日任务|轮盘|出勤|小游戏|首页/, blob);
}

/**
 * 粉色是不是捐赠卡片那种品红。
 * 要偏粉，不能把橙色皮肤、红色提示条认进来。
 */
function isCardPink(red: number, green: number, blue: number): boolean {
  return red >= 190 && green <= 160 && blue >= 70 && red - green >= 50 && red >= blue - 10 && green < red * 0.7;
}

/**
 * 控件树读不到字时，用截图找第一张粉色捐赠卡。
 *
 * 左边那张是大块品红，中间有一颗白心，心会把颜色断开。
 * 上下两截粉色如果左右对齐，就拼回同一张卡。
 * 太宽的横条、太矮的按钮都不算卡片。
 */
export function findPinkDonationCard(image: RgbaImage): { x: number; y: number } | null {
  const { width, height, data } = image;
  if (width < 80 || height < 80) {
    return null;
  }

  const step = 3;
  const minRun = Math.floor(width * 0.22);
  const bands: { top: number; bottom: number; left: number; right: number }[] = [];
  let current: { top: number; bottom: number; left: number; right: number } | null = null;

  for (let y = Math.floor(height * 0.08); y < height * 0.9; y += step) {
    let run = 0;
    let left = -1;
    let bestRun = 0;
    let bestLeft = -1;
    let bestRight = -1;

    const keep = (start: number, length: number): void => {
      if (length > bestRun) {
        bestRun = length;
        bestLeft = start;
        bestRight = start + length;
      }
    };

    for (let x = Math.floor(width * 0.02); x < width * 0.98; x += step) {
      const index = (y * width + x) * 4;
      const red = data[index] ?? 0;
      const green = data[index + 1] ?? 0;
      const blue = data[index + 2] ?? 0;
      if (isCardPink(red, green, blue)) {
        if (run === 0) {
          left = x;
        }
        run += step;
      } else if (run > 0) {
        keep(left, run);
        run = 0;
      }
    }
    if (run > 0) {
      keep(left, run);
    }

    if (bestRun < minRun || bestLeft < 0) {
      continue;
    }

    const aligned = current !== null && Math.abs(bestLeft - current.left) < width * 0.15;
    const close = current !== null && y - current.bottom <= height * 0.12;
    if (current && aligned && close) {
      current.bottom = y;
      current.left = Math.min(current.left, bestLeft);
      current.right = Math.max(current.right, bestRight);
    } else {
      if (current) {
        bands.push(current);
      }
      current = { top: y, bottom: y, left: bestLeft, right: bestRight };
    }
  }
  if (current) {
    bands.push(current);
  }

  const cards = bands.filter((band) => {
    const cardWidth = band.right - band.left;
    const cardHeight = band.bottom - band.top;
    return (
      cardWidth >= width * 0.28 &&
      cardWidth <= width * 0.72 &&
      cardHeight >= height * 0.08 &&
      cardHeight <= height * 0.28
    );
  });
  if (cards.length === 0) {
    return null;
  }

  cards.sort((left, right) => left.top - right.top || left.left - right.left);
  const card = cards[0];
  if (!card) {
    return null;
  }
  return {
    x: Math.round((card.left + card.right) / 2),
    y: Math.round((card.top + card.bottom) / 2),
  };
}
