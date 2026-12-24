# WorkBuddy 工具箱

一个给 WorkBuddy 桌面端用的本地小工具：网页面板，加上同名命令行。
每日签到、派猫猫旅行、多账号切换、对话迁移、积分接力，以及积分余额和本机用量查看，都在同一个面板里完成。

![总览](docs/screenshots/overview.png)

> 非官方工具，与 WorkBuddy 官方无关。功能依赖客户端的本地登录凭据与官方接口，客户端大版本更新后可能失效。

## 截图

- 在总览卡片的下拉里切到「派猫猫旅行」：看各账号旅行状态与自动领取说明（自动签到和自动派猫可在左下角「设置 → 总览」分别开关，默认执行时间也可改）

  ![派猫猫旅行](docs/screenshots/overview-travel.png)

- 账号与接力：账号卡区分「读取成功 / 读取失败 / 已确认未授权 / 暂未检查」

  ![账号与接力](docs/screenshots/accounts.png)

- 深色主题

  ![深色主题](docs/screenshots/overview-travel-dark.png)



## 功能

**签到与成长中心**

- 每日签到：先查状态再领取，幂等，可一次签全部账号。
- 派猫猫旅行：看各账号的旅行状态、手动派出 / 领取奖励。自动流程默认开启且可分别开关：自动签到（`auto_checkin`）和自动派猫（`travel_auto_enabled`）互不影响，每天登录后和每日固定时刻（`travel_time`，默认 08:00，可在左下角「设置 → 总览」修改）执行已开启的任务，派出后约 4 小时 10 分统一领取一波，不轮询接口；关闭自动派猫后，已经在外面的猫到期仍会帮你领回；当天没领到的下次打开电脑会先补领。
- 登录自启（可选）：登录 Windows 后由守护进程自动完成上面这套自动任务，并补跑当天遗漏的任务。

**多账号**

- 绑定：把当前登录账号的登录态存成快照，起个名字。
- 一键切换：关闭 WorkBuddy、写入目标账号登录态、再启动它；界面上按阶段显示进度，后台失败会如实回报。
- 重新登录：浏览器授权 + 本地轮询，核对账号一致后才入库；失败账号直接在面板上点「重新登录此账号」，不必回客户端重登。
- 单账号重试：只重新检查一个账号，不影响其他账号、不切换。

**对话与接力**

- 对话迁移（界面分「复制与移动 / 来源与版本 / 分组跟随 / 历史与恢复」四个页签）：复制副本与移动过去分开（复制生成新会话 ID、原账号保留、继承历史不计入 Token/积分统计）；查看同一对话在各账号的来源、流转记录与内容差异，把较新的内容补到另一份；会话分组跟随切号或积分接力（手动切号/积分接力独立开关、冲突处理方式与随附数据按组设置）；按批次撤销（移入回收文件夹可找回）与「仅重试切换」。
- 积分接力（「账号与接力」里合并为一张卡，手动与自动共用同一套安全规则）：按「临期优先」给账号排序，手动可勾选范围或选全部、可选复制或移动（指定目标账号时不受自动阈值卡限制），也可开启「自动值守」让守护进程定时检查余额。
- 自动值守（默认关闭）：开启后约 1 分钟宽限才开始第一次检查（不会一打开就重启客户端），不重启后台守护进程即可生效；触发时把当前号本地对话移交给余额够的下一站并换登录重启，遇到分组「先暂停问我」冲突会安全跳过本次，面板卡片上会显示最近一次记录。

**用量与面板**

- 积分余额、到期批次、订阅类型。
- 本机 Token 用量：按天统计、按模型/技能/工具拆解、月历热力图。
- 对话检索：上下文洞察默认进入「会话与检索」子页，会话列表就在第一屏（「用量与统计图表」放在第二个子页签，点里面的技能/工具/命令会跳回会话列表筛选）。点「对话检索」按关键词跨全部账号搜对话正文（按会话聚合、高亮片段），可限定时间范围。面板不内置大模型，点「复制给 AI 检索」把提示词交给对话里的 Agent，用 `search` 命令做语义筛选和汇总。
- 查看会话与互通跳转：每个会话卡片右下角有「查看会话」「副本与来源」「迁移」三个按钮——「查看会话」打开全文阅读器（目录跳转、关键词查找，Esc 关闭）；「副本与来源」直接打开这篇在「对话迁移 → 来源与版本」的详情抽屉；「迁移」跳到「复制与移动」并自动勾选。反过来，详情抽屉里每份本地副本都有「阅读全文」按钮，来源与版本搜索框旁的「搜聊天正文 →」能把关键词直接带到上下文洞察搜正文。

## 环境要求

- Windows 10 / 11
- WorkBuddy 桌面端（已在 5.13.2 上验证），并且已经在客户端登录过至少一个账号
- Python 3.8 及以上（只用标准库，不需要 `pip install` 任何东西；开发环境为 3.13）

## 安装与启动

不想自己敲命令？把下面这段话复制给你常用的 AI 助手（WorkBuddy 等），让它来装：

```
帮我安装 WorkBuddy 工具箱：把 https://github.com/TAROLRO/workbuddy-toolbox 克隆到本机，照着仓库 README 的「安装与启动」运行 install.ps1（-Mode both -Autostart -StartUI），完成后把面板地址告诉我，失败就把报错原文贴给我。
```

### 三步装好

**第 1 步：先跑起来**

```powershell
git clone https://github.com/TAROLRO/workbuddy-toolbox.git
cd workbuddy-toolbox
.\install.ps1 -StartUI
```

装到 `%LOCALAPPDATA%\WorkBuddyToolbox` 并自动打开面板 `http://127.0.0.1:8765/`。到这里签到、看积分、切号就能用了。

以后想再打开面板：

```powershell
& "$env:LOCALAPPDATA\WorkBuddyToolbox\scripts\wb_toolbox.py" ui start --open
```

**第 2 步（可选）：开机自动签到**

```powershell
.\install.ps1 -Autostart
```

注册两个登录自启任务并立即启动：`WorkBuddyToolbox-Web`（登录后拉起面板服务）和 `WorkBuddyToolbox-Daemon`（按设置里的开关在登录后与每日默认时间自动签到、派猫并在约 4 小时 10 分后统一领取，也做自动接力的定时检查）。

**第 3 步（可选）：在 WorkBuddy 对话里用自然语言**

```powershell
.\install.ps1 -Mode plugin
```

把插件复制到 `%USERPROFILE%\.workbuddy\plugins\marketplaces\workbuddy-plugins-local\workbuddy-toolbox`。然后重启 WorkBuddy，在插件页安装 / 启用「WorkBuddy 工具箱」，对话里说「打开工具箱面板」。

插件页里一直看不到它的话：在插件页把本地插件目录 `%USERPROFILE%\.workbuddy\plugins\marketplaces\workbuddy-plugins-local` 添加进来，再重新打开插件页。

> 整个仓库本身就是一个合法的插件目录。想改代码的话，直接把仓库放在上面那个路径里用就行，不用再复制。

### 两种形态的区别

| | 作为 WorkBuddy 插件 | 作为独立工具 |
|---|---|---|
| 怎么用 | 在 WorkBuddy 对话里说「帮我签到」，或直接跑命令行 | 浏览器里打开面板，或直接跑命令行 |
| 需要 | WorkBuddy 桌面端 | Python + 本机在 WorkBuddy 客户端登录过 |
| 网页面板、命令行 | 有 | 有 |
| 对话里的自然语言触发 | 有 | 没有 |

只想用面板和命令行，第 1 步就够了；还想在对话里说一句话就签到，再做第 3 步。两种装法共用 `~/.workbuddy/toolbox/` 里的账号数据，也可以一次装完：`.\install.ps1 -Mode both -Autostart -StartUI`。

### 更多参数

| 参数 | 作用 |
|---|---|
| （不带参数） | 装到 `%LOCALAPPDATA%\WorkBuddyToolbox`，重复执行即覆盖更新 |
| `-StartUI` | 装完立刻启动面板并打开浏览器 |
| `-Autostart` | 注册两个登录自启的计划任务并立即启动 |
| `-Mode plugin` | 装成 WorkBuddy 插件（`-Mode both` = 插件和独立工具一起装） |
| `-TargetDir <路径>` | 换一个安装目录 |
| `-Port <端口>` | 面板端口，默认 8765 |
| `-Uninstall` | 卸载：停掉任务和进程、删除安装目录；`~/.workbuddy/toolbox/` 里的账号数据保留不动 |

`-Autostart` 也可以和 `-Mode plugin`（或 `-Mode both`）一起用，这时计划任务指向插件目录里的脚本。

安装脚本会自己找 Python 3.8+：依次看 `python` / `python3` / `py -3` 启动器、常见安装目录，以及 WorkBuddy 自带的 Python。

如果 PowerShell 提示「无法加载文件 install.ps1，因为在此系统上禁止运行脚本」，改用：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

（后面要加参数就接在 `-File .\install.ps1` 后面。）

### 更新

```powershell
git pull
.\install.ps1                # 独立工具：重跑一遍即可，计划任务还指向同一个目录，不用重装
.\install.ps1 -Mode plugin   # 插件：重新复制一遍，重启 WorkBuddy 后在插件页重装
```

账号绑定、快照、日志都在 `~/.workbuddy/toolbox/`，重装或更新不会动它们。

## 使用

**第一次用**：第一次打开面板（或升级到 v1.5.0 后首次打开）会自动弹出 3 步新手引导，按你的习惯选好自动签到/派猫开关与默认时间、默认复制还是移动、界面简洁程度后点「完成设置，开始使用」即可；暂时不想配可以点「稍后再说」，本版本不会再自动弹。之后在 WorkBuddy 客户端登录常用账号 → 打开面板「账号与接力」点「绑定当前账号」，换号登录后再绑一次就能来回切号、搬对话。

**左下角「设置」（齿轮图标）**：左侧共 5 个页签——
- **通用**：设置界面主题（**白天 / 黑夜 / 跟随系统**，点一下立即换肤并自动记在本机浏览器；选「跟随系统」时，Windows 切换深浅色后页面自动跟着变，和右上角主题按钮同步）和**检查更新**（只读查询 GitHub 最新版本与最新提交，不会自动下载或改文件；发现新版本可一键「复制给 AI 帮我更新」，把复制出的说明粘贴到 WorkBuddy 对话里让 AI 帮你安全更新）。
- **总览**：开关自动签到、开关自动派猫、修改派猫默认时间（管后台自动任务，总览里的手动按钮随时可用）。
- **账号与接力 / 上下文洞察**：占位页，放对应页面的直达入口（常用操作直接在对应页面完成）。
- **对话迁移**：默认复制还是移动、默认只看本地对话、默认一起带过去的数据（所在空间/连接器配置/长期记忆/定时自动化任务/云端同步映射）、切号与接力时是否默认带上跟随分组、是否显示技术细节（编号/哈希/来源标签，默认关即简洁模式）、是否隐藏左下角客户端状态小卡片；底部可恢复默认值或重新打开新手引导。

所有设置保存在 `~/.workbuddy/toolbox/config.json`，守护进程 20 秒内自动按新设置运行，不用重启。

两种形态用的是同一个 `wb_toolbox.py`：

- 插件方式：`skills\workbuddy-toolbox\scripts\wb_toolbox.py`（对话里由技能调用）
- 独立工具：`%LOCALAPPDATA%\WorkBuddyToolbox\scripts\wb_toolbox.py`

**面板**：四个主页面——总览、账号与接力（含合并后的「积分接力」卡）、上下文洞察（内含「会话与检索 / 用量与统计图表」两个二级页签）、对话迁移（内含「复制与移动 / 来源与版本 / 分组跟随 / 历史与恢复」四个二级页签）。危险操作（切换、迁移、复制、撤销、接力）都有确认弹窗，默认焦点在「取消」，未勾选任何对话时绝不执行迁移。

**命令行**（输出 JSON，用 `ok` 判断成败）：

| 命令 | 作用 |
|---|---|
| `status` | 当前账号、积分余额、到期批次、今日签到 |
| `usage --days 7` | 本机用量统计 |
| `checkin --all` | 全部账号签到 |
| `travel status` | 各账号的派猫猫旅行状态（只读） |
| `travel depart [账号]` / `travel claim [账号]` | 手动派出 / 领取奖励 |
| `travel auto status` | 查看自动签到/自动派猫开关、默认时间与待领取状态 |
| `travel auto on` / `travel auto off` | 开启 / 关闭自动派猫（不影响已在外猫的自动领回与总览手动按钮） |
| `travel auto --time 08:00` | 修改每天自动执行的默认时间（HH:MM） |
| `settings` | 查看全部面板设置（开关、默认时间、对话迁移偏好等） |
| `settings set --json '{"auto_checkin":false}'` | 修改指定设置项（与面板「设置」同一套校验，保存即生效） |
| `check-update` | 只读检查 GitHub `main` 是否有新版本（私有仓库需本机 `gh` 已登录；只查询不改文件） |
| `search <关键词...>` | 跨全部账号搜对话正文（`--all` 不限时间，`--sid` 列出某会话消息） |
| `accounts list` | 已绑定账号与当前登录账号 |
| `accounts bind <名字>` | 把当前登录账号存成快照 |
| `accounts switch <名字> [--follow-groups\|--no-follow-groups]` | 切换到指定账号（会重启 WorkBuddy；默认按设置里的切号跟随开关跟随分组，显式参数优先） |
| `accounts probe <名字>` | 只重新检查一个账号 |
| `accounts login start --account <名字>` | 发起重新登录，拿到授权链接后用 `login poll <loginId>` 轮询 |
| `sessions list` / `sessions migrate --to <账号> --ids ... [--mode move\|copy]` | 对话列表 / 移动归属或复制副本 |
| `sessions rollback [--op-id ID\|--manifest 路径] [--dry-run]` | 按批次哈希守卫回滚（可指定任意批次或预演） |
| `lineage overview` / `lineage passport <ID>` / `lineage scan` / `lineage diff --a A --b B` | 三口径血缘账本 / 会话护照 / 重算指纹 / 五态差异对比 |
| `lineage fast-forward --from-sid A --to-sid B` / `lineage batches` | 线性领先副本无损快进落后副本 / 批次列表 |
| `groups list` / `groups save --json ...` / `groups preview` / `groups run` / `groups delete <ID>` | 会话分组规则增删查、预演与立即同步到目标（不切登录态） |
| `pool` / `relay plan` | 积分池与接力顺序 |
| `relay now [--to 名] [--ids ... \| --all] [--mode move\|copy]` | 立即交接并切换（显式指定 `--to` 不受自动阈值限制，会重启客户端） |
| `relay auto on [--threshold 30] [--every 5]` / `off` / `status` | 开关自动值守（热读生效不重启守护进程，开启后 1 分钟宽限再首查，遇「先暂停问我」冲突安全跳过） |
| `doctor --online` | 环境与链路自检 |
| `ui start` / `ui status` / `ui stop` | 面板服务 |

**自然语言**（装了插件时）：「帮我签到」「切换到小号」「重新登录这个账号」「把对话迁移到小号」「看看积分池」。

## 数据与隐私

- 账号快照：`~/.workbuddy/toolbox/accounts/`；备份：`~/.workbuddy/toolbox/backups/`；日志：`~/.workbuddy/toolbox/logs/`
- 数据文件：`lineage.db`（对话血缘、内容哈希、分组规则与批次的 sidecar 账本，不改 WorkBuddy 原生表结构）、`recycle/`（回滚时移入回收的克隆文件，可恢复，不物理删除）、`insights.db`（上下文洞察与全文检索索引，只存本地转录的统计与提取出的用户/助手文本）、`travel-auto.json`（自动旅行的待领取记录与最近结果）、`relay-auto.json`（自动接力的最近触发/跳过记录）、`config.json`（开关与偏好设置）
- 令牌只在内存里解密用于请求官方接口，不打印、不写日志。面板接口不返回任何令牌。
- 备份文件里含登录态，**不要外发或提交到仓库**。
- 切换账号时会把服务端轮换后的新令牌重新封装写回该账号自己的快照（用客户端同一套本机密钥），全程不产生明文落盘。

## 目录结构

```
workbuddy-toolbox/
├─ install.ps1                          安装脚本：装成插件 / 独立工具 / 注册登录自启
├─ .codebuddy-plugin/
│  └─ plugin.json                       插件清单
├─ ai.workbuddy/
│  └─ assets/icon.svg                   插件图标
├─ skills/workbuddy-toolbox/
│  ├─ SKILL.md                          技能说明（让 Agent 知道何时、怎么调用）
│  ├─ references/errors.md              错误码与处理方式
│  ├─ scripts/wb_toolbox.py             主程序：命令行 + 本地服务 + 账号/签到/迁移/接力
│  ├─ scripts/wb_insights.py            上下文洞察的本机统计
│  ├─ scripts/wb_lineage.py             血缘账本、指纹五态、复制/移动引擎、分组随迁与哈希回滚
│  └─ web/                              面板前端（index.html + app.js/app.css + settings.js/settings.css）
├─ docs/screenshots/                    README 截图
├─ docs/mock/                           截图用的演示页面与生成脚本（数据全部虚构）
├─ README.md
└─ LICENSE
```

## 常见问题

- **切换后客户端还是未登录**：先看 `~/.workbuddy/toolbox/logs/switch.log` 里的 `verify FAILED`；账号卡上点「重新登录此账号」通常能解决。
- **账号显示「已确认未授权」**：快照里的登录态已被服务端拒绝，点「重新登录此账号」重新授权。
- **面板打不开**：`ui status` 看服务是否在跑；端口冲突时用 `ui start --port 8766`。
- **签到返回 `AUTH_REJECTED`**：登录失效，重新登录该账号后再试。
- **`install.ps1` 找不到 Python**：先在终端确认 `python --version` 能输出版本号（3.8 及以上），再重开一个终端重试。

## 许可

MIT，见 [LICENSE](LICENSE)。
