# wanyaAuto 交接文档

> 写给接手的 AI 模型。本文件只记录**在真机上验证过的事实**，不写推测。
> 最后更新：2026-12-16

---

## 一、当前交付物的真实能力边界

### exe 现状

`release\wanyaAuto.exe`（116.96 MB，electron-builder portable 目标）

**能做的事（已实测）**：
- 双击启动，无需安装 Node / adb
- 识别已授权安卓设备，展示机型 / 分辨率 / 系统版本 / 前台包名
- 按品牌给出开发者选项设置引导（小米/华为/荣耀/OPPO/vivo/三星/一加/realme/魅族）
- 检测并一键结束冲突的其它 adb 进程
- 抓取手机截图并显示在界面
- 读取 UI 树并展示节点（text / resource-id / bounds / clickable）
- 打开日志目录、用户数据目录

**绝对不能做的事**：
- 不会自动点任何按钮
- 没有任何 IdolChamp 自动化逻辑
- 没有大模型接入
- 没有强制更新

### 为什么界面上看不到「开始」「技能」按钮

这是**已核实的结论**，不是猜测：

| 核对项 | 结果 |
| :--- | :--- |
| `src/main/index.ts` 的 import 列表 | 只 import 了 `core/`、`device/`、`ipc/`，**没有** import `runner/skill-runner` |
| `src/shared/ipc.ts` 的通道清单 | 只有 13 个设备/系统通道，**没有** `run:start` / `run:stop` |
| `dist/main/index.js` 产物内容 | 不含 `tvJoin`、`wv_main_wheel`、`AppLovinFullscreen`、`beeswax` 任一字符串 |
| `dist/renderer/assets/*.js` 产物内容 | 含「设备调试」「抓取截图」，**不含**「任务」「技能」「开始」 |

**也就是说**：`src/main/apps/` 和 `src/main/runner/` 这两套代码虽然写完了、也通过了类型检查，但**从未被任何生产代码引用**，esbuild 打包时被 tree-shaking 完全剔除。

---

## 二、已删除的死代码（本次收尾处理）

以下文件在交接时已被删除，原因是经**可达性分析**确认从未接入主流程、无任何引用：

```
src/main/apps/types.ts              技能契约（190 行，无人引用）
src/main/apps/ad-handler.ts         通用广告处理（206 行，无人引用）
src/main/apps/skill-context.ts      技能上下文（321 行，无人引用）
src/main/apps/registry.ts           App 注册表（49 行，无人引用）
src/main/apps/idolchamp/index.ts    轮盘技能（410 行，无人引用）
src/main/apps/idolchamp/home-locator.ts  像素定位（153 行，无人引用）
src/main/runner/skill-runner.ts     任务执行器（290 行，无人引用）
src/shared/run.ts                   运行事件类型（100 行，无人引用）
scripts/run-idolchamp.mjs           第一版自动化脚本（有已知缺陷）
```

**共删除约 1719 行未被引用的代码。**

**为什么删而不是留着**：它们给人「功能已完成」的错觉，实际上既不能用也没测过。留着比删掉更有害。

**如何验证删除是否正确**：运行 `node scripts/dead-code.mjs`，它从三个真实入口
（`src/main/index.ts`、`src/preload/index.ts`、`src/renderer/main.tsx`）
做 import 图遍历，列出所有不可达文件。

**如果后续要重做自动化**：可参考 git 历史恢复这些文件，但**不要直接复用**——
它们的核心假设（用 UI 树定位首页元素）已被证实不成立，详见第四节。

### 唯一保留的「未接入」文件

```
src/main/device/human.ts    拟人化延迟实现（197 行）
```

保留理由：这是用户明确要求的「1-6 秒随机延迟」，`human.test.ts` 有 16 个用例
全部通过（验证了区间裁剪、高斯分布、坐标不越界、可中断休眠）。
它目前无调用方，是因为**还没有任何自动化动作可以套用它**。
已加入 `dead-code.mjs` 的 `RETAINED_UNWIRED` 白名单，并在下文明确标注。

**不要误以为它已在 exe 里生效——没有。**

---

## 二之二、本仓库实际存在但**尚未实现**的功能

以下是用户需求中明确提到、但代码里**完全不存在**的部分：

| 需求 | 状态 |
| :--- | :--- |
| IdolChamp 轮盘自动化 | ❌ 未实现（仅有一个外部脚本 `scripts/auto-idolchamp.mjs`，跑不稳） |
| 星星广告 / 5星兑换 / 捐赠 | ❌ 未开始 |
| 大模型接入与密钥配置 | ❌ 未开始 |
| 强制更新（引导壳 + 载荷分离） | ❌ 未开始 |
| 多 App 扩展机制 | ❌ 相关代码已删除（见上节） |
| 任务执行页（勾选技能、进度、暂停停止） | ❌ 未开始 |
| 拟人化延迟生效 | ⚠️ 已实现但未接入（`human.ts`） |

---

## 二之三、`scripts/auto-idolchamp.mjs` 的现状

这是唯一尝试过真机自动化的脚本，**不属于 exe 的一部分**，独立运行：

```bash
node scripts/auto-idolchamp.mjs --probe        # 只识别当前状态
node scripts/auto-idolchamp.mjs --spins 1      # 跑 1 次
```

**能做到**：
- 状态识别（HOME / ROULETTE / AD / REWARD / POPUP）在实测中准确
- 首页三个任务图标像素定位准确（`(223,1892) (621,1889) (1007,1893)`）
- 能点开轮盘页、能点「观看广告」按钮
- 能读到奖励弹窗的 `id/tvReward` 数值（曾成功读到 `8`）

**做不到（最后一次实测结果）**：
- 广告关闭失败。120 秒内始终找不到关闭热区，最后强制重启 App 收场
- 根本原因未查清：可能该广告是「可试玩」型（本身没有 X），也可能是关闭热区不在右上角

**日志证据**（2026-12-16 15:56-15:59）：
```
当前状态: HOME → 识别到 3 个任务图标，点中间那个 (621,1889)
→ 状态: ROULETTE → 点「觀看廣告並玩輪盤」
→ 广告中，先等 30 秒
→ 暂未找到关闭热区，等待广告继续播放…（连续 16 次）
→ ⚠ 广告 120 秒仍未关闭，判定为卡死 → 强制重启 App
完成 0 次，获得 0 颗心
```

---

## 三、项目架构（实际有效的部分）

```
src/
├── main/
│   ├── index.ts                  主进程入口（单实例 → 路径 → 日志 → 清残留 adb → 数据库 → 窗口 → IPC → 轮询）
│   ├── core/
│   │   ├── app-meta.ts           版本号解析（不依赖 app.getVersion）
│   │   ├── db.ts                 SQLite（task_run / task_step / daily_stat 三表）
│   │   ├── error-page.ts         加载失败兜底页
│   │   ├── logger.ts             按天切分 + 10MB 滚动 + 敏感信息脱敏
│   │   ├── paths.ts              路径解析（多候选探测 adb）
│   │   └── process-scan.ts       Windows 进程扫描（含中文路径 UTF-8 处理）
│   ├── device/
│   │   ├── adb.ts                adb 驱动（端口 5038，两步法截图）
│   │   ├── device-service.ts     设备会话 + 轮询 + 就绪闸门 + 并发去重
│   │   ├── diagnostics.ts        诊断引擎 + 冲突检测（8s 缓存 + 后台预热）
│   │   ├── human.ts              拟人化延迟（高斯 1~6s）+ 坐标抖动 + 可中断休眠
│   │   ├── ui-parser.ts          UI 树解析/裁剪/定位（5 种策略）
│   │   └── vendor-guides.ts      9 个品牌的设置引导文案
│   └── ipc/handlers.ts           IPC（来源校验 + 参数白名单校验）
├── preload/index.ts              contextBridge 白名单暴露
├── renderer/                     界面（React 19 + 手写 CSS）
└── shared/                       主进程与界面共享类型
```

**技术栈**：Electron 45 / React 19 / TypeScript 7 / Vite 8 / esbuild / better-sqlite3

**常用命令**：
```bash
npm run dev          # 开发（自动清 3000 端口 → 构建 → Vite → Electron）
npm run build        # 完整构建
npm test             # 单元测试（60 个用例）
npm run smoke        # 界面冒烟测试，输出 dist/smoke.png
npm run package      # 打 exe（先 sync-adb，注意先 kill 掉 adb 进程否则 EBUSY）
npm run db:validate  # 校验数据库结构与 db/schema.sql 一致
```

---

## 四、真机实证结论（最重要，含全部踩坑记录）

> 关键截图与录像保存在 `docs/evidence/`：
> - `轮盘弹窗.png` —— 轮盘页完整布局，可看到 tvJoin 按钮与关闭 X
> - `广告全黑.png` —— 证明广告刚打开时截图是纯黑
> - `可试玩广告.png` —— 可试玩广告（英语题库）的实际样子
> - `首页任务区.png` —— 三个蓝色任务图标的位置
> - `操作录像.mp4` —— 一段真实操作录像（约 30 秒）

### 测试设备

| 项 | 值 |
| :--- | :--- |
| 品牌型号 | HONOR `MLY-AN00` |
| 系统 | Android 17 |
| 分辨率 | 1236 × 2664 |
| 密度 | Physical 560 / **Override 476**（必须优先用 Override） |
| 序列号 | `ABJR026830000542` |
| App 包名 | `com.nwz.ichampclient` |
| App 语言 | **繁体中文**（不是韩文） |

### 坑 1：`exec-out screencap` 在 Windows 下会损坏 PNG

```powershell
# 错误做法
adb -s $s exec-out screencap -p > shot.png
# 结果：文件 5.6MB，PNG 宽度被读成 218106368（荒谬值）

# 正确做法：两步法
adb -s $s shell screencap -p /sdcard/s.png
adb -s $s pull /sdcard/s.png ./shot.png
# 结果：1236x2664，PNG 魔数正确
```

代码里 `adb.ts` 的 `screenshot()` 已实现「先试 exec-out 校验魔数，失败回退两步法」，这个设计是对的。

### 坑 2：`uiautomator dump` 在 IdolChamp 首页完全失效

```
ERROR: could not get idle state.
```

**已尝试且全部无效的手段**：
- 重试 6 次
- `--compressed` 参数
- 关闭系统三项动画（`window_animation_scale` / `transition_animation_scale` / `animator_duration_scale` 全设 0）
- 等待更长时间

**原因**：首页顶部轮播图持续动画，uiautomator 永远等不到「idle」状态。

**唯一例外**：当图片加载失败（网络差）时轮播停止，dump 会成功。

**结论**：**不要假设首页 UI 树可用**。必须在 UI 树失败时降级到像素/坐标方案。

### 坑 3：广告是本 App 内的 Activity，包名判断永远失效

```
mCurrentFocus=Window{... com.nwz.ichampclient/com.applovin.adview.AppLovinFullscreenActivity}
```

广告由 **AppLovin SDK** 以独立 Activity 展示，但**包名仍是 `com.nwz.ichampclient`**。

因此 `foregroundPackage() === PACKAGE` 这个判断在广告期间**永远为 true**，会误判「广告已关闭」。

**正确判断方式**：看完整的焦点窗口字符串里是否含 `AppLovin` / `FullscreenActivity` / `Interstitial` / `RewardedVideo`。

```javascript
async function isAdShowing() {
  const win = await getFocusWindow();  // 返回完整 Window{...} 字符串
  return /AppLovin|FullscreenActivity|Interstitial|RewardedVideo/i.test(win);
}
```

### 坑 4：广告有两类，可试玩广告很难退出

**类型 A：普通视频广告**
- 播完后右上角出现 X
- 关闭热区实测 bounds `[1097,259][1177,339]`，中心 `(1137, 299)`
- **无 id、无 text、无 content-desc**，只能靠「右上角 + 小面积 + clickable」的组合特征定位

**类型 B：可试玩广告（playable）**
- UI 树里 `id=playable`、`id=root`、`id=options-grid`
- 是一个英语学习题库，要连续答题，进度从 A1 走到 A2、B1…
- **按返回键无效**（实测按了仍停留在广告）
- 答几题后会走到 endcard（`id=hookEndcard`、`id=card-en` 等），但仍不自动关闭
- **唯一可靠退出手段：`am force-stop` 重启 App**

```bash
adb shell am force-stop com.nwz.ichampclient
adb shell monkey -p com.nwz.ichampclient -c android.intent.category.LAUNCHER 1
```

### 坑 5：广告刚打开时截图全黑

点击广告按钮后约 3~5 秒内截图是纯黑（SurfaceView 尚未合成首帧）。
**不要看到黑屏就判断广告失败**，要按时间等待。

### 坑 6：PowerShell 管道编码会毁掉中文路径

Node 通过管道调用 `powershell.exe` 时，PowerShell 默认输出系统 OEM 代码页（中文 Windows 是 GBK），Node 按 UTF-8 解码 → 路径变乱码 → 路径比对永远失败。

**修复三件套**（`core/process-scan.ts` 已实现）：
1. 用 `-EncodedCommand`（Base64 UTF-16LE）传脚本，避免引号被重新解析
2. 脚本内 `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false`——**必须用 `UTF8Encoding $false`**，用 `[Encoding]::UTF8` 会带 BOM 导致 `JSON.parse` 失败
3. 多行脚本拼成单行时**必须用分号分隔**，只用空格会让 PowerShell 报语法错误

### 已确认的 UI 选择器（真机实测）

**首页启动活动弹窗**
| 元素 | resource-id | bounds |
| :--- | :--- | :--- |
| 今天停止觀看 | `id/tv_popup_today_not_show` | `[0,2373][390,2528]` |
| 關閉 | `id/iv_popup_close` | `[1056,2373][1236,2528]` |

**轮盘弹窗**
| 元素 | resource-id | bounds |
| :--- | :--- | :--- |
| 观看广告按钮 | `id/tvJoin`（text=`觀看廣告並玩輪盤`） | `[119,1916][1117,2053]` |
| 关闭 X | `id/ivClose` | `[546,2187][689,2330]` |
| 转盘本体 | `id/wv_main_wheel`（**WebView，内部不可读**） | `[127,714][1109,1696]` |
| 提示气泡 | `id/ivToolTip` | `[573,333][662,422]` |

**奖励结算弹窗**
| 元素 | resource-id | bounds |
| :--- | :--- | :--- |
| 奖励数量 | `id/tvReward`（如 text=`8`） | `[571,1142][664,1231]` |
| 確定按钮 | `id/btnOk` | `[211,1579][1025,1734]` |
| 关闭 X | `id/ivClose` | `[930,880][1073,1023]` |

**首页任务图标（无 id，靠像素定位）**
| 任务 | 实测中心坐标 |
| :--- | :--- |
| 出勤（蓝日历） | `(223, 1892)` |
| 輪盤（蓝转盘） | `(621, 1889)` |
| 玩遊戲（蓝手柄） | `(1007, 1893)` |

### 像素定位任务图标的可行参数

```javascript
// 扫描区间：屏幕高度的 62%~75%
const yStart = Math.round(height * 0.62);
const yEnd   = Math.round(height * 0.75);

// 蓝色判定
const isBlue = (r, g, b) => b > 140 && b - r > 50 && b - g > 20;

// 逐列统计蓝色像素，>3 即认为该列活跃；连续活跃列合并成簇；簇宽 <40px 丢弃
// 横向排序后取中间那个 = 轮盘
```

**注意**：区间不能放宽到 55%~75%，否则会把广告里的蓝色机器人（`y≈1600-1700`）误认为任务图标——这是之前失败的直接原因。

### 已跑通一次的完整流程

**有明确证据**：屏幕上出现过「恭喜！8 Ruby 已獲得」奖励弹窗，并成功读取 `id/tvReward` 的值为 `8`。

这说明「点广告 → 看广告 → 关广告 → 转盘 → 结算 → 读奖励」这条链路**技术上可行**。

但从「跑通一次」到「稳定跑 10 次」之间，还差大量状态处理工作（见第五节）。

---

## 五、失败复盘：为什么没做成

### 第一版脚本 `run-idolchamp.mjs` 的三个致命缺陷

1. **不看状态就点击**
   脚本从首页出发，但不检查当前到底在哪个页面。实测运行时 App 在广告页，脚本把广告里的蓝色机器人当成轮盘图标点了。

2. **用包名判断广告是否关闭**
   广告是本 App 内的 Activity，包名永远相同 → 误判「✓ 广告已关闭」，实际广告还在播。

3. **UI 树有 2~3 秒延迟**
   dump 完再点，页面已经变了。首页还直接 dump 失败。

### 第二版脚本 `auto-idolchamp.mjs` 有了状态机，但仍未稳定

改进点（这些是对的，保留用）：
- 先 `detectState()` 识别 `AD / REWARD / ROULETTE / POPUP / HOME / UNKNOWN`
- 用 Activity 名判断广告（`isAdShowing()`）
- 像素扫描区间收窄到 62%~75%
- 卡死时 `am force-stop` 重启

实测一次跑完的日志：
```
当前状态: HOME → 在首页，点开轮盘
识别到 3 个任务图标，点中间那个 (621,1889)
→ 状态: ROULETTE → 点「觀看廣告並玩輪盤」
→ 广告中，等待 30 秒 → 兜底坐标点 8 次 → 广告已结束
→ 等待转盘结算 → ⚠ 未检测到奖励弹窗
```

**失败点**：广告结束后没等到奖励弹窗。原因未查清——可能是广告还没真正结束（兜底坐标点的是广告内容的某个区域），也可能是转盘页需要先点掉某个中间态。

### 核心教训

**问题不在技术不可行，而在于「状态识别不够完整」。**

每加一个状态都要真机验证，而每次验证要花 1~3 分钟（等 30 秒广告 + 各种超时）。这个循环太慢，导致我不断在没有验证的情况下堆代码，越堆越偏。

---

## 六、如果继续做，建议的路线

### 必须改变的方法

1. **先录屏，再写代码**
   让用户手动完整操作一遍（或 AI 触发一轮），同时用 `adb shell screenrecord` 录像 + 每 1 秒抓一次截图。用真实帧序列反推状态机，而不是猜。

2. **状态机优先于流程**
   先把「首页 / 轮盘页 / 广告 / 奖励弹窗 / 未知」五种状态的识别做到 100% 准确，再谈点击。

3. **一次只验证一个状态转换**
   例如只验证「首页 → 轮盘页」这一个转换，连续跑 20 次全部成功，再往下做。不要一次写完整流程。

4. **避免可试玩广告**
   在 App 内看广告前，无法预知是视频广告还是可试玩广告。可以考虑：
   - 检测到 `id=playable` 立即 `force-stop` 重启（放弃这次机会，但保证不卡死）
   - 或研究是否能在广告选择层面规避（通常做不到）

### 未解决的问题清单

| 问题 | 状态 |
| :--- | :--- |
| 广告结束后如何可靠检测奖励弹窗 | ❌ 未解决 |
| 可试玩广告如何在拿到奖励的前提下退出 | ❌ 未解决（目前只能放弃） |
| 轮盘每天剩余次数如何读取 | ❌ 未解决（`wv_main_wheel` 是 WebView） |
| 转盘奖励是否被正确发放 | ⚠️ 仅见过一次成功 |
| 多台设备并发 | ❌ 未开始 |
| 大模型兜底决策 | ❌ 未开始 |
| 强制更新（引导壳 + 载荷分离） | ❌ 未开始 |
| 第二款 App 接入 | ❌ 未开始 |

---

## 七、其它 App 的信息（用户提供）

`各软件投票教程/idolchamp教程.pdf` 内容摘要：

- 粉色爱心（CHAMSIM）获取方式：
  1. 首页轮盘看广告可转 **10 次**，随机获得爱心
  2. 轮盘旁小游戏看广告可玩 **10 次**。打地鼠通关第 4 关可得 10 颗心；第二个拍照游戏 7 关全通得 8 颗心
  3. 右上角「更多获取方式」最下方看广告得星星，**5 星换 1 颗粉心**
  4. 首页下滑到「明星捐赠」可捐心，**5 的倍数**
  5. 商店可直接购买（等优惠活动）

- 用户要求：**暂时不用投票，大家攒票就好**

---

## 八、环境信息

| 项 | 值 |
| :--- | :--- |
| OS | Windows 10.0.26200 |
| Node | v22.18.0 |
| npm | 10.9.3 |
| Python | 3.12.10 |
| Android SDK platform-tools | 37.0.1（已同步到 `resources/platform-tools/`） |
| 项目路径 | `C:\Users\Admin\Desktop\杂七杂八\wanya_ticket`（**含中文目录**） |
| Git 远程 | Gitee，`master` 分支 |

**重要**：项目路径含中文，任何涉及 PowerShell 路径处理的地方都要注意编码问题（见坑 6）。

---

## 九、代码里已验证有效、值得保留的设计

1. **`adb.ts` 的两步法截图**——正确处理了 exec-out 损坏 PNG 的问题
2. **`human.ts` 的高斯延迟**——1~6s 裁剪，比均匀分布更像真人
3. **`human.ts` 的 `InterruptibleSleeper`**——让停止能在 100ms 内生效
4. **`logger.ts` 的脱敏**——密钥/Token/手机号/邮箱写盘前替换
5. **`process-scan.ts` 的三件套**——PowerShell 编码问题的完整解法
6. **`device-service.ts` 的就绪闸门 + 并发去重**——避免诊断与轮询互相拖慢
7. **`diagnostics.ts` 的冲突检测缓存**——PowerShell 很贵，8s 缓存 + 后台预热
8. **`ui-parser.ts` 的裁剪**——保留节点数压到原始的 5% 左右
9. **`app-meta.ts`**——不依赖 `app.getVersion()`（它在某些入口下返回 Electron 版本）

---

## 十、给接手模型的一句忠告

**这个项目不缺口号，缺验证。**

我已经犯过的错误是：写了 2000 行「看起来正确」的自动化代码，却一次完整流程都没跑稳。真正的路径是——把「首页点开轮盘」这一件事连续跑通 20 次，再往下走一步。

每次改动都要在真机上跑，跑完看截图确认，不要靠日志里的「✓」判断成功（我写的「✓ 广告已关闭」就是个错误判断）。
