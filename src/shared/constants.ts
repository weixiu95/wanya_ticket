/**
 * 全局常量集中定义。
 * 之所以集中在一个文件，是为了避免「魔法数字」散落在各模块，
 * 后续调整端口、路径、超时时间时只需改这一处。
 */

/** 应用显示名，用于窗口标题、日志前缀、用户目录名 */
export const APP_DISPLAY_NAME = "完雅Auto";

/** 应用英文标识，用于 app.setName 与 %APPDATA% 目录名。
 *
 * 刻意保持英文且不随显示名变化：该值决定用户数据目录（%APPDATA%\wanyaAuto），
 * 一旦修改，已有的数据库与日志会"消失"（实际留在旧目录里）。
 * 显示名与内部标识分离是标准做法。 */
export const APP_INTERNAL_NAME = "wanyaAuto";

/**
 * 内置 adb 服务端口：固定 1317。
 *
 * 为什么不用 adb 默认的 5037：
 * 用户电脑上很可能已经跑着 Android Studio、豌豆荚、星火插件等工具自带的 adb，
 * 端口冲突会导致双方都拿不到设备。用独立端口互不干扰。
 *
 * 为什么是硬分配而不是动态探测：
 * 硬分配让行为完全可预测——出问题时端口永远是 1317，
 * 不需要在日志里翻「这次到底是哪个端口」。代价是 1317 被其它程序占用时启动会失败，
 * 但那种情况应当明确报错让用户处理，而不是悄悄换端口掩盖问题。
 */
export const ADB_SERVER_PORT = 1317;

/**
 * 界面开发服务器端口：固定 1217。
 *
 * 仅开发态使用，打包后的程序不监听任何端口（界面走 file:// 加载）。
 *
 * 为什么不与 adb 共用 1317：
 * 两者同时运行必然有一方绑不上端口。硬分配成 1217 / 1317
 * 可以彻底消除抢占，也让「谁在哪个端口」一目了然。
 */
export const DEV_SERVER_PORT = 1217;

/** 单条 adb 命令的默认超时时间（毫秒），超时即判定命令失败并释放 */
export const ADB_DEFAULT_TIMEOUT_MS = 20_000;

/** 截屏类命令较慢（大屏机型单张可达 3 秒），单独放宽超时 */
export const ADB_SCREENSHOT_TIMEOUT_MS = 15_000;

/**
 * uiautomator dump 的单次超时窗口。
 *
 * 原来 40 秒：动画页会走「could not get idle state」快速失败分支，
 * 根本用不到这么长的窗口；真正慢的页面 15 秒也拿得下来。
 * 40 秒只会让失败的重试链（普通 → 压缩）把一轮拖到一分多钟，
 * 真机进度截图「清理首页弹层 70 秒」大半是这么烧掉的（2026-12-21）。
 */
export const ADB_DUMP_TIMEOUT_MS = 15_000;

/** 设备列表轮询间隔（毫秒），用于检测插拔 */
export const DEVICE_POLL_INTERVAL_MS = 1_500;

/** 设备离线后自动重连的最大尝试次数 */
export const DEVICE_RECONNECT_MAX_ATTEMPTS = 3;

/** 普通动作等待区间（毫秒）：按用户要求随机在 0.1–0.8 秒内 */
export const HUMAN_DELAY_MIN_MS = 100;
export const HUMAN_DELAY_MAX_MS = 800;

/** 普通动作等待的高斯参数：均值 0.45 秒、标准差 0.18 秒（裁剪到 0.1–0.8 秒） */
export const HUMAN_DELAY_MEAN_MS = 450;
export const HUMAN_DELAY_SD_MS = 180;

/** 连续动作数达到随机阈值（8–15）后插入的长停顿范围：1.5–4.5 秒 */
export const HUMAN_IDLE_MIN_MS = 1_500;
export const HUMAN_IDLE_MAX_MS = 4_500;
export const HUMAN_IDLE_ACTION_MIN = 8;
export const HUMAN_IDLE_ACTION_MAX = 15;

/** 按压时长区间（毫秒），真人在 60–140ms 之间 */
export const HUMAN_TAP_PRESS_MIN_MS = 60;
export const HUMAN_TAP_PRESS_MAX_MS = 140;

/* -------------------------------------------------------------------------- */
/*                                更新源配置                                    */
/* -------------------------------------------------------------------------- */

/**
 * 远程版本清单候选地址（按优先级从高到低依次尝试）。
 *
 * 为什么要多源：国内直连 github.com 经常超时，而「查清单」失败会被
 * 客户端按「无更新」静默处理——用户就永远收不到强制更新弹窗
 * （2026-12-25 v1.0.7 发布后实测复现）。三条链路各有分工：
 *
 *   1. jsDelivr CDN —— 读仓库里提交的 update/latest.json。
 *      CDN 在国内可达性最好，且发版只需 git push，无需额外上传。
 *   2. gh-proxy.com —— GitHub Release 资产的第三方加速反代，
 *      兜住「jsDelivr CDN 缓存了旧版」或「仓库文件未同步」的情况。
 *   3. github.com 直连 —— 最后手段，挂了梯子或前两级都失效时仍可用。
 *
 * 任一源返回的清单都必须过 sha256 校验下载物，所以「源不可信」
 * 最多导致拿不到更新，不会导致装上坏包。
 *
 * 注意：jsDelivr 路径里的 @main 是分支名；若主分支改名需同步更新。
 */
export const UPDATE_MANIFEST_URLS = [
  // 原腾讯云 COS 源已下线（桶删除，外网下行按量计费产生欠费）。
  // exe 大文件主源改为 CNB Release 附件（下载流量免费），清单本身仍走
  // jsDelivr/GitHub 小文件链路——CNB 的 raw 文件路径不支持匿名裸 GET。
  "https://cdn.jsdelivr.net/gh/weixiu95/wanya_ticket@main/update/latest.json",
  "https://gh-proxy.com/https://github.com/weixiu95/wanya_ticket/releases/latest/download/latest.json",
  "https://github.com/weixiu95/wanya_ticket/releases/latest/download/latest.json",
];

/** 兼容保留：主清单地址（取候选列表最后一个 = GitHub 直连） */
export const UPDATE_MANIFEST_URL = UPDATE_MANIFEST_URLS[UPDATE_MANIFEST_URLS.length - 1];

/** 更新失败时引导用户手动下载的默认地址（清单未提供 fallbackUrl 时使用） */
export const UPDATE_FALLBACK_URL = "https://github.com/weixiu95/wanya_ticket/releases";
