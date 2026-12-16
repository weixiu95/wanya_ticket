# wanyaAuto

看广告攒心自动化助手。Windows 桌面程序，用数据线连接安卓手机后，
自动在各投票 App 内完成「看广告攒心」等重复操作。

面向非技术用户设计：双击打开、插线、点开始，其余交给程序。

---

## 当前进度

**M1 已完成**：设备连接层 + 小白可视化引导。
后续里程碑见 `.ai_progress.md`。

| 能力 | 状态 |
| :--- | :--- |
| 内置 adb（独立端口 5038，与本机其它 adb 共存） | ✅ |
| 设备识别 / 授权状态诊断 / 掉线检测 | ✅ |
| 按机型的分步设置引导（小米/华为/荣耀/OPPO/vivo/三星/一加/realme/魅族） | ✅ |
| 冲突 adb 进程检测与一键处理 | ✅ |
| 截图抓取 / UI 树读取与裁剪 / 元素定位 | ✅ |
| 拟人化动作（高斯延迟 1–6s、坐标抖动、按压时长、走神停顿） | ✅ |
| 本地 SQLite 记录运行历史与每日统计 | ✅ |
| 敏感信息脱敏日志 | ✅ |
| 强制更新（引导壳 + 载荷分离） | ⬜ M6 |
| IdolChamp 各技能（轮盘 / 星星 / 兑换 / 捐赠） | ⬜ M4 |
| 大模型兜底与密钥配置 | ⬜ M5 |

---

## 技术栈

| 层 | 选型 |
| :--- | :--- |
| 桌面外壳 | Electron 45 |
| 界面 | React 19 + TypeScript + 手写 CSS（无 UI 组件库） |
| 主进程构建 | esbuild（单文件产物，毫秒级） |
| 界面构建 | Vite 8 |
| 设备控制 | 内置 adb + uiautomator（手机端无需安装任何东西） |
| 本地存储 | SQLite（better-sqlite3，N-API 免重编译） |
| 数据库校验 | `db/schema.sql` + `db_manager.py` |

---

## 开发环境准备

### 前置要求

| 工具 | 版本 | 说明 |
| :--- | :--- | :--- |
| Node.js | ≥ 20（实测 22.18） | |
| npm | ≥ 10 | 按 package.json 判断，本项目用 npm |
| Python | ≥ 3.9（实测 3.12） | 仅用于数据库结构校验 |
| Android SDK Platform-Tools | 任意近期版本 | 首次需从中同步 adb.exe |

### 首次安装

```bash
# 1. 安装依赖
npm install

# 2. 从本机 Android SDK 同步 adb 组件到 resources/platform-tools
npm run sync-adb

# 3. 校验数据库结构
npm run db:validate
```

> `sync-adb` 会从 `ANDROID_HOME`、`%LOCALAPPDATA%\Android\Sdk` 等位置查找 platform-tools。
> 若提示找不到，请先安装 [Platform-Tools](https://developer.android.com/tools/releases/platform-tools)。

---

## 常用命令

| 命令 | 作用 |
| :--- | :--- |
| `npm run dev` | 开发模式（自动清理 3000 端口 → 构建主进程 → 启 Vite → 拉起 Electron） |
| `npm run build` | 完整构建（主进程 + 预加载 + 界面） |
| `npm run typecheck` | 主进程与渲染层分别做严格类型检查 |
| `npm test` | 单元测试 |
| `npm run smoke` | 界面冒烟测试：启动程序截图验证，输出 `dist/smoke.png` |
| `npm run db:validate` | 校验本地数据库结构与 `db/schema.sql` 是否一致 |
| `npm run db:info` | 查看数据库表与行数 |
| `npm start` | 直接运行已构建的产物 |

---

## 目录结构

```
wanya_ticket/
├── src/
│   ├── main/                    主进程
│   │   ├── index.ts             入口：单实例锁 → 路径 → 日志 → 数据库 → 窗口 → IPC → 轮询
│   │   ├── core/
│   │   │   ├── app-meta.ts      版本号解析（不依赖 app.getVersion）
│   │   │   ├── db.ts            SQLite 建表与数据访问
│   │   │   ├── error-page.ts    加载失败兜底页
│   │   │   ├── logger.ts        按天切分 + 脱敏 + 环形缓冲
│   │   │   └── paths.ts         路径解析（多候选探测 adb）
│   │   ├── device/
│   │   │   ├── adb.ts           adb 驱动：截图/UI树/点击/滑动/包名
│   │   │   ├── device-service.ts 设备会话 + 轮询 + 事件广播
│   │   │   ├── diagnostics.ts   诊断引擎 + 冲突检测（含缓存）
│   │   │   ├── human.ts         拟人化延迟与动作
│   │   │   ├── ui-parser.ts     UI 树解析、裁剪、定位
│   │   │   └── vendor-guides.ts 各厂商设置引导文案
│   │   └── ipc/handlers.ts      IPC 处理器（来源校验 + 参数白名单）
│   ├── preload/index.ts         contextBridge 白名单暴露
│   ├── renderer/                界面
│   │   ├── App.tsx              页面骨架
│   │   ├── components/          顶部栏/设备卡片/引导/调试/环境面板
│   │   ├── hooks/               诊断数据钩子
│   │   └── styles.css           设计令牌 + 全局样式
│   └── shared/                  主进程与界面共享的类型契约
│       ├── api.ts               window.wanya 接口定义
│       ├── constants.ts         端口、超时、延迟区间等常量
│       ├── ipc.ts               IPC 通道名
│       └── types.ts             领域类型
├── db/schema.sql                表结构唯一权威定义
├── db_manager.py                结构应用与校验工具
├── resources/platform-tools/    adb.exe + DLL（git 忽略，由 sync-adb 生成）
├── scripts/
│   ├── build.mjs                主进程 + preload 构建
│   ├── dev.mjs                  开发模式启动
│   ├── smoke.mjs                界面冒烟测试
│   ├── sync-adb.mjs             同步 platform-tools
│   └── test.mjs                 测试运行器
├── test/                        单元测试
├── .ai_progress.md              项目规划与进度（唯一管理载体）
└── test_case.md                 测试用例与执行进度
```

---

## 关键设计决策

### 为什么内置 adb 用 5038 端口

Windows 下同一 USB 设备只能被一个进程独占。用户电脑上很可能已跑着
Android Studio、豌豆荚、其它自动化工具的 adb。用默认 5037 会直接冲突，
因此程序用 `-P 5038` 独立起服务，并在检测不到设备时提示关闭冲突程序。

### 为什么手机端不装任何东西

`uiautomator dump` 与 `input` 都是安卓系统自带能力。相比 uiautomator2 / Airtest
方案（需要往手机装 APK、要 Python 环境、打包后易被杀软误报），
这条路对技术小白最友好——插线即可用。

### 为什么延迟用高斯分布而非均匀随机

需求是「1–6 秒随机」。但均匀分布本身就是机器指纹：真人不会每次都
精确均匀地落在区间里。程序用均值 3 秒、标准差 1.2 秒的高斯分布裁剪到
[1, 6] 秒，并叠加坐标抖动、随机按压时长、每 8–15 次动作插入一次走神停顿。

### 为什么版本号不用 app.getVersion()

在非标准入口下它会回落到 Electron 自身版本（实测显示成 45.7.0），
导致界面信息错误、更新判断失效。改为显式读 package.json。

---

## 数据库

数据全部存在用户本机 `%APPDATA%\wanyaAuto\wanya.db`，不上传任何服务器。

| 表 | 用途 |
| :--- | :--- |
| `task_run` | 一次完整运行的记录（应用、设备、时长、动作数、获得心数、状态） |
| `task_step` | 运行中的步骤明细，用于失败复盘 |
| `daily_stat` | 按天聚合统计，用于今日产出展示与每日上限控制 |

修改表结构时**必须同时更新** `src/main/core/db.ts` 与 `db/schema.sql`，
然后执行 `npm run db:validate` 确认一致。

---

## 安全约定

- 所有 adb 命令以参数数组传给 `execFile`，不经过 shell 拼接，杜绝命令注入
- 所有 SQL 使用 `?` 占位符，不拼接字符串
- IPC 校验发送方 URL，参数做白名单校验（序列号格式、厂商枚举、外链仅 https）
- 渲染层 `contextIsolation: true` + `nodeIntegration: false`，仅暴露白名单方法
- 日志写盘前脱敏：密钥、Bearer Token、手机号、邮箱
- 密钥将由 Electron `safeStorage`（Windows DPAPI）加密存储，不落明文

---

## 使用限制与风险提示

- 自动化看激励广告，从广告主角度属于无效曝光，从 App 角度属于异常流量。
  **存在账号被限制的风险**，建议控制单日次数、保持随机化、不要 7×24 常驻运行。
- 部分激励视频用 `FLAG_SECURE` 渲染，截图全黑、UI 树为空。
  程序在广告期间只做定时等待，不读屏幕。
- 未签名的 exe 会触发 SmartScreen 警告，需要引导用户点「更多信息 → 仍要运行」。
- 投票 App 改版会导致选择器失效，后续通过远程下发的选择器 JSON 热修，不需重新发版。
