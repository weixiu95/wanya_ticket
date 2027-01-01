<div align="center">

<img src="src/renderer/assets/logo-round.png" alt="wanyaAuto" width="128" />

# wanyaAuto

**IdolChamp Daily Assistant**

插上手机，打开程序，日常看广告攒心交给它。

<p>
  <img alt="version" src="https://img.shields.io/badge/version-1.0.21-ff6b9d" />
  <img alt="platform" src="https://img.shields.io/badge/platform-Windows-0078D6" />
  <img alt="electron" src="https://img.shields.io/badge/Electron-45-47848F" />
  <img alt="react" src="https://img.shields.io/badge/React-19-61DAFB" />
  <img alt="typescript" src="https://img.shields.io/badge/TypeScript-7-3178C6" />
  <img alt="adb" src="https://img.shields.io/badge/ADB-built--in-3DDC84" />
</p>

<p>
  <a href="#快速开始">快速开始</a> ·
  <a href="#日常任务">日常任务</a> ·
  <a href="#它怎么工作">它怎么工作</a> ·
  <a href="#开发">开发</a>
</p>

面向非技术用户的 Windows 桌面程序。电脑用数据线连接安卓手机后，程序通过内置 ADB 在 IdolChamp 里完成看广告、领奖励、捐赠星星等重复操作。手机端不用安装任何东西。

</div>

> **双击打开、插线、点开始。** 连接引导、任务进度、失败原因都写在界面上。大模型密钥由你自己填写，程序不内置任何密钥。有新版本时会强制弹窗更新。

<p align="center">
  <img src="docs/evidence/首页任务区.png" alt="IdolChamp 首页任务区" width="280" />
  &nbsp;&nbsp;
  <img src="docs/evidence/轮盘弹窗.png" alt="观看广告并玩轮盘" width="280" />
</p>

<p align="center"><sub>左：首页「今日任務」入口　　右：轮盘页「觀看廣告並玩輪盤」</sub></p>

---

<div align="center">

## 看广告、等结束、领奖励

程序按日常任务顺序往下跑。每一步先确认页面，再点击。广告关掉之后，还要核对奖励真的到账，才算完成这一次。

</div>

### 日常任务

| 任务 | 做什么 | 大约用时 | 状态 |
| :--- | :--- | :--- | :--- |
| 轮盘抽奖 | 看广告转轮盘，最多 10 次，随机获得粉色爱心 | 约 18 分钟 | 已接入 |
| 星星广告 | 首页右上角商店的「免费」里看视频，每看一个给一颗黄星 | 约 22 分钟 | 已接入 |
| 明星捐赠 | 首页滑到底，进第一个专区，按黄星数量填 5 的倍数并确认 | 约 2 分钟 | 已接入 |
| 获取游戏券 | 首页「小游戲」里点「观看广告获取游戏券」，每看一条充 1 张 | 约 16 分钟 | 已接入 |
| 小游戏：寻找相同卡片 | 用游戏券进入，记住亮牌后翻开相同的一对，最多 7 关 | 约 10 分钟 | 当前源码已接入 |
| 小游戏：大家快坐好 | 用游戏券进入，按提示把角色安排坐好 | 跳过 | 尚未接入 |

前四项用时按 2026-12-24 真机日志估算。小游戏一轮按界面估算约 2.5 分钟，会随关卡和识别耗时变化。界面上两个小游戏合并成一个节点，用下拉选择玩哪一个。Podoal、Mubeat 入口已留在首页，当前会提示「开发中，敬请期待」。

已发布的 `1.0.15` 安装包以广告识别和更新通道为主。寻找相同卡片写在当前源码里，要等下一次发版才会进入安装包。

### 使用时你会看到

- **连接向导**：按小米、华为、荣耀、OPPO、vivo、三星、一加、realme、魅族给出分步设置说明。
- **设备状态**：识别已授权、未授权、掉线，以及其它 adb 占用手机的情况。
- **任务时间线**：从上往下显示当前节点、第几次、用时和失败原因。结束时按奖励类型分开汇总，例如颗心、颗黄星、张游戏券。
- **配置专区**：填写大模型接口、模型和密钥，并测试连通。密钥用 Windows DPAPI 加密保存在本机。
- **强制更新**：启动时和运行中都会检查版本。有新版本会弹窗，下载校验后热替换并重启。

---

## 快速开始

1. 下载并打开 `wanyaAuto.exe`。未签名程序可能弹出 SmartScreen，点「更多信息 → 仍要运行」。
2. 用能传输数据的数据线连接安卓手机，打开「开发者选项」和「USB 调试」。
3. 手机上出现「允许 USB 调试」时，勾选「一律允许」并点允许。
4. 打开 IdolChamp，确认已登录，停在首页，并连上 VPN / 加速器。
5. 在配置专区保存可用的视觉模型，然后选择任务并点开始。

数据只存在本机 `%APPDATA%\wanyaAuto\`，不会上传到作者的服务器。

---

## 它怎么工作

```text
界面（Electron + React）
        ↓
任务调度：轮盘 → 星星广告 → 明星捐赠 → 游戏券 → 小游戏
        ↓
日常按钮：控件树打分 → 截图模板 → 必要时询问视觉模型
广告页面：控件树 / 角落图标 / 截图 / 必要时询问视觉模型
小游戏：控件树读关卡与倒计时，截图识别牌面并配对
        ↓
内置 ADB（端口 1317）→ 点击、滑动、截图
        ↓
安卓手机上的 IdolChamp
```

- **手机零安装**：截图、读界面、点击都走安卓系统自带的 ADB 能力。
- **独立端口**：内置 adb 使用 `1317`，避免和电脑上其它工具的默认 `5037` 抢端口。
- **固定文字按钮**：日常任务优先按按钮文字定位。轮播图上的长宣传语会被降权，避免点到横幅。截图模板目录 `img/text-btns` 目前是空的，这一层会自动跳过；前两层都找不到时，才询问你配置的视觉模型。
- **拟人节奏**：动作间隔随机落在 0.1–0.8 秒，并带坐标抖动、按压时长变化；每 8–15 次动作插入一次 1.5–4.5 秒停顿。
- **投票红线**：任何点击都会先过投票护栏，命中投票相关文字就拒绝执行。
- **奖励核对才算完成**：广告关掉不等于拿到奖励。程序会确认星星、游戏券或爱心真的增加，才计一次。
- **广告策略**：单条广告默认 95 秒。界面倒计时确认在走秒时，预算可顺延，最长 185 秒。视频没播完不提前关闭；弹出「关闭后没有奖励」的挽留提示时选择继续观看。右上角已有关闭入口就先点关闭，关不掉才重启应用，再继续后面的次数。
- **广告不足会重试**：出现「廣告不足」时，按 15 秒、30 秒、60 秒、180 秒、300 秒等待后再点。五次都没有广告，才提示更换节点。
- **寻找相同卡片**：开局亮牌时截图识别图案，翻面后按记忆点开成对的牌。每关限时 25 秒。7 关全通记 8 颗心。游戏券用尽就结束这一项。

---

## 开发

### 环境

| 工具 | 要求 |
| :--- | :--- |
| Node.js | ≥ 20 |
| npm | ≥ 10 |
| Python | ≥ 3.9，只用于数据库结构校验 |
| Android Platform-Tools | 首次用 `npm run sync-adb` 同步到 `resources/platform-tools` |

```bash
npm install
npm run sync-adb
npm run db:validate
npm run dev
```

开发模式界面在 `http://localhost:1217`，内置 adb 端口是 `1317`。

| 命令 | 作用 |
| :--- | :--- |
| `npm run dev` | 开发模式启动桌面端 |
| `npm run build` | 构建主进程和界面 |
| `npm run typecheck` | 主进程与渲染层类型检查 |
| `npm test` | 单元测试（当前 23 个文件） |
| `npm run package` | 打包 Windows 便携版 `wanyaAuto.exe` |
| `npm run db:validate` | 校验本地数据库结构 |

### 技术栈

| 层 | 选型 |
| :--- | :--- |
| 桌面外壳 | Electron 45 |
| 界面 | React 19 + TypeScript + 手写 CSS |
| 主进程 | TypeScript，esbuild 打包 |
| 设备控制 | 内置 adb + uiautomator |
| 本地存储 | SQLite（better-sqlite3） |
| 大模型 | 用户自备的 OpenAI 兼容接口 |

### 目录

```text
src/main/automation/   日常任务、广告处理、首页清理、文字定位、小游戏
src/main/device/       adb、诊断、拟人节奏
src/main/ai/           模型配置、连通测试、视觉兜底
src/main/update/       版本检查、下载、校验、热替换
src/renderer/          界面
src/preload/           白名单 IPC
db/schema.sql          表结构
docs/evidence/         真机截图
img/btn/               广告关闭、跳过、倒计时模板
img/text-btns/         日常按钮截图模板（可空）
update/latest.json     线上更新清单
resources/             打包用的 adb（由 sync-adb 生成）
```

---

## 发布流程（每次发版照做）

清单走小文件三源回退：jsDelivr → gh-proxy → GitHub。安装包主源是 CNB Release 附件，GitHub Release 作备用。所有下载源都校验同一份 sha256。

1. **改版本号**：`package.json` 的 `version`。
2. **打包**：`npm run package`。临时输出目录可用 `release-vXX/`，这类目录不入库。
3. **生成清单**：
   ```
   node scripts/make-manifest.mjs \
     --url https://cnb.cool/wanyaauto.cloud/wanyaAuto/-/releases/download/v1.0.15/wanyaAuto.exe \
     --file release-v15/wanyaAuto.exe \
     --notes "本版说明"
   ```
   产物：`release/latest.json`，以及必须入库的 `update/latest.json`。
4. **推清单到仓库**：`git add update/latest.json && git commit && git push`。
5. **上传 CNB**（`CNB_TOKEN` 只放环境变量）：
   ```
   node scripts/upload-cnb.mjs --file release-v15/wanyaAuto.exe --tag v1.0.15 --also-tag latest
   ```
6. **发 GitHub Release**，把同一个 exe 和 `latest.json` 挂上，作为备用下载源。

腾讯云 COS 与 Cloudflare R2 上传脚本还留在 `scripts/` 里，当前线上主源已经改成 CNB。COS 桶已下线。

---

## 安全与限制

- adb 命令按参数数组执行，不拼接 shell 字符串。
- SQL 使用占位符。渲染层不能直接访问 Node，只暴露白名单接口。
- 日志落盘前会去掉密钥、Token、手机号和邮箱。
- 自动化看激励广告可能被 App 判定为异常流量，存在账号受限风险。请控制单日次数，不要全天挂着跑。
- 部分广告截图会全黑，或没有关闭按钮。这类情况程序会跳过并尝试恢复，不保证每一支都能关掉。
- IdolChamp 改版后，按钮文字或位置可能变化，需要跟着更新识别规则。
- 更新包目前校验 sha256，还没有 Ed25519 签名。exe 也还没有代码签名，首次运行可能遇到 SmartScreen。

---

<div align="center">
<sub>wanyaAuto 1.0.15 · Windows 桌面程序 · 当前支持 IdolChamp</sub>
</div>
