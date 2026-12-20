---
name: workbuddy-toolbox
description: WorkBuddy 桌面端的本地工具箱技能：每日签到、派猫猫旅行（手动或自动派出/定时领取）、对话全文检索与查看会话、多账号绑定与一键切换、账号重新登录（OAuth 浏览器授权）、对话与完整数据迁移、积分池与积分接力、积分与本机用量查看、本地网页面板、开机自启签到。当用户提到 WorkBuddy 的签到、积分、余额、到期时间、用量、切换账号/切号、绑定账号、登录失效/重新登录、派猫猫旅行、自动派猫猫、对话迁移、积分接力/积分池、打开工具箱面板/界面/点按钮操作、安装开机自动签到、搜索/查找历史对话内容、按语义翻找以前的聊天记录时使用。典型说法："帮我签到"、"每日自动签到"、"开机自动签到"、"派猫猫旅行"、"派出猫猫"、"领取旅行奖励"、"开启自动派猫猫"、"看看猫猫旅行状态"、"绑定这个账号"、"切换到小号/切号"、"重新登录这个账号"、"这个账号登录失效了"、"看看我的积分/用量/余额/到期时间"、"打开工具箱面板/界面"、"我要点按钮操作"、"把对话迁移到另一个账号"、"一键迁移全部对话"、"选择对话迁移"、"完整迁移账号数据"、"积分接力"、"接力到下一个账号"、"余额不足自动换号"、"看看积分池/哪个号先到期"、"安装开机自启签到"、"安装工具箱"、"卸载工具箱"、"我之前在哪聊过 xxx"、"帮我找找哪个对话里提到 xxx"、"搜一下全部账号的对话"、"查看这个会话"。
---

# WorkBuddy 工具箱

所有能力由本技能目录下的 `scripts/wb_toolbox.py` 提供（Python 标准库，无第三方依赖）。
执行时用 Bash 运行其绝对路径：

```
python "<本技能目录的绝对路径>/scripts/wb_toolbox.py" <子命令> [参数]
```

在 Windows 的 Git Bash 里用 `python` 或 `python3` 均可。每条命令都输出 JSON：以 `ok` 判断成败，优先把 `report` / `summary` 用自然语言转述给用户；`needs_attention: true` 时必须明确提醒。

## 能力边界

**能做**

- 签到与成长中心：每日签到（幂等，可一次签全部账号）；派猫猫旅行：状态查询、手动派出/领取，以及**内置自动**（每天登录后与固定时刻自动「签到 + 派出」，约 4 小时 10 分后统一领取）。
- 多账号：绑定当前登录账号、一键切换（会重启客户端）、单账号重试、OAuth 重新登录、移除绑定。
- 对话与数据：列出对话、**对话全文检索**（跨全部账号搜用户/助手正文关键词，也供本 Agent 做语义筛选汇总）、**查看会话**（弹窗阅读 / 目录跳转 / 会话内查找）、迁移（可带空间/长期记忆/连接器/自动化/云端映射）、回滚最近一次迁移。
- 积分与用量：积分余额与到期批次、本机 Token 用量、积分池排序与积分接力（手动或自动）。
- 本地网页面板（总览 / 账号与接力 / 上下文洞察 / 对话迁移）、开机自启签到、环境自检 `doctor`。
- 安装与维护：用仓库里的 `install.ps1` 把工具箱装成 WorkBuddy 插件或独立工具、注册登录自启、更新、卸载（见第 8 节）。

**不做**（功能范围；遇到这类请求直接说明，不要用变通方式实现）

- 不做无上限的接口轮询：派猫猫旅行的自动流程只在「登录后 + 每日固定时刻」各触发一次，派出后固定 4 小时 10 分设一次性领取点统一领一波，不循环刷接口。
- 不内置大模型/不接外部 LLM API：所谓「AI 语义检索」由本 Agent 调 `search` 子命令换关键词、读片段、按会话汇总完成，工具箱本身只做关键词全文检索。
- 不做「每天把所有账号刷一遍」的保活刷新：refreshToken 一次性轮换，只在切换前预检时刷新，不与桌面客户端抢登录态。
- 不做跨端热切客户端内部存储、会话双写/增量同步、桌面悬浮栏、自动更新、重置默认浏览器配置。
- 不把 `~/.workbuddy/toolbox/backups/` 里的备份当作可外发、可分享的导入包（内含登录态）。
- 不支持 macOS / Linux（依赖 Windows 的命名互斥量、计划任务与路径）；国际版账号不支持成长中心，签到与旅行直接短路。

**必须遵守**（行为约束）

- 绝不读取、打印、转述任何令牌与凭据内容（`~/.workbuddy/auth/*.info`、`~/.workbuddy/keyblob`、`accounts.json` 等），只通过脚本的 JSON 结果工作。唯一例外见第 2 节：切换前预检 refreshToken 成功后，脚本会用客户端本机密钥把新令牌重新封装并写回**目标账号自己的快照**，全程不产生明文落盘、不向用户展示令牌。
- 一切写操作（`accounts switch`、`accounts login start/cancel`、`sessions migrate`、`sessions rollback`、`relay now`、`relay auto on/off`、`autostart install/uninstall`、`accounts bind/remove`、`travel depart`、`travel claim`）在执行前必须获得用户确认；`relay now` 与 `accounts switch` 会重启客户端、中断当前会话，确认时要说清楚。自动签到与派猫猫旅行已内置默认自动（无需也无法用 on/off 开关），依赖开机自启守护进程，首次说明时告知用户即可。
- `accounts switch` 的 refreshToken 预检在**关闭客户端之前**执行（同一账号刷新锁内串行）：返回 `SNAPSHOT_EXPIRED` 时当前会话与所有文件均未改动，优先引导用户用 `accounts login start --account <账号名>`（或界面「重新登录此账号」）重新授权；返回 `PRECHECK_UNVERIFIED`（网络不可达/5xx/无法解密，刷新结果不明）时切换已暂停，**不要擅自加 `--allow-unverified` 绕过**，先确认网络或重新登录后再试；返回 `SNAPSHOT_WRITE_FAILED` 时新令牌已轮换但没写回主快照（可能已在同目录留下 `<uid>.info.rotated-*` 可恢复副本），同样不要重复切换，先告知用户原因。
- 不要循环重复调用签到、派出、领取等接口；数字一律照脚本返回值汇报，不估算、不编造。
- 脚本是非官方工具，依赖客户端本地凭据与官方接口；客户端大版本更新后可能失效。遇到认证/格式类错误时如实告知，不要尝试绕过。

## 0. 本地 Web 控制台（主入口；后端常驻 + 浏览器访问，不依赖客户端运行）

- 控制台为「本地后端服务 + 浏览器前端」：服务常驻监听 `http://127.0.0.1:8765/`，登录 Windows 后由 **Windows 任务计划程序**（当前用户、`AtLogOn`：任务 `WorkBuddyToolbox-Web` 与 `WorkBuddyToolbox-Daemon`，父进程为 `svchost.exe`）自动拉起，**不依赖 Agent 沙箱，也不依赖 WorkBuddy 客户端运行**。View 分四页：
  - **总览**：积分余额、今日签到（卡片右上角深色自绘下拉可切换到「派猫猫旅行」；旅行卡片底部说明内置自动规则与待领取时间，不再放开关）、7 天积分/Token 趋势、积分批次、最近对话
  - **账号与接力**：账号池（切换/移除）、绑定当前账号、立即接力、自动接力
  - **上下文洞察**：按账号范围与时间范围（支持「全部」、任意起止日期、整月或单日）查看 Token 构成、压缩月历活动热力图、技能/工具/命令统计、会话卡片；工具条上的「日期范围」控件可点开自绘弹层，整页联动筛选。会话卡片「查看会话」可打开二级弹窗滚动阅读消息（左侧目录跳转、右上角关键词查找与关闭）；「按工作区分组」右侧有胶囊按钮「对话检索」，点一下展开、再点一下收起检索面板，按关键词跨全部账号搜对话正文，并可「复制给 AI 检索」让本 Agent 用 `search` 命令做语义筛选汇总
  - **对话迁移**：目标账号 + 完整迁移开关、对话勾选/全选、「迁移所选」/「迁移全部…」/ 回滚。未勾选任何对话时不会迁移任何内容（按钮禁用并提示）；全量迁移只能走独立的「迁移全部…」，确认框会写明将迁移的对话数量
- 当用户要“打开工具箱 / 界面 / 面板 / 点按钮操作”时：
  1. 运行 `... wb_toolbox.py ui start`（已运行会直接返回 `url`），取 `http://127.0.0.1:8765/`。
  2. 调用 `present_files` 打开该 URL，并用一句话说明四页能做什么。
- 界面**不要求 WorkBuddy 客户端正在运行**：查看积分/用量/对话、签到、绑定账号、迁移对话均可用；客户端在运行时切换账号会关闭并重启它（当前会话中断），未运行时仅写入目标登录态、下次打开即生效；侧栏提供「启动 WorkBuddy」按钮。
- 所有按钮自带确认弹窗与结果提示，操作后自动刷新，每 30 秒也会刷新（页面隐藏时暂停，回到前台立即补一次；请求带序号与发起页面，切页后旧响应不覆盖新页面）；界面只监听 `127.0.0.1`，API 需页面令牌并校验 Host/Origin。
- 账号卡四态：`ok`（读取成功）/ `failed`（读取失败）/ `unauthorized`（已确认未授权）/ `unchecked`（暂未检查）；失败/未授权卡有「重试此账号」（`accounts probe`）与「重新登录此账号」（OAuth 弹窗，见第 2 节）；「上次读到」的积分与上次成功时间单独展示，不掩盖本轮失败。切换账号时提示条按阶段实时显示（排队 → 关闭客户端 → 写入登录态 → 启动客户端 → 等待确认），后台报错立刻回显；「停止等待」只停止轮询、不代表回滚；接力时「对话已迁移」与「账号已切换」分开显示。总览页「汇总口径」注明积分来自官方接口、本机用量来自本地会话日志，两者不可直接相加。
- 维护：`ui status` 查看，`ui stop` 停止，`ui start --port 8765` 前台手动启动（仅在任务未运行时使用）；长期自启由两个计划任务负责，旧 `ui autostart on/off` 写启动文件夹 VBS 的方式已弃用，不要再执行以免重复拉起；`dashboard` 仍可生成只读单文件快照。
- 其他回复保持**简洁明了**：关键数字用短表格或要点列出，不要直接粘贴大段 JSON。

## 1. 每日签到

- 当前登录账号：`... wb_toolbox.py checkin`
- 全部绑定账号 + 当前账号：`... wb_toolbox.py checkin --all`
- 指定账号：`... wb_toolbox.py checkin --account <名字>`
- 结果 `SUCCESS` = 本次领取成功；`ALREADY` = 今日已签过（正常，不是失败）；`AUTH_REJECTED`（HTTP 401）= 登录失效，提示用户用 `accounts login start --account <账号名>` 重新登录（或界面「重新登录此账号」）；`FORBIDDEN`（403）= 权限/活动条件不满足。
- 签到是幂等的，重复调用不会多领；**不要循环重复调用**领取接口。
- 静默模式 `--silent` 供计划任务使用：不打印，写入 `~/.workbuddy/toolbox/logs/checkin.log`。

## 1.1 派猫猫旅行（成长中心，手动 + 内置自动）

- 只读状态：`... wb_toolbox.py travel status [账号名]`（缺省列出当前登录 + 全部绑定账号）。每行 `label` ∈ `untraveled`（可派出）/ `traveling`（旅行中）/ `arrived`（可领取）/ `finished`（今日已结束）/ `unsupported`（国际版不支持）/ `error`（读取失败），并带 `location_name`、`arrive_at`、`duration_hours`、`reward_credit`、`can_depart`、`can_claim`。
- 手动派出：`... wb_toolbox.py travel depart [账号名]`；手动领取：`... wb_toolbox.py travel claim [账号名]`。**两者都是写操作，执行前必须获得用户确认**；不要循环调用。
- **内置自动（默认开启，无开关）**：查看状态用 `... wb_toolbox.py travel auto status`（旧的 `on/off` 已取消，会提示无需开关）。
  - 触发：每天 Windows 登录后一次 + 每天固定时刻一次（默认 `08:00`）；每次触发时对全部国内版账号合并执行「每日签到 + 派猫猫旅行」：未派出的派出，已到达的顺手领掉，已领过 / 旅行中 / 今日已达上限的跳过。电脑休眠、关机或错过时间点，下次开机 / 下一轮触发补跑；守护进程不再单独跑签到。
  - 领取：派出成功后不在接口上轮询，按派出后固定 **4 小时 10 分（15000 秒）** 设一次性定时点，到点统一领取一波（同一批账号一起领），领完即止；暂未到达或网络失败会间隔重试，最多 8 次。当天没领到的待领取记录会保留，**下次开机时先补领，再完成当天的签到与派出**。
  - 状态：保存于 `~/.workbuddy/toolbox/travel-auto.json`（待领取记录、当日是否已跑、最近触发 / 领取结果），重启不丢；`travel auto status` 返回 `enabled`、`time`、`claim_delay_sec`、`pending`、`run_day`、`last_trigger`、`last_summary`、`last_claim`。
  - 依赖开机自启守护进程（`WorkBuddyToolbox-Daemon`，见第 6 节）运行；未安装登录自启时不会自动触发，提示用户安装 `-Autostart`（或 `autostart install`）。
- 判断以服务端 `state` 为准：`idle` + `daily_limit_reached` 即官网「累了，明天再来吧」，按已结束汇报；缺 `state` 或未知 `state` 一律当失败，**不要当成 idle**；HTTP 429 只是限流，只有服务端文案明确 daily limit 才算当日已派；派出时按地点列表依次尝试，`location not available` 换下一个地点。
- 结果码：`TRAVEL_DEPARTED`（已派出）/ `TRAVEL_CLAIMED`（已领取，`report` 带奖励积分）/ `TRAVEL_ALREADY`（已在旅行中）/ `TRAVEL_DAILY_LIMIT`（今日已派）/ `TRAVEL_ARRIVED`（已到达，需先领取）/ `TRAVEL_TRAVELING`（旅行中）/ `TRAVEL_NOT_ARRIVED`（还没回来）/ `TRAVEL_SKIPPED`（无地点 / 无 Buddy / 国际版）/ `TRAVEL_ERROR`（读取或操作失败，看 `report`）。
- 仅国内版账号支持成长中心；国际版账号直接短路，不会发请求。
- Web 控制台：与「每日签到」共用总览同一张卡片，右上角自绘深色下拉切换［每日签到 / 派猫猫旅行］，切到旅行模式才按需读取 `/api/travel`；逐账号给出「派出 / 领取 / 重试」按钮，卡片底部说明内置自动规则；选择记在 localStorage。

## 1.2 对话全文检索与查看会话（上下文洞察 → 会话卡片）

数据来自本机 `~/.workbuddy/projects/` 下全部账号的转录 `.jsonl`，索引与统计同库（`~/.workbuddy/toolbox/insights.db`），首次升级到 1.3.2 会自动清空并后台重建一次（约数秒，页面有进度提示）。

- **面板里用**：点「按工作区分组」右侧的胶囊按钮「对话检索」展开面板（再点一次收起），输入关键词（空格分隔多词，默认同时包含，可勾「任一匹配」），可限定时间范围/账号；结果按会话聚合，点「查看」打开会话弹窗并定位到命中消息。点「复制给 AI 检索」得到一段提示词，直接粘给本 Agent 即可做语义筛选与汇总。
- **查看会话**：每个会话卡片右下角「查看会话」按钮 → 二级弹窗；正文可滚动，左侧目录以用户提问为锚点点击跳转，右上角搜索图标做弹窗内关键词查找（上一个 / 下一个，高亮），X 关闭（Esc 也可）。
- **CLI（供本 Agent 做语义筛选 / 汇总）**：
  - `... wb_toolbox.py search <关键词...> [--days 30 | --start YYYY-MM-DD --end YYYY-MM-DD | --all] [--any] [--role user|assistant] [--uid <账号>] [--sid <会话id>] [--limit 50] [--per-session 3]`
  - 返回 `{ok, query, terms, any, role, range, total_hits, sessions:[{id,title,workspace,cwd,uid,account,hits,last_ts,matches:[{idx,ts,role,snippet}]}], sessions_total, scanned, truncated, index}`；`index.running=true` 时说明索引还在重建，稍等重试。
  - 默认只搜最近 30 天；跨全部账号、全部时间要显式加 `--all`。关键词是字面匹配（子串、不分大小写），不是正则、不是向量检索。
  - **做「AI 语义检索」时**：先拆出 2~5 组同义词 / 相关说法分别 `search`（比如“换号/切换账号/切号”），再对命中的会话按 `sid` 读上下文（`--sid <id>` 可列出该会话的全部消息、不带关键词；或让用户点「查看会话」），最后按会话归纳「哪个号、哪次对话、说了什么」，并附时间与会话标题。
  - 索引里的消息只含用户与助手的可见文本（不含系统提示、工具调用参数、子代理转录），单条超过 2 万字会截断；图片不参与检索。

## 2. 账号绑定与一键切换

- 查看绑定：`... accounts list`（标出当前登录账号 `active`）
- 绑定当前登录账号：`... accounts bind <账号名>`（需先在 WorkBuddy 客户端登录要绑定的那个账号；改绑/改名加 `--force`）
  - 客户端处于已登出状态时返回 `LOGGED_OUT`，缺少访问令牌时返回 `NO_ACCESS_TOKEN`；两者都要提示用户先在客户端完成登录再绑定。
- 切换：`... accounts switch <账号名>`
  - 说明：默认走“后台分离进程”——约 1.5 秒后自动关闭 WorkBuddy、写入目标账号登录态并重新拉起客户端。**当前对话会中断**，需提前告诉用户。
  - 客户端未运行时加 `--no-launch`：只备份并写入目标登录态，不关闭/启动客户端，下次打开 WorkBuddy 即生效（Web 控制台会自动这样处理）。
  - 必须先向用户确认“要切换到哪个账号、确认后客户端会自动重启”再执行。
  - 返回 `ALREADY_ACTIVE` 表示已是该账号，无需操作；`SWITCH_SCHEDULED` 表示已安排切换。
  - 切换前原登录态会自动备份到 `~/.workbuddy/toolbox/backups/pre-switch-*.info`。
  - **切换前会在同一账号的刷新锁内预检 refreshToken**（拿到锁后重读磁盘最新快照）：该令牌一次性轮换，快照里的旧令牌可能已被服务端撤销（`session revoked`），而 accessToken 仍然有效 —— 本地校验查不出，只有真正发起 refresh 才能暴露。
    - 服务端明确拒绝（401/403）→ `SNAPSHOT_EXPIRED`，**不会关闭客户端、不会写入任何文件**；引导用户 `accounts login start --account <账号名>` 重新登录（或先在客户端登录后 `accounts bind <账号名> --force`）。
    - 结果不明（网络不可达 / 5xx / 无法解密 / 响应缺令牌 / 拿不到锁）→ `PRECHECK_UNVERIFIED`，**默认暂停切换**（网络不可达不等于令牌有效，也不等于刷新没发生）。先恢复网络或重新登录；只有用户明确要求离线继续时才加 `--allow-unverified`。
    - 令牌已轮换但无法重新封装或写回失败 → `SNAPSHOT_WRITE_FAILED`，阻止切换；写回失败时同目录会有 `<uid>.info.rotated-<时间>` 可恢复副本，新令牌不丢。
  - 预检成功时会把服务端返回的新令牌重新封装并在锁内写回快照，保证轮换链完整。
  - 切换进度写入 `~/.workbuddy/toolbox/switch-state.json`（排队 → 关闭客户端 → 写入登录态 → 启动客户端 → 等待确认 → 完成/失败），接口返回 `op_id`；失败时 `code`/`message` 会写明原因，可直接转述给用户。`relay now` 失败返回 `RELAY_PARTIAL` 表示「对话已迁移但账号切换未启动」，要分开汇报，不要笼统说失败。
  - 切换会一并备份并清除客户端的登出标记 `<auth>.logged-out`、`.logout-origin.json`、`.device-report`。**这些文件残留时客户端会忽略写入的登录态并显示已登出**（5.13.x 起）。清除失败返回 `SIDECAR_CLEAR_FAILED`，提示用户关闭 WorkBuddy 后重试。
  - 客户端重启后 worker 会复核实际登录态：要求**连续稳定 14 秒**且无登出标记才判成功（客户端约 2 秒发起 refresh、约 5 秒在 refresh 失败后登出，检查过早会得到假成功）。失败会在 `switch.log` 记 `verify FAILED` 并让切换整体返回失败，此时应告知用户「客户端仍显示未登录」，并让其查看 `~/.workbuddy/logs/daemon.log` 中的 `logoutMarkerHit`。
- **单账号重试（不切换）**：`... accounts probe <账号名>` —— 只重新检查一个绑定账号的登录态与积分，更新账号库状态（`ok` / `failed` / `unauthorized` / `unchecked`），不影响其他账号、不切换、不关客户端。返回 `state`、`report`（含「上次成功读到 X 分」的提示）与 `account`。
- **OAuth 重新登录**（失败/未授权账号卡上的「重新登录此账号」，或登录失效时）：
  1. `... accounts login start --account <已有账号名>`：向官方申请登录 state，返回 `loginId` 与 `verificationUri`（浏览器授权链接，600 秒内有效）。给新账号用 `--bind <账号名>`（登录后自动绑定）；`--variant cn|ai` 缺省按账号域名判断。
  2. 让用户在浏览器打开 `verificationUri` 完成授权，然后 `... accounts login poll <loginId>`：轮询用**发起时固定的档位**（端点 / platform / state），未授权返回 `LOGIN_PENDING`（继续等）；授权完成会拉取账号资料、校验 domain 档位与 UID，一致才把令牌重新封装写入快照并入库，返回 `LOGIN_DONE`。**浏览器打开链接不等于已登录**，必须以 `LOGIN_DONE` 且 `login.ok: true` 为准；失败时看 `login.error`（如 `OAUTH_UID_MISMATCH`：授权的账号与要重新登录的账号不一致，已拒绝入库）。
  3. 取消：`... accounts login cancel <loginId>`；查看最近请求：`... accounts login status [--account <账号名>]`。
  4. 登录请求存在 `~/.workbuddy/toolbox/oauth-logins.json`（只含状态与官方 state，不含任何令牌），进程重启后可继续轮询同一个 `loginId`；但 CLI 每次 poll 需要带同一个 `loginId`，在 Web 控制台里点「重新登录此账号」会自动轮询到完成。
- 移除绑定：`... accounts remove <账号名>`（只删除本机快照绑定，不影响账号本身）
- 账号名规则：1~32 位中文/英文/数字/`._-`，以文字或数字开头，不能用 `current`/`client`。
- 要做积分池/接力/多账号迁移，至少绑定两个账号（主号 + 小号）。

## 3. 查看用量与积分

- 总览（推荐）：`... status --with-usage --days 7`
- 仅积分与签到状态：`... status`（`--account <名字>` 可查绑定账号）
- 仅本机用量：`... usage --days 7`
- 汇报要点：`credits.total`（当前总积分）、`credits.subscription`、`credits.expiring_soon`（最近到期批次：剩余量/到期时间）、`credits.packages`；`checkin.today_checked_in`、`checkin.streak_days`、`checkin.total_credits`；`usage.by_day` 与 `usage.totals`（Token 与积分消耗）。
- 数字必须照脚本返回值汇报，不要自行估算或编造；`usage.note` 中的口径说明可简要转述。
- 用户问到「活动热力图 / 哪天最活跃 / 连续用了几天」时，引导到 Web 控制台「上下文洞察」页：月历热力图按月展示每日计费 Token 活跃度（7 列周日起、固定 32px 格子、只渲染到今天），点击标题可选年份和月份，‹ › 翻月（只换月历视图，不改整页日期范围），「今天」回到今天并选中当天；悬停显示当日明细，点击某日联动上方图表与统计，再次点击或「取消选中」恢复之前的范围。工具条上的「日期范围」控件点开是自绘弹层（全部 / 今天 / 近 7 天 / 近 30 天 / 本月 / 上月 / 近 90 天 + 任意起止日期 + 清除单日），选「全部」即不限制日期，切换后整页（KPI/图表/统计/会话）同步变化。数据来自 `api/insights`（含 `calendar` 字段，支持 `all=1`）与 `api/insights/calendar`，需先在本机建立索引（页面有「重建索引」按钮）。

## 4. 对话迁移与完整数据迁移

目标账号必须是已绑定账号（先 `accounts list` 确认；没有就引导用户登录目标账号后 `accounts bind <名字>`）。

1. 列出当前账号的本地对话：`... sessions list`（`--account <名字>` 可看绑定账号）。返回 `index`、`id`、`title`、`updated`、`space`。
2. 用表格展示给用户，并询问：**“全部迁移，还是只迁移部分？回复序号或标题即可。”**（“全部”也需用户明确确认）
3. 执行前确认：迁移是**移动**——原账号不再显示这些对话，目标账号可见；脚本会先备份数据库与迁移记录，可用 `sessions rollback` 撤销。
4. 执行：
   - 全部：`... sessions migrate --to <目标账号> --all`
   - 部分：`... sessions migrate --to <目标账号> --ids <序号或id,...>`（序号对应 `sessions list` 的 `index`）
   - **完整迁移（推荐，切号不丢东西）**：在上述命令上加 `--full`，等价于同时开启：
     - `--with-spaces`：空间归属迁移；与目标账号同名空间时自动合并（会话并入、文件夹并入、源空间软删除）
     - `--with-memory`：长期记忆追加去重合并（语义块去重）
     - `--with-connectors`：连接器状态深度合并（目标已有项保留，只补缺失项；冲突会列出，保留目标）
     - `--with-automations`：自动化任务归属一并迁移
     - `--reset-cloud-mapping`：重置所选对话的旧账号云端映射，换账号后可跨设备同步
   - 也可单独加某个 `--with-*` / `--reset-cloud-mapping` 开关；`--dry-run` 可先预览（预览会列出将携带的 extras）
   - `--from <名字>` 可指定来源为某个绑定账号（缺省为当前登录账号）
5. 汇报 `report`、迁移数量、各项计数（空间/记忆块/连接器/自动化/云端映射）、`manifest` 备份路径与 `rollback_hint`；有 `warnings` 或连接器冲突要转述。
6. 回滚：`... sessions rollback`（最近一次未回滚的）或 `--manifest <路径>`；会还原会话、空间合并、记忆/连接器文件、自动化归属与云端映射。
7. 仅 `transport=local` 且未删除的对话可迁移；云端同步会话不会出现在列表中。连接器凭据为加密态，源账号有已连接项且合并后若需重新登录，请提示用户重新授权。

## 5. 积分池与积分接力

场景：多个账号各有独立积分与到期时间（积分不融合），需要“先用快到期的那份、余额不足时换号继续干，任务不断档”。

- 查看积分池与排序：`... pool`（`--threshold N` 可覆盖阈值）
  - 返回每个账号：`total` 余额、`earliest_expiry` 最早到期批次、`rank` 接力顺序、`ok/error`；顶层 `relay_order`、`recommended_next`。
  - 排序规则：**临期优先**——有到期批次的按最早到期时间升序，其次按余额从高到低；当前账号之外的已绑定账号才能当接力目标（余额需高于阈值）。
- 接力计划：`... relay plan [--threshold N]` → `handoff_needed`（当前余额 ≤ 阈值或读取失败时为 true）、`recommended_next`、`relay_order`。
- 立即接力：`... relay now [--to <账号>] [--threshold N] [--all]`
  - 行为：把**当前对话**（默认取环境变量 `CODEBUDDY_SESSION_ID`；`--all` 则携带来源账号全部本地对话）连同空间、记忆、连接器、云端映射迁移到目标账号 → 启动后台切换 → 约 2.5 秒后 WorkBuddy 自动以目标账号重启。重启后打开迁移后的对话即可在原任务上继续，进度不丢。
  - 目标默认按“临期优先”自动选择（`recommended_next`），也可 `--to <绑定账号名>` 指定；目标余额必须 > 阈值。
  - **必须先向用户确认**：会迁移对话并重启客户端（当前回应中断，但对话上下文保留）。返回 `RELAY_SCHEDULED` 时把目标账号、携带的对话、备份路径告诉用户。
  - 报错 `NO_SESSION`：说明不在对话环境且未带 `--all`，请让用户加 `--all` 或在对话中执行；`NO_TARGET`：提示先绑定其他账号并确认其余额高于阈值。
- 自动接力：`... relay auto on [--threshold 30] [--every 5]` / `off` / `status`
  - 开启后守护进程每 N 分钟检查当前账号积分，≤ 阈值时自动迁移全部本地对话并切换到下一个可用账号（WorkBuddy 重启），随后冷却至少 30 分钟。
  - 默认关闭；开启/关闭前必须向用户确认，并说明“会自动切换账号并重启客户端”。未安装开机自启时提醒用户先 `autostart install`。
  - 日志：`~/.workbuddy/toolbox/logs/daemon.log`。
- 接力记录：`~/.workbuddy/toolbox/relay-last.json`；迁移备份与回滚同第 4 节（`sessions rollback`）。

## 6. 开机自启签到与派猫猫（Windows）

- 安装：`... autostart install`（默认 `--backend auto`：优先注册 Windows 计划任务；受限环境无法调用 `schtasks` 时自动回退为“用户启动文件夹 + 无窗口守护进程”）
  - 计划任务后端：登录后延迟 1 分钟由守护进程执行「每日签到 + 派猫猫旅行」，派出后约 4 小时 10 分统一领取；错过会在下次开机补跑。
  - 启动文件夹后端：登录后约 45 秒由无窗口守护进程执行同样流程，并负责自动接力的定时检查。
- 状态：`... autostart status`（返回 `installed`、`backend`: `task` / `startup` / `none`、`tasks` 列表（同时识别 `WorkBuddyToolbox-Daemon` / `WorkBuddyToolbox-AutoCheckin` / `WorkBuddyToolbox-Web`），以及 `daemon_running`）
- 卸载：`... autostart uninstall`
- 自启守护进程不消耗模型 Token；日志在 `~/.workbuddy/toolbox/logs/checkin.log`（守护进程日志 `daemon.log`）。
- 安装/卸载前先向用户确认。

## 7. 诊断

- `... doctor --online`：检查客户端运行时、凭据位置、Token 解密、绑定账号数、自启任务、签到接口连通性。
- 命令返回非 `ok` 时先读 `report` / `message` 并如实转述，不要自行猜测原因，也不要重试写操作。
- 完整错误码清单与处理方式见 [references/errors.md](references/errors.md)（`RUNTIME_NOT_FOUND`、`NO_AUTH`、`KEY_MISMATCH`、`DB_LOCKED`、`SNAPSHOT_EXPIRED`、`PRECHECK_UNVERIFIED`、`SNAPSHOT_WRITE_FAILED`、`SWITCH_VERIFY_FAILED`、`OAUTH_*`、`TARGET_LOW`、`TRAVEL_*` 等）；与安全相关的三个预检状态以「能力边界 → 必须遵守」为准。

## 8. 安装、更新与卸载（在本机部署，或用户让你帮他装）

用户说「帮我装一下 WorkBuddy 工具箱 / 更新工具箱 / 卸载工具箱」时按这里做。仓库：`https://github.com/TAROLRO/workbuddy-toolbox`（Windows 10/11 + Python 3.8+，脚本自己会找 Python）。

**先找 `install.ps1`**

- 本 SKILL.md 所在目录向上两级就是仓库根（`skills/workbuddy-toolbox` → `skills` → 仓库）；里面有 `install.ps1` 就就地用它。
- 没有（比如在客户端插件缓存里运行）就先克隆：`git clone https://github.com/TAROLRO/workbuddy-toolbox.git <临时目录或用户指定目录>`。

**再选参数执行**（PowerShell；脚本自己会提权无关，普通用户权限即可）

| 用户想要 | 命令 |
|---|---|
| 只要面板和命令行 | `powershell -ExecutionPolicy Bypass -File <仓库>\install.ps1` |
| 装完顺手打开面板 | 加 `-StartUI` |
| 登录后自动签到 | 加 `-Autostart`（注册 `WorkBuddyToolbox-Web`、`WorkBuddyToolbox-Daemon` 两个登录自启任务并立即启动） |
| 在 WorkBuddy 对话里用 | 加 `-Mode plugin`（复制到 `%USERPROFILE%\.workbuddy\plugins\marketplaces\workbuddy-plugins-local\workbuddy-toolbox`） |
| 全都要 | `-Mode both -Autostart -StartUI` |
| 换目录 / 换端口 | `-TargetDir <路径>` / `-Port <端口>` |
| 卸载 | `-Uninstall`（只删安装目录和上面两个计划任务；`~/.workbuddy/toolbox/` 里的账号数据、备份、日志保留，不要替用户删） |
| 重复执行 | 即覆盖更新；独立工具默认 `-Port 8765`、`%LOCALAPPDATA%\WorkBuddyToolbox` |

**装完后**

- `-Mode plugin` / `-Mode both`：提醒用户重启 WorkBuddy，在插件页安装 / 启用「WorkBuddy 工具箱」；插件页看不到时，把本地插件目录 `%USERPROFILE%\.workbuddy\plugins\marketplaces\workbuddy-plugins-local` 加进插件页再重开。
- `-StartUI` 会打开 `http://127.0.0.1:8765/`；没开就告诉用户 `python "<安装目录>/scripts/wb_toolbox.py" ui start --open`（插件方式换成插件目录里的脚本路径）。

**边界**

- 安装 / 更新 / 卸载属于写操作：动计划任务（`-Autostart` 或 `-Uninstall`）前先向用户确认。
- 脚本报错、找不到 Python、PowerShell 执行策略拦截时，把 `install.ps1` 的原始输出转述给用户；执行策略问题建议改用 `powershell -ExecutionPolicy Bypass -File <仓库>\install.ps1 ...`。
- 不要修改 `~/.workbuddy/toolbox/` 下的账号数据、不要改系统代理或环境变量、不要安装第三方 Python 包。

