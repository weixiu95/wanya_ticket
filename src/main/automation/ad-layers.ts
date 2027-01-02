import type { UiNode } from "../../shared/api";
import type { RgbaImage } from "./image-util";
import { hanTest } from "../text/han";

/**
 * 广告 Activity 名特征。**全项目唯一来源**。
 *
 * ══ 为什么必须只有一份 ══
 *
 * 这个正则原来在 ad-handler 与 ad-entry 各写了一份，注释还写着「保持一致」。
 * 结果 2026-12-18 给 ad-handler 补了 bigo / CompanionAd，ad-entry 那份没补：
 * 点完「观看广告获取游戏券」后已经进到
 * `sg.bigo.ads.api.CompanionAdActivity`，入口快判却返回 false，
 * 白走一遍「广告不足 / 冷却」检查，最长多耗 60 秒。
 *
 * 两份规则必然漂移。放在 ad-layers（不依赖 ad-handler / ad-entry）里，
 * 两边都从这里导入，改一处即可全局生效。
 *
 * 真机实测出现过的广告 Activity：
 *   - com.fyber.inneractive.sdk.activities.InneractiveFullscreenAdActivity
 *   - com.unity3d.ads.adplayer.FullScreenWebViewDisplay
 *   - com.applovin.adview.AppLovinFullscreenActivity（Appier / Encar）
 *   - sg.bigo.ads.api.CompanionAdActivity（Bigo Ads，游戏券与星星广告）
 *
 * 注意 SDK 的**类名前缀常与公司名不同**：Mintegral 的 Activity 叫
 * `com.mbridge.msdk.reward.player.MBRewardVideoActivity`，
 * 只写公司名 Mintegral 匹配不到，必须同时写 mbridge / MBReward。
 *
 * 真机实测补充（2026-12-25 小米用户，韩国节点）：Meta Audience Network
 * 全屏视频广告（左下角 "Ads served by Meta"）播了 60 秒，程序三道检测
 * 全瞎、误判「无广告」中断——Activity 名形如
 * `com.facebook.ads.*`，此前未收录。补 `facebook\.ads` / `AudienceNetwork`。
 */
export const AD_ACTIVITY_PATTERN =
  /AppLovin|FullscreenActivity|FullScreenWebViewDisplay|unity3d\.ads|Inneractive|Fyber|AdActivity|Interstitial|RewardedVideo|AdPlayer|bigo|CompanionAd|Pangle|TTFullScreen|openadsdk|TTReward|MTG|IronSource|Vungle|Chartboost|AdColony|Tapjoy|Mintegral|mbridge|MBReward|facebook\.ads|AudienceNetwork/i;

/** 倒计时还在时不能点跳过。只认角落里的短数字，例如 3、12、3s */
const COUNTDOWN_TEXT = /^\d{1,3}\s*s?$/i;

/**
 * 「9s后可获得奖励」这类解锁提示也是倒计时。
 *
 * ══ 真机实测（2026-12-24 轮盘第 2 支 MBridge 试玩广告）══
 * 左上角挂着「9s后可获得奖励」，右上角的叉已经画出来了。
 * 旧规则只认 ≤6 字符的纯数字，这条 8 字提示不算倒计时，
 * 形状层照着 0.97 分的叉点了下去——弹出「确认关闭？关闭后
 * 您将不会获得任何奖励」挽留弹窗。奖励没解锁前点叉只会
 * 触发挽留弹窗，必须等这条提示走完。
 */
const COUNTDOWN_REWARD_TEXT = /^\d{1,3}\s*(?:s|秒).{0,10}(?:获得|獲得|领取|領取|得).{0,6}(?:奖励|獎勵)/i;

/** 「继续」只有出现在顶部或底部时才当跳过，画面中间的继续多半是游戏按钮 */
const CONTINUE_TEXT = /^(?:继续|繼續|continue)$/i;

const GAME_TEXT = /拖动|拖動|drag to move|joystick/i;

/**
 * 页面里有 WebView 时，控件树经常是空的或只有一个大网页。
 * 这种页面不能靠节点点，要改看截图。
 */
export function treeHasWebView(nodes: UiNode[]): boolean {
  return nodes.some((node) => /webview/i.test(node.className));
}

/**
 * 网页广告经常只有一个大网页，没有「关闭」两个字。
 * 这种页面不能当成已经回到轮盘。
 * 轮盘自己也有网页，但上面有「觀看廣告」按钮，要排除掉。
 */
export function pageLooksLikeWebAd(nodes: UiNode[]): boolean {
  if (!treeHasWebView(nodes)) {
    return false;
  }
  const blob = nodes.map((node) => `${node.resourceId} ${node.text} ${node.desc}`).join("\n");
  if (hanTest(/tvJoin|观看广告|tvReward|btnOk/, blob)) {
    return false;
  }
  const labeled = nodes.filter((node) => {
    const text = `${node.text}${node.desc}`.trim();
    return text.length > 1 && node.y > 90;
  });
  return labeled.length <= 2;
}

function inEndBand(node: UiNode, height: number): boolean {
  const centerY = node.y + node.height / 2;
  const screen = height > 0 ? height : 2664;
  return centerY < screen * 0.28 || centerY > screen * 0.72;
}

/** 角落里的倒计时文字。有它就先等，不要点 */
export function findCountdownTextNode(nodes: UiNode[], screenHeight: number): UiNode | null {
  for (const node of nodes) {
    const label = `${node.text} ${node.desc}`.trim();
    /** 「N秒后可获得奖励」解锁提示：长文案，但语义就是倒计时 */
    const rewardHint = hanTest(COUNTDOWN_REWARD_TEXT, label);
    if (!rewardHint && !COUNTDOWN_TEXT.test(label)) {
      continue;
    }
    if (!rewardHint && (label.length > 6 || node.width * node.height > 80_000)) {
      continue;
    }
    if (inEndBand(node, screenHeight)) {
      return node;
    }
  }
  return null;
}

/** 顶部或底部写着「继续」的小按钮，可以当跳过 */
export function findContinueNode(nodes: UiNode[], screenHeight: number): UiNode | null {
  for (const node of nodes) {
    const label = `${node.text} ${node.desc}`.trim();
    if (!hanTest(CONTINUE_TEXT, label)) {
      continue;
    }
    if (node.width * node.height > 180_000) {
      continue;
    }
    if (inEndBand(node, screenHeight)) {
      return node;
    }
  }
  return null;
}

/**
 * 像不像小游戏广告。
 * 这种页面多轮都没有关闭入口时，不再去戳四个角，避免点到摇杆和安装。
 */
export function looksLikeMiniGame(nodes: UiNode[]): boolean {
  const blob = nodes.map((node) => `${node.text} ${node.desc}`).join("\n");
  return hanTest(GAME_TEXT, blob);
}

/**
 * ══ 模拟器实测（2027-01-02 MuMu，用户截图+mitmdump 日志取证）══
 * VPN 节点波动时上游 TLS 握手失败（mitmdump 刷 "Server TLS handshake
 * failed"），IdolChamp 所有 api.idolchamp.com 请求 connection closed，
 * 客户端在页面上挂原生弹窗「抱歉，发生了错误。请再试一次。」或
 * 「抱歉，发生了错误，请再试一次。(server error. status code:502)」。
 * 这种弹窗点蒙层无效、广告永远不会加载，旧代码只能靠
 * 「14 秒 + 4 次盲点 + 图标 0 个」的启发式事后猜，进度条全程
 * 显示「正在寻找广告」干等几百秒。识别规则放这里做全项目唯一来源。
 *
 * 判定必须同时出现「发生了错误」与「请再试一次」（或 server error 字样）：
 * 单独的「再试一次」在别的按钮上也出现，会误伤。
 * foldHan 让简体模式同时命中繁体界面（發生錯誤／請再試一次）。
 */
export const APP_ERROR_DIALOG_PATTERN =
  /发生了错误.{0,16}(请再试一次|再试一次)|server\s*error\.?\s*status\s*code/i;

/** 报错弹窗上的出口按钮：优先「再试一次」（让 app 自己重发请求），其次确认类 */
export const APP_ERROR_BUTTON_PATTERN =
  /^(再试一次|重試|重试|確認|确认|確定|确定|ok|知道了)$/i;

/**
 * 在控件树里找 IdolChamp 的「抱歉，发生了错误」弹窗。
 * 返回弹窗文案节点与可点按钮（按钮可能不在树里，如 Toast 化渲染）。
 * 不像报错弹窗返回 null。
 */
export function findAppErrorDialog(nodes: UiNode[]): {
  message: UiNode;
  button: UiNode | null;
} | null {
  const message = nodes.find(
    (node) =>
      hanTest(APP_ERROR_DIALOG_PATTERN, node.text) ||
      hanTest(APP_ERROR_DIALOG_PATTERN, node.desc),
  );
  if (!message) {
    return null;
  }
  const button =
    nodes.find(
      (node) =>
        node.clickable &&
        hanTest(APP_ERROR_BUTTON_PATTERN, node.text.trim() || node.desc.trim()),
    ) ?? null;
  return { message, button };
}

/**
 * 冷启动「您在哪一年出生？」年龄验证弹窗（2027-01-02 第十七轮实测）。
 *
 * ══ 为什么单列一个判据 ══
 * 换设备 / 重装 / 清数据后首次进 app，会弹一个原生年龄验证页：
 * 标题「您在哪一年出生？」+ 三列滚轮（默认停在 2013 未成年）。
 * 它盖在首页上，且第二层政策弹窗明说「没有年龄信息将无法使用
 * 免费充电所和视频奖励」——年龄没设，轮盘「观看廣告並玩輪盤」
 * 按钮点了也不会出广告。旧代码不认识它，只会「找不到观看按钮」
 * 一路空转到梯度耗尽，用户完全看不出是被年龄页挡住了。
 *
 * foldHan 让简体模式同时命中繁体界面（哪一年出生／出生日期）。
 */
export const AGE_VERIFY_DIALOG_PATTERN =
  /(您在哪一年出生|哪一年出生|出生日期仅用于|輸入您的出生日期|输入您的出生日期)/;

/**
 * 在控件树里找年龄验证弹窗。命中返回标题节点，否则 null。
 * 只做「识别 + 明确提示」，不自动滚轮选年份：滚轮坐标与默认年份
 * 都随分辨率/版本变化，自动填错年份反而把账号写死成未成年，
 * 风险高于收益。识别到就交调用方给出可操作提示。
 */
export function findAgeVerifyDialog(nodes: UiNode[]): UiNode | null {
  return (
    nodes.find(
      (node) =>
        hanTest(AGE_VERIFY_DIALOG_PATTERN, node.text) ||
        hanTest(AGE_VERIFY_DIALOG_PATTERN, node.desc),
    ) ?? null
  );
}

/**
 * 保底点击的四个角。每一轮只准用其中一个。
 * 比例靠近边缘，躲开画面中间的下载和游戏按钮。
 */
export function fallbackCorner(width: number, height: number, attempt: number): { x: number; y: number } {
  const spots = [
    { xRatio: 0.92, yRatio: 0.08 },
    { xRatio: 0.08, yRatio: 0.08 },
    { xRatio: 0.92, yRatio: 0.88 },
    { xRatio: 0.08, yRatio: 0.88 },
  ];
  const spot = spots[Math.abs(attempt) % spots.length] ?? spots[0]!;
  return {
    x: Math.round(width * spot.xRatio),
    y: Math.round(height * spot.yRatio),
  };
}

/** 5×7 的数字和字母 s，用来认角落里的「3」「12s」 */
const DIGIT_FONT: Record<string, string[]> = {
  "0": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["01110", "10001", "00001", "00110", "00001", "10001", "01110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  s: ["01111", "10000", "01000", "00110", "00001", "00001", "11110"],
};

function fontScore(bits: number[][], glyph: string): number {
  const rows = DIGIT_FONT[glyph];
  if (!rows) {
    return 0;
  }
  let same = 0;
  let total = 0;
  for (let y = 0; y < 7; y += 1) {
    for (let x = 0; x < 5; x += 1) {
      const expected = rows[y]?.[x] === "1" ? 1 : 0;
      const actual = bits[y]?.[x] ?? 0;
      if (expected === actual) {
        same += 1;
      }
      total += 1;
    }
  }
  return total === 0 ? 0 : same / total;
}

/**
 * 在一块角落图里读倒计时数字。
 * 读到 3、12、3s 这种才算。读不出就交给模板和大模型。
 */
export function readCountdownDigits(image: RgbaImage): string | null {
  const ink: boolean[][] = [];
  for (let y = 0; y < image.height; y += 1) {
    const row: boolean[] = [];
    for (let x = 0; x < image.width; x += 1) {
      const index = (y * image.width + x) * 4;
      const light = (image.data[index] ?? 0) + (image.data[index + 1] ?? 0) + (image.data[index + 2] ?? 0);
      row.push(light > 520);
    }
    ink.push(row);
  }

  const columns: number[] = [];
  for (let x = 0; x < image.width; x += 1) {
    let count = 0;
    for (let y = 0; y < image.height; y += 1) {
      if (ink[y]?.[x]) {
        count += 1;
      }
    }
    columns.push(count);
  }

  const glyphs: Array<{ start: number; end: number }> = [];
  let start = -1;
  for (let x = 0; x <= columns.length; x += 1) {
    const filled = (columns[x] ?? 0) > 1;
    if (filled && start < 0) {
      start = x;
    }
    if (!filled && start >= 0) {
      if (x - start >= 2) {
        glyphs.push({ start, end: x });
      }
      start = -1;
    }
  }
  if (glyphs.length === 0 || glyphs.length > 4) {
    return null;
  }

  let text = "";
  for (const glyph of glyphs) {
    const top = ink.findIndex((row) => row.slice(glyph.start, glyph.end).some(Boolean));
    let bottom = image.height - 1;
    for (let y = image.height - 1; y >= 0; y -= 1) {
      if (ink[y]?.slice(glyph.start, glyph.end).some(Boolean)) {
        bottom = y;
        break;
      }
    }
    if (top < 0 || bottom - top < 4) {
      return null;
    }
    const bits: number[][] = [];
    for (let gy = 0; gy < 7; gy += 1) {
      const row: number[] = [];
      const sy = Math.min(bottom, top + Math.floor(((gy + 0.5) * (bottom - top + 1)) / 7));
      for (let gx = 0; gx < 5; gx += 1) {
        const sx = Math.min(glyph.end - 1, glyph.start + Math.floor(((gx + 0.5) * (glyph.end - glyph.start)) / 5));
        row.push(ink[sy]?.[sx] ? 1 : 0);
      }
      bits.push(row);
    }
    let best = "";
    let bestScore = 0;
    for (const key of Object.keys(DIGIT_FONT)) {
      const score = fontScore(bits, key);
      if (score > bestScore) {
        bestScore = score;
        best = key;
      }
    }
    if (bestScore < 0.72) {
      return null;
    }
    text += best;
  }

  return COUNTDOWN_TEXT.test(text) ? text : null;
}
