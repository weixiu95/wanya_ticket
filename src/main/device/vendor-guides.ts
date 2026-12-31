/**
 * 厂商设置引导文案库。
 *
 * 这是本项目「小白友好度」的关键资产。技术上的难点往往不是代码，
 * 而是小米/华为/OPPO/vivo 需要额外打开「USB 调试（安全设置）」这类开关，
 * 否则 adb 连上了但注入点击无效。文案要写到「点哪里」的粒度。
 */

import type { VendorGuide, VendorKey } from "../../shared/types";

/** 通用前置步骤，所有厂商都需要 */
const COMMON_STEPS = [
  {
    title: "打开开发者选项",
    detail: "设置 → 关于手机 → 连续点击「版本号」7 次，直到提示「您已处于开发者模式」。",
    tip: "部分机型在「设置 → 我的设备 → 全部参数」里找版本号。",
  },
  {
    title: "开启 USB 调试",
    detail: "设置 → 系统 → 开发者选项 → 打开「USB 调试」。",
  },
  {
    title: "插上数据线并授权",
    detail: "用数据线连接电脑，手机会弹出「允许 USB 调试吗？」，勾选「一律允许」后点「允许」。",
    tip: "如果没弹窗，拔掉重插，或把 USB 模式从「仅充电」改成「传输文件」。",
  },
];

/** 各厂商完整引导，key 为厂商枚举 */
export const VENDOR_GUIDES: Record<VendorKey, VendorGuide> = {
  xiaomi: {
    vendor: "xiaomi",
    displayName: "小米 / 红米 / POCO",
    trickyPoint:
      "小米必须额外打开「USB 调试（安全设置）」，否则程序能连上手机但点击无效。这一步需要登录小米账号并插卡。",
    steps: [
      ...COMMON_STEPS,
      {
        title: "开启 USB 调试（安全设置）",
        detail:
          "开发者选项 → 找到「USB 调试（安全设置）」并打开。系统会要求登录小米账号，按提示登录后确认。",
        tip: "这个开关在开发者选项列表偏下方，名称里带「安全设置」四个字，不要和「USB 调试」搞混。",
      },
      {
        title: "关闭 MIUI 优化（如仍无效）",
        detail: "开发者选项 → 关闭「启用 MIUI 优化」。手机会重启，重启后重新授权 USB 调试。",
        tip: "这一步会略微影响系统性能，只在前面的设置无效时才需要做。",
      },
    ],
  },
  huawei: {
    vendor: "huawei",
    displayName: "华为（HarmonyOS / EMUI）",
    trickyPoint:"",
    steps: [
      ...COMMON_STEPS,
      {
        title: "使用前请先确认",
        detail:
          "华为只支持系统版本为 HarmonyOS 4.x 及以下（兼容安卓的鸿蒙），纯血鸿蒙无法使用该程序，建议通过电脑模拟器运行",
      },
    ],
  },
  honor: {
    vendor: "honor",
    displayName: "荣耀",
    trickyPoint: "荣耀新版 MagicOS 与华为设置路径接近，需允许 HiSuite 连接。",
    steps: [
      ...COMMON_STEPS,
      {
        title: "允许调试授权弹窗",
        detail: "插线后若弹出「允许 USB 调试」，勾选「始终允许」并确定。",
      },
    ],
  },
  oppo: {
    vendor: "oppo",
    displayName: "OPPO / ColorOS",
    trickyPoint:
      "OPPO 需要额外打开「USB 安装」与「禁止权限监控」，否则自动化操作会被拦截。",
    steps: [
      ...COMMON_STEPS,
      {
        title: "开启 USB 安装",
        detail: "开发者选项 → 打开「USB 安装」。",
      },
      {
        title: "关闭权限监控",
        detail: "开发者选项 → 关闭「禁止权限监控」，否则自动化期间会频繁弹权限框打断流程。",
      },
    ],
  },
  vivo: {
    vendor: "vivo",
    displayName: "vivo / iQOO",
    trickyPoint: "vivo 的「USB 调试（安全设置）」需要登录 vivo 账号才能打开。",
    steps: [
      ...COMMON_STEPS,
      {
        title: "开启 USB 调试（安全设置）",
        detail: "开发者选项 → 打开「USB 调试（安全设置）」，按提示登录 vivo 账号后确认。",
        tip: "这个开关是 vivo 特有的，不开的话程序无法模拟点击。",
      },
    ],
  },
  samsung: {
    vendor: "samsung",
    displayName: "三星",
    trickyPoint: "三星相对简单，个别机型需在开发者选项里关闭「通过 USB 验证应用」。",
    steps: [
      ...COMMON_STEPS,
      {
        title: "关闭应用验证（如需）",
        detail: "开发者选项 → 关闭「通过 USB 验证应用」，避免自动化期间被安全校验打断。",
      },
    ],
  },
  oneplus: {
    vendor: "oneplus",
    displayName: "一加（OxygenOS / ColorOS）",
    trickyPoint: "一加新系统已并入 ColorOS，需按 OPPO 的方式打开 USB 安装。",
    steps: [
      ...COMMON_STEPS,
      {
        title: "开启 USB 安装",
        detail: "开发者选项 → 打开「USB 安装」与「禁用权限监控」。",
      },
    ],
  },
  realme: {
    vendor: "realme",
    displayName: "realme",
    trickyPoint: "realme UI 与 ColorOS 同源，需打开 USB 安装并关闭权限监控。",
    steps: [
      ...COMMON_STEPS,
      {
        title: "开启 USB 安装",
        detail: "开发者选项 → 打开「USB 安装」，并关闭「禁止权限监控」。",
      },
    ],
  },
  meizu: {
    vendor: "meizu",
    displayName: "魅族",
    trickyPoint: "魅族需在开发者选项里打开「USB 调试」并允许「USB 安装」。",
    steps: [
      ...COMMON_STEPS,
      {
        title: "允许 USB 安装",
        detail: "开发者选项 → 打开「USB 安装」与「USB 调试安全设置」。",
      },
    ],
  },
  emulator: {
    vendor: "emulator",
    displayName: "MuMu 模拟器（电脑运行）",
    trickyPoint:
      "模拟器不用插线、不用开 USB 调试，程序会自动连接。推荐用 MuMu 模拟器 12/Pro（安卓 12 或 15 均可），手机型号选「小米 2211133C」等默认机型、分辨率 1080×2400、帧率 60、内存 4 核 4G 以上即可稳定跑任务。唯一容易踩的坑是网络：模拟器里必须单独装加速器并保证网络通畅，否则游戏图片加载不出来、广告拉不到。",
    steps: [
      {
        title: "启动模拟器",
        detail: "打开 MuMu 模拟器，等待进入安卓桌面。程序会自动连接它，无需任何调试设置。",
        tip: "MuMu 多开时程序连接第一台；如需换实例，关掉其它窗口即可。",
      },
      {
        title: "设置推荐配置（只需一次）",
        detail:
          "MuMu 右上角「… → 设置中心 → 屏幕显示」：分辨率选 1080×2400（或 1080×1920），帧率 60；「其他」里性能设置建议 4 核 CPU / 4G 内存。机型保持默认（程序按屏幕坐标自适应，不需要特定机型）。",
        tip: "改完分辨率需重启模拟器生效。",
      },
      {
        title: "安装并登录 IdolChamp",
        detail:
          "在模拟器内的应用中心或浏览器安装 IdolChamp，打开并登录账号，停在首页。",
      },
      {
        title: "模拟器内开启 VPN / 加速器",
        detail:
          "游戏服务器在海外，模拟器里也要单独装加速器并连接，与真机要求一致。连不上广告时先检查这里。",
      },
      {
        title: "回到本程序点「开始」",
        detail: "设备卡片显示 MuMu 模拟器已连接后即可开始任务，全程不需要碰手机设置。",
      },
    ],
  },
  other: {
    vendor: "other",
    displayName: "其它安卓机型",
    trickyPoint: "绝大多数机型只需开启 USB 调试并授权即可，若点击无效请检查是否有「USB 调试安全设置」类开关。",
    steps: [...COMMON_STEPS],
  },
};

/** 读取指定厂商的引导，未知厂商回落到通用引导 */
export function getVendorGuide(vendor: VendorKey): VendorGuide {
  return VENDOR_GUIDES[vendor] ?? VENDOR_GUIDES.other;
}
