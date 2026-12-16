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
export const ADB_SCREENSHOT_TIMEOUT_MS = 45_000;

/** uiautomator dump 在页面动画时容易 idle 超时，需更长窗口 */
export const ADB_DUMP_TIMEOUT_MS = 40_000;

/** 设备列表轮询间隔（毫秒），用于检测插拔 */
export const DEVICE_POLL_INTERVAL_MS = 1_500;

/** 设备离线后自动重连的最大尝试次数 */
export const DEVICE_RECONNECT_MAX_ATTEMPTS = 3;

/** 拟人化点击前延迟区间（毫秒），对应需求中的 1–6 秒 */
export const HUMAN_DELAY_MIN_MS = 1_000;
export const HUMAN_DELAY_MAX_MS = 6_000;

/** 拟人化延迟的高斯分布参数：均值与标准差 */
export const HUMAN_DELAY_MEAN_MS = 3_000;
export const HUMAN_DELAY_SD_MS = 1_200;

/** 按压时长区间（毫秒），真人在 60–140ms 之间 */
export const HUMAN_TAP_PRESS_MIN_MS = 60;
export const HUMAN_TAP_PRESS_MAX_MS = 140;
