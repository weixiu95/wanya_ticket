# 交给下一个模型的执行计划

> 生成时间：2026-12-16
> 项目路径：`c:\Users\Admin\Desktop\杂七杂八\wanya_ticket`（**含中文目录，注意编码**）
> 当前版本：`1.0.0`

---

## 一、先读这两份，别跳

| 文件 | 为什么必须读 |
| :--- | :--- |
| `HANDOFF.md` | 所有真机实证结论与踩坑记录（选择器、坐标、编码问题、广告类型） |
| `.ai_progress.md` | 项目规划与已完成/未完成清单 |

**读完再动手。** 上一轮最大的教训就是没读历史结论就重新猜坐标，浪费了大量时间。

---

## 二、当前真实状态（已核实，非推测）

### 已验证通过

```
npx tsc -p tsconfig.node.json --noEmit   → 0
npx tsc -p tsconfig.web.json --noEmit    → 0
npm test                                 → 60 个用例全通过
node scripts/dead-code.mjs               → PASS，无死代码
python db_manager.py --validate -f       → PASS
```

### 已完成的模块

| 模块 | 文件 | 行数 | 状态 |
| :--- | :--- | :--- | :--- |
| 投票红线护栏 | `src/main/safety/vote-guard.ts` | 286 | ✅ 完成 |
| 四类广告处理 | `src/main/automation/ad-handler.ts` | 627 | ✅ 完成，**未真机验证** |
| 轮盘技能 | `src/main/automation/idolchamp-roulette.ts` | 648 | ✅ 完成，**未真机验证** |
| 任务执行器 | `src/main/automation/task-runner.ts` | 215 | ✅ 完成 |
| IPC 通道 | `src/shared/ipc.ts` | 55 | ✅ 含 4 个 run 通道 |
| IPC 处理器 | `src/main/ipc/handlers.ts` | 243 | ✅ 已接入 TaskRunner |
| preload | `src/preload/index.ts` | 89 | ✅ 已暴露 run API |
| 共享契约 | `src/shared/api.ts` + `src/shared/run.ts` | 137 + 49 | ✅ 完成 |

### 关键配置（已按用户要求固定）

| 项 | 值 | 位置 |
| :--- | :--- | :--- |
| 版本号 | `1.0.0` | `package.json` |
| adb 端口 | **1317**（硬分配） | `src/shared/constants.ts` |
| Vite 开发端口 | **1217**（硬分配） | 同上 |
| 目标 App 包名 | `com.nwz.ichampclient` | `idolchamp-roulette.ts` |

---

## 三、绝对红线（最高优先级，不可协商）

> **获得的所有票，都不可以在任何地方进行投票行为。**

这条约束已用**双重机制**固化进代码，不要削弱它：

1. **点击用途白名单**：`adb.tap()` 的 `purpose` 参数是必填项，且必须是
   `dismiss-popup` / `open-earn-entry` / `watch-ad` / `ad-interaction` /
   `claim-reward` / `scroll` 之一。非法用途直接抛错。
2. **投票语义黑名单**：`vote-guard.ts` 里有多语言关键词
   （投票/vote/투표/投票する/ballot），命中即拒绝，即使误入白名单也不放行。
3. **安全元素白名单**：只有明确属于「攒心」流程的元素才允许点击，未知元素一律拒绝。

**任何新增的点击代码都必须传 purpose，且不允许往白名单里加投票类用途。**

---

## 四、必须补完的缺口（按顺序）

### 缺口 1：界面没有任务运行 UI（最紧急）

**现状**：`src/renderer/` 下只有设备连接相关组件，用户看不到「开始」按钮。

**要做的**：

1. 新建 `src/renderer/hooks/useTaskRun.ts`
   - 管理运行状态（idle/running/stopping）
   - 订阅 `window.wanya.run.onProgress`
   - 暴露 `start()` / `stop()` / 进度数据

2. 新建 `src/renderer/components/TaskPanel.tsx`
   - 技能卡片：名称 / 说明 / 预估耗时
   - 次数选择器（1~10，默认 10）
   - 开始 / 停止按钮
   - 实时进度：阶段文案 + `第 N / 共 M 次` + `已得 X 颗心`
   - 未连接设备时禁用并提示

3. 挂进 `src/renderer/App.tsx`
   - 位置：设备卡片之下、机型引导之上
   - 理由：这是用户的核心目标，要显眼

**样式**：复用 `src/renderer/styles.css` 里已有的 `.card` / `.btn--primary` / `.badge` 等类，不要引入 UI 库。

### 缺口 2：真机验证（最关键，决定项目成败）

**这是上一轮失败的根本原因——代码写完从没在真机上跑通过。**

必须分阶段验证，**每一步连续通过才往下走**：

#### 阶段 A：首页 → 打开轮盘（3 次全成功才继续）

```bash
npm run dev   # 端口 1217
```

前置条件（必须确认）：
- 手机用数据线连着，已授权 USB 调试
- 手机上 VPN / 加速器已开
- IdolChamp 已打开并登录，**停在首页**

验证点：
1. 像素定位能否找到 3 个蓝色任务图标（预期坐标 `(223,1892) (621,1889) (1007,1893)`）
2. 点击中间那个后，`id/wv_main_wheel` 是否出现
3. 连续跑 3 次，记录每次成功/失败

**如果失败**：立刻截图存证，检查是不是不在首页（例如停在广告页或排行榜页）。不要猜，要用证据判断。

#### 阶段 B：点广告 → 关闭广告（3 次全成功才继续）

验证点：
1. 点 `id/tvJoin` 后广告是否启动
2. 广告类型识别是否正确（video / quiz / game / download）
3. 5 分钟内能否关闭
4. 关闭后是否回到轮盘页

#### 阶段 C：完整跑 1 次，读到奖励数值

验证点：
1. 转盘动画结束后，`id/tvReward` 是否可读
2. 读到的数值是否合理（1~100）
3. `id/btnOk` 点击后是否正常关闭

**只有 A→B→C 全部通过，才算自动化真正做成了。**

### 缺口 3：重新打包

```bash
# 注意：必须先结束所有 adb 进程，否则 sync-adb 会报 EBUSY
Get-Process adb -ErrorAction SilentlyContinue | Stop-Process -Force
npm run package
```

产物：`release\wanyaAuto.exe`

---

## 五、广告处理策略（已按用户要求实现，验证时对照）

用户明确要求：**不到万不得已绝不重启 App**（重启会丢失本次奖励）。

| 广告类型 | 判定特征 | 处理策略 |
| :--- | :--- | :--- |
| 普通视频 | 无特殊标识 | 等 30s 后找右上角/左上角小热区点 X |
| 答题广告 | `id/question-text`、`id/options-grid` | **必须答题推进**，内置约 25 词的中英词库匹配 |
| 小游戏 | `id/game`、`SurfaceView` | **先等 45s 看是否自动结束**；不行才在画面中部随机点击 |
| 下载广告 | 有「下載/install」按钮 | **点下载 → 等左上角出现 Google Play 图标 → 点它 → X 出现** |

**下载广告那条是用户亲自发现的有效路径，已实现在 `handleDownloadAd()`。**

总超时：5 分钟（不是之前的 2 分钟）。

---

## 六、已知限制（不要浪费时间重试）

| 限制 | 说明 | 应对 |
| :--- | :--- | :--- |
| 首页 `uiautomator dump` 失效 | 轮播动画导致永远等不到 idle，重试 6 次+`--compressed` 都无效 | 已改用像素定位，不要再去试 dump |
| `exec-out screencap` 破坏 PNG | Windows 下 CRLF 转换，宽度会变成荒谬值 | 已用「手机存图 → pull」两步法 |
| 广告是本 App 内 Activity | 包名始终是 `com.nwz.ichampclient` | 必须用 Activity 名判断，不能用包名 |
| PowerShell 管道编码 | 中文路径会乱码 | 已修复（`-EncodedCommand` + `UTF8Encoding $false` + 分号分隔） |

---

## 七、禁止事项

1. **不要引入新依赖**（需用户批准）。当前依赖已够用。
2. **不要为了「让测试通过」而放宽红线约束**。
3. **不要在没跑通上一阶段时堆新功能**——这是上一轮的核心错误。
4. **不要盲点坐标**。找不到明确的关闭热区就等待，盲点会点进广告内容。
5. **不要一遇到广告卡顿就重启 App**，要等满 5 分钟。

---

## 八、验证命令速查

```bash
npm run dev              # 开发（自动清理 1217 端口）
npm run typecheck        # 双侧类型检查
npm test                 # 60 个单元测试
node scripts/dead-code.mjs   # 死代码可达性检查
npm run db:validate      # 数据库结构一致性
npm run package          # 打 exe（先 kill adb）
```

---

## 九、一句话总结

**代码骨架已经完整，缺的是「界面入口」和「真机验证」。**

下一步只需要做三件事：补 UI → 真机跑通 → 打包。不要重写架构，不要重新调研广告策略（已经查清了），不要碰红线约束。
