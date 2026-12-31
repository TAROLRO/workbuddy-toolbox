# 账号、签到、派猫、检索与用量积分详细契约（按需查阅）

> 日常优先按 `SKILL.md` 速查执行。只有需要 OAuth 登录轮询细节、切号预检/携带项参数、签到与派猫返回字段、检索筛选参数或离线规则细节时才读本文件（可用 Grep 定位小节只读局部）。

## 现行权威契约（离线 / 未登录可用性与添加账号）

### 离线 / WorkBuddy 未登录可用性（Web 服务独立于桌面客户端进程）

| 场景 | 可用能力 | 不可用 / 注意点 |
|---|---|---|
| WorkBuddy **未运行**但登录态仍有效（未登出） | 查询积分/用量（走绑定快照与官方接口）、每日签到（含自动签到）、国内版派猫（手动与自动）、共享与同步总览（查看状态/补齐差异/调范围/同步策略到新账号）、保存设置、网页 OAuth 添加账号与重登、本地对话检索/迁移/分组/命名计划、面板一键更新 | 国际版账号本身不支持成长中心（签到与旅行短路）；**查询与签到链路不主动轮换 refreshToken**（防把桌面客户端踢下线），不做每日保活刷令牌 |
| WorkBuddy **已登出**（存在 `.logged-out` 或桌面态标记已登出） | 面板仍正常打开；积分余额显示**「上次读到」**数据与上次成功时间（`last_credits`），顶栏/卡片标注桌面未登录或离线；本地检索、查看已落盘会话、共享查看与配置查看、设置修改、网页 OAuth 重新登录添加账号仍可用；若桌面只是登出但本地残留快照仍有效，切回该号可恢复登录态 | 需要当前在线登录态的操作（如对已登出账号签到、依赖桌面 accessToken 的归纳通道 `SUMMARY_AUTH_UNAVAILABLE`）如实返回未登录原因，**不伪造成功**；切号写新凭据可恢复登录 |
| 设置页「账号与接力 → 添加账号」 | 任何桌面登录状态都可发起：输入备注名（可空，授权后按昵称自动起名）与档位（国内版 `cn` / 国际版 `ai`）→ 弹浏览器 OAuth 授权 → 授权成功后凭据写入独立快照并加入账号池（标记「浏览器授权」来源） | **添加账号只写快照进池，绝不替换桌面当前登录**；之后可用 `accounts switch <名字>`（或面板「切换到此账号」）切入，切入受预检与外部 OAuth 风险门禁约束 |

### 网页 OAuth 添加账号与重新登录 CLI 流程（`accounts login`）

- 子命令：`accounts login start` / `accounts login poll <login_id>` / `accounts login cancel <login_id>` / `accounts login status [--account <名字>]`。
- `start` 参数：
  - 添加新账号：`accounts login start --bind <备注名> --variant cn`（`--variant cn` 国内版 / `ai` 国际版；`--bind` 可留空省略，入库时按授权账号昵称自动起名）。
  - 重新登录已有绑定账号：`accounts login start --account <已绑定名字>`（强制校验授权返回 UID 与该绑定账号一致，不一致报 `OAUTH_UID_MISMATCH` 拒绝入库，防串号）。
  - 返回 JSON：`ok:true, result:"LOGIN_STARTED", login_id:..., login:{...}`（`login_id` 在顶层 `login_id` 或 `login.login_id` 中；`login` 内还有授权 URL 等字段，**不要把内部令牌贴给用户**）。
- `start` 是**异步发起**：它会拉起/提示打开浏览器授权页（URL 自动带国内版 `force_login=1`）。随后每 2~3 秒调用一次 `... accounts login poll <login_id>`，直到返回 `result:"LOGIN_DONE"`（`login.completed=true` 且 `ok:true`、退出码 0）或明确失败；等待超过 3 分钟未完成可提示用户后 `cancel`。`poll` 的四种 `result`：`LOGIN_PENDING`（进行中，顶层 `ok:true`、退出码 0，继续等）、`LOGIN_DONE`（成功，`ok:true`、退出码 0）、`LOGIN_FAILED`（失败，顶层 `ok:false`、`error.code` 为具体 `OAUTH_*` 码、退出码 1，原因见 `login.error`）、`LOGIN_CANCELLED`（已取消，顶层 `ok:false`、`error.code="OAUTH_CANCELLED"`、退出码 1）。**切勿只看 `login.completed=true` 就当成功**，也不要在已终态失败后继续轮询同一个 `login_id`。
- 浏览器授权安全提醒：若页面直接显示为上次已登录的账号（用户想换新号），**绝不在网页里点「退出登录」**（服务端会话会被注销导致当前桌面掉线），让用户复制授权链接到**浏览器无痕窗口**打开授权；或用 `login_open_browser` 自动以无痕窗口打开。授权成功入库只写该账号自己的快照（`auth_source="external_oauth"`），**不会替换桌面端当前登录**。
- 外部 OAuth 快照切号门禁：对 `auth_source="external_oauth"` 的账号执行 `accounts switch` 会先做风险检查，未确认时报 `OAUTH_SWITCH_CONFIRM_REQUIRED`（预检 refresh 与关客户端之前拦截，0 文件改动）。如实说明「首刷令牌可能被拒 401/12153」，用户明确同意才加 `--confirm-oauth-switch`；一般更稳妥建议先在客户端原生登录该号再 `accounts bind`。

---

## 以下为账号切换、签到、派猫、检索与用量完整契约原文

## 2. 账号绑定与一键切换

- 查看绑定：`... accounts list`（标出当前登录账号 `active`）
- 绑定当前登录账号：`... accounts bind <账号名>`（需先在 WorkBuddy 客户端登录要绑定的那个账号；改绑/改名加 `--force`）
  - 客户端处于已登出状态时返回 `LOGGED_OUT`，缺少访问令牌时返回 `NO_ACCESS_TOKEN`；两者都要提示用户先在客户端完成登录再绑定。
- 切换：`... accounts switch <账号名>`
  - 说明：默认走“后台分离进程”——约 1.5 秒后自动关闭 WorkBuddy、写入目标账号登录态并重新拉起客户端。**当前对话会中断**，需提前告诉用户。
  - 客户端未运行时加 `--no-launch`：只备份并写入目标登录态，不关闭/启动客户端，下次打开 WorkBuddy 即生效（Web 控制台会自动这样处理）。
  - **临时接管保护（v1.6.0，切到非默认顺位时默认开启）**：若目标不是积分池当前默认下一站，且未加 `--no-lane`，切号写登录态成功后自动在 `session-lane.json` 开启临时车道（保护时长默认 `lane_protect_minutes=30` 分钟，可用 `--lane-minutes` 覆盖），保护期内自动值守只提醒不切号、未指定目标的默认接力按当前锚点顺延不回弹；切回默认下一站自动归位。加 `--no-lane` 则本次纯切号不开保护。详见 0.1 节。
  - **分组随切随迁**：默认读设置 `mg_follow_switch`（默认开，即跟随开启了「手动切号跟随」的分组规则；可在左下角「设置 → 对话迁移」关闭默认跟随；没有任何分组时与纯切号完全一致），`--follow-groups` / `--no-follow-groups` 显式指定时优先。执行顺序（C4 原子闸门）：① 在线预检目标令牌 + 分组预检（若分组有「暂停询问」冲突返回 `GROUP_CONFLICT_PAUSE`，客户端未关闭、0 数据改动）→ ② 关闭客户端并确认退出、取跨进程迁移锁 → ③ 分组会话原子随迁（`transferring` 阶段，按成员真实所在源分批、同事务提交；若随迁失败则**中止切号、不写入目标登录态**）→ ④ 写入目标凭据 → ⑤ 启动客户端并验证。目标本来就是当前账号（`ALREADY_ACTIVE`）时不会迁移/复制任何会话。
  - 必须先向用户确认“要切换到哪个账号、确认后客户端会自动重启”再执行。
  - 返回 `ALREADY_ACTIVE` 表示已是该账号，无需操作；`SWITCH_SCHEDULED` 表示已安排切换。
  - 切换前原登录态会自动备份到 `~/.workbuddy/toolbox/backups/pre-switch-*.info`。
  - **切换前会在同一账号的刷新锁内预检 refreshToken**（拿到锁后重读磁盘最新快照）：该令牌一次性轮换，快照里的旧令牌可能已被服务端撤销（`session revoked`），而 accessToken 仍然有效 —— 本地校验查不出，只有真正发起 refresh 才能暴露。
    - 服务端明确拒绝（401/403）→ `SNAPSHOT_EXPIRED`，**不会关闭客户端、不会写入任何文件**；引导用户 `accounts login start --account <账号名>` 重新登录（或先在客户端登录后 `accounts bind <账号名> --force`）。
    - 结果不明（网络不可达 / 5xx / 无法解密 / 响应缺令牌 / 拿不到锁）→ `PRECHECK_UNVERIFIED`，**默认暂停切换**（网络不可达不等于令牌有效，也不等于刷新没发生）。先恢复网络或重新登录；只有用户明确要求离线继续时才加 `--allow-unverified`。
    - 令牌已轮换但无法重新封装或写回失败 → `SNAPSHOT_WRITE_FAILED`，阻止切换；写回失败时同目录会有 `<uid>.info.rotated-<时间>` 可恢复副本，新令牌不丢。
    - 预检成功时会把服务端返回的新令牌重新封装并在锁内写回快照，保证轮换链完整。
  - **外部 OAuth 快照切号风险门禁**：工具箱网页 OAuth 授权入库的快照会标记 `auth_source="external_oauth"`。这类凭据切入客户端后首刷令牌可能被服务端拒绝（401/12153），因此 `accounts switch` 在预检 refresh 之前就会拦截未确认请求并报 `OAUTH_SWITCH_CONFIRM_REQUIRED`（Web 确认弹窗会要求用户勾选风险确认框后才会传 `confirm_oauth_switch: true`；CLI 只有在向用户说明风险并获得明确同意后，才允许加 `--confirm-oauth-switch` 重试）。切号确认弹窗同时固定写明：「若网页自动显示为上一个账号，不要点退出登录（会连带注销当前有效会话）」。
  - 切换进度写入 `~/.workbuddy/toolbox/switch-state.json`（排队 → 关闭客户端 → [开启分组随迁时：正在随迁分组会话 transferring] → 写入登录态 → 启动客户端 → 等待确认 → 完成/失败），接口返回 `op_id`；失败时 `code`/`message` 会写明原因，可直接转述给用户。`relay now` 失败返回 `RELAY_PARTIAL` 表示「对话已迁移但账号切换未启动」，要分开汇报，不要笼统说失败。
  - 切换会一并备份并清除客户端的登出标记 `<auth>.logged-out`、`.logout-origin.json`、`.device-report`。**这些文件残留时客户端会忽略写入的登录态并显示已登出**（5.13.x 起）。清除失败返回 `SIDECAR_CLEAR_FAILED`，提示用户关闭 WorkBuddy 后重试。
  - 客户端重启后 worker 会复核实际登录态：要求**连续稳定 14 秒**且无登出标记才判成功（客户端约 2 秒发起 refresh、约 5 秒在 refresh 失败后登出，检查过早会得到假成功）。失败会在 `switch.log` 记 `verify FAILED` 并让切换整体返回失败，此时应告知用户「客户端仍显示未登录」，并让其查看 `~/.workbuddy/logs/daemon.log` 中的 `logoutMarkerHit`。
- **单账号重试（不切换）**：`... accounts probe <账号名>` —— 只重新检查一个绑定账号的登录态与积分，更新账号库状态（`ok` / `failed` / `unauthorized` / `unchecked`），不影响其他账号、不切换、不关客户端。返回 `state`、`report`（含「上次成功读到 X 分」的提示）与 `account`。
- **OAuth 重新登录**（失败/未授权账号卡上的「重新登录此账号」，或登录失效时）：
  1. `... accounts login start --account <已有账号名>`：向官方申请登录 state，返回同时含 `login_id`（推荐读取）与兼容字段 `loginId`（顶层与 `login` 内都有），以及 `verificationUri`（浏览器授权链接，600 秒内有效）。给新账号用 `--bind <账号名>`（登录后自动绑定）；`--variant cn|ai` 缺省按账号域名判断。
  2. 让用户在浏览器打开 `verificationUri` 完成授权，然后 `... accounts login poll <login_id>`：轮询用**发起时固定的档位**（端点 / platform / state），未授权返回 `LOGIN_PENDING`（继续等）；授权完成会拉取账号资料、校验 domain 档位与 UID，一致才把令牌重新封装写入快照并入库，返回 `LOGIN_DONE`。**浏览器打开链接不等于已登录**，CLI 必须以 `result=="LOGIN_DONE"`、`ok:true`（退出码 0）且 `login.ok:true` 为准；失败时顶层 `ok:false`、退出码 1、`result:"LOGIN_FAILED"`（取消为 `LOGIN_CANCELLED`），看 `error.code`（如 `OAUTH_UID_MISMATCH`：授权的账号与要重新登录的账号不一致，已拒绝入库；`OAUTH_TIMEOUT`：授权超时；`OAUTH_CANCELLED`：已取消）与 `login.error` 文案。若用户在轮询中途点了取消，后台在写快照前会复核取消标记，已取消的请求不会落盘凭据并翻回成功。
  3. 取消：`... accounts login cancel <login_id>`（取消命令本身执行成功返回顶层 `ok:true, result:"LOGIN_CANCELLED"`、退出码 0；而 `poll` 轮询到已被取消的登录终态则返回顶层 `ok:false, result:"LOGIN_CANCELLED"`、退出码 1、`error.code:"OAUTH_CANCELLED"`，两者不要混淆）；查看最近请求：`... accounts login status [--account <账号名>]`（返回 `ok:true, result:"LOGIN_STATUS"`，顶层与 `login` 内均带 `login_id`）。
  4. 登录请求存在 `~/.workbuddy/toolbox/oauth-logins.json`（只含状态与官方 state，不含任何令牌），进程重启后可继续轮询同一个 `loginId`；但 CLI 每次 poll 需要带同一个 `loginId`，在 Web 控制台里点「重新登录此账号」会自动轮询到完成。
  5. **防「上次账号记忆」与误点退出（2026-12-30 第三阶段补强）**：
     - 国内版（`platform="workbuddy"`）`verificationUri` 自动追加 `force_login=1`（对齐官方桌面端 `appendLoginPageHintParams` 行为，避免网页端直接展示浏览器记住的上一个账号而不给换号入口；仅拼在 `#` 前、不重复编码 `state`，`platform="workbuddy-ai"` 不追加）。轮询仍严格只用 `loginId` 发起时绑定的 state 与档位。
     - **绝对不要在授权网页上点「退出登录」**：网页登出会在服务端注销该会话，连带作废桌面客户端与工具箱持有的同一会话凭据（这是「登录后被踢下线」的常见诱因之一）。若网页自动记住了别的账号，直接关掉那个标签页，改用**浏览器无痕/隐私窗口**粘贴链接打开。Web 登录弹窗已加红字警示框，并提供「无痕窗口打开（推荐）」「普通窗口打开」按钮（对应 `ui_action` action `login_open_browser`：读默认浏览器 ProgId，Chrome/Brave/Chromium `--incognito`、Edge `--inprivate`、Firefox `-private-window`，启动失败或找不到时自动回退普通窗口并返回 `fallback:true`）。
     - Web 端 `login_start` / `login_poll` / `login_cancel` **在 Web 服务进程内直接调用函数**（不每 1.8s 起 Python 子进程），外层 `ok:true` 表示轮询请求本身正常、登录结果看 `login.completed`/`login.ok`/`login.cancelled`（前端 `app.js` 即按此判断）。**CLI `accounts login start/poll` 自 v1.7.2 起严格区分成败退出码**：`LOGIN_DONE` 且 `login.ok:true` 才顶层 `ok:true` 退出码 0；`LOGIN_FAILED`/`LOGIN_CANCELLED` 终态顶层 `ok:false`、带 `error:{code,message}` 与退出码 1（`login_id` 在顶层与 `login.login_id` 均有）。主动 `cancel` 命令本身成功返回 `ok:true, result:"LOGIN_CANCELLED"` 退出码 0。
     - 凭据来源与自动回写：OAuth 登录入库的快照记录 `auth_source="external_oauth"`；由客户端当前有效 `.info` 同步回工具箱快照的记 `auth_source="client_sync"`。工具箱后台守护进程与总览状态刷新前会做 **45 秒节流的自动回写**（`_maybe_auto_sync_client_snapshot`）：只读桌面已登录账号的 `.info`（绝不写 `.info`、绝不调 refresh），在 `.logged-out` / `.logout-origin.json` 未屏蔽且 `.info` 比快照新时写回对应绑定账号快照（写前自动备份 `pre-sync-*.info`），同步更新 `accounts.json` 的 `auth_source="client_sync"`、`needs_relogin=False`、刷新 `relogin_at` 并清理鉴权缓存。这样桌面端自动刷新 AT/RT 后工具箱快照能自动跟上，不再因快照旧 RT 过期反复报签到/接力 401。可用环境变量 `WORKBUDDY_TOOLBOX_DISABLE_AUTO_SNAP_SYNC=1` 关闭自动回写（测试用）。`find_auth_file()` 在两个 auth 目录都存在 `.info` 时优先选「未被登出标记屏蔽且 mtime 最新」的一份。
- 移除绑定：`... accounts remove <账号名>`（只删除本机快照绑定，不影响账号本身）
- 账号名规则：1~32 位中文/英文/数字/`._-`，以文字或数字开头，不能用 `current`/`client`。
- 要做积分池/接力/多账号迁移，至少绑定两个账号（主号 + 小号）。

## 1. 每日签到

- 当前登录账号：`... wb_toolbox.py checkin`
- 全部绑定账号 + 当前账号：`... wb_toolbox.py checkin --all`
- 指定账号：`... wb_toolbox.py checkin --account <名字>`
- 结果 `SUCCESS` = 本次领取成功；`ALREADY` = 今日已签过（正常，不是失败）；`AUTH_REJECTED`（HTTP 401）= 登录失效，提示用户用 `accounts login start --account <账号名>` 重新登录（或界面「重新登录此账号」）；`FORBIDDEN`（403）= 权限/活动条件不满足。
- 签到是幂等的，重复调用不会多领；**不要循环重复调用**领取接口。
- 静默模式 `--silent` 供计划任务使用：不打印，写入 `~/.workbuddy/toolbox/logs/checkin.log`。

## 1.1 派猫猫旅行与自动签到开关（成长中心，手动 + 可配置自动）

- 只读状态：`... wb_toolbox.py travel status [账号名]`（缺省列出当前登录 + 全部绑定账号）。每行 `label` ∈ `untraveled`（可派出）/ `traveling`（旅行中）/ `arrived`（可领取）/ `finished`（今日已结束）/ `unsupported`（国际版不支持）/ `error`（读取失败），并带 `location_name`、`arrive_at`、`duration_hours`、`reward_credit`、`can_depart`、`can_claim`。
- 手动派出：`... wb_toolbox.py travel depart [账号名]`；手动领取：`... wb_toolbox.py travel claim [账号名]`。**两者都是写操作，执行前必须获得用户确认**；不要循环调用。总览的手动签到/派猫按钮不受自动开关影响，随时可用。
- **自动开关与默认时间（v1.5.0，默认全开，相互独立）**：
  - 查看自动状态：`... wb_toolbox.py travel auto status`（返回 `enabled`（自动派猫开关）、`auto_checkin`（自动签到开关）、`time`（默认时间）、`claim_delay_sec`、`pending`、`run_day`、`last_trigger`、`last_summary`、`last_claim`）。
  - 开关自动派猫：`... wb_toolbox.py travel auto on` / `travel auto off`（写 `config.json` 的 `travel_auto_enabled`）。
  - 修改默认执行时间：`... wb_toolbox.py travel auto --time 08:00`（`HH:MM` 格式，也支持 `travel auto on --time 08:00` 一起改）。
  - 开关自动签到 / 其他面板偏好：`... wb_toolbox.py settings` 查看全部设置；`... wb_toolbox.py settings set --json '{"auto_checkin": false, "travel_time": "09:00"}'` 修改（走 `settings_save` 同一套白名单与格式校验，未知键忽略，`HH:MM` 错误报 `BAD_TIME`，类型错误报 `BAD_REQUEST`，失败不改盘）。
  - 触发规则：每天 Windows 登录后一次 + 每天 `travel_time`（默认 `08:00`）一次。到点时按 `auto_checkin` 决定是否做「每日签到」、按 `travel_auto_enabled` 决定是否「派猫猫旅行」（未派出的派出，已到达的顺手领掉）。两个开关都关时不做空跑调度；**关闭自动派猫后，已在外面的猫到期仍会照常领回**（待领取定时领取始终运行）。电脑休眠、关机或错过时间点，下次开机/下一轮触发补跑。守护进程每 20 秒重新读取 `config.json`，改完无需重启服务即生效。
  - 领取：派出成功后不在接口上轮询，按服务端 `arrive_at`（预计到达时间）加短宽限或派出后固定 **4 小时 10 分（15000 秒）** 设一次性领取点（时间戳秒/毫秒统一归一），到点统一领取一波（同一批账号一起领），领完即止；暂未到达或失败会间隔重试并计入重试次数，达上限后放弃本次记录。**手动领取自清**：若用户在到期前已在面板或手机端手动领过，守护到期发现服务端为空闲（`idle`）会立即清除本地 `pending` 待领取记录、不进入死循环空轮询，后续日期正常自动派猫；账号解绑时对应 `pending` 也同步清理。当天没领到的待领取记录会保留，**下次开机时先补领，再执行当天已开启的任务**。
  - 状态文件：待领取与运行记录保存在 `~/.workbuddy/toolbox/travel-auto.json`（重启不丢）；开关与时间在 `~/.workbuddy/toolbox/config.json`。重试与补跑规则：守护重启会立即补跑一次当天尚未派出的账号与尚未成功的自动签到（已完成的账号零网络请求）；临时性失败（网络异常/5xx）前 3 次每 15 分钟补试，之后降为每 30 分钟低频补试，单日最多补试 24 次后次日再排；**401/403 登录失效与无可用猫/地点不可用不进入自动重试**，在摘要中如实显示「登录已失效（HTTP 401），请重新登录」；签到按账号逐号记录，其余号已签而个别号仅登录失效时显示「签到已完成（某账号 登录已失效需重新登录）」，不误报全体签到未完成。
  - 依赖开机自启守护进程（`WorkBuddyToolbox-Daemon`，见第 6 节）运行；未安装登录自启时不会自动触发，提示用户安装 `-Autostart`（或 `autostart install`）。
- 判断以服务端 `state` 为准：`idle` + `daily_limit_reached` 即官网「累了，明天再来吧」，按已结束汇报；缺 `state` 或未知 `state` 一律当失败，**不要当成 idle**；HTTP 429 只是限流，只有服务端文案明确 daily limit 才算当日已派；派出时按地点列表依次尝试，`location not available` 换下一个地点。
- 结果码：`TRAVEL_DEPARTED`（已派出）/ `TRAVEL_CLAIMED`（已领取，`report` 带奖励积分）/ `TRAVEL_ALREADY`（已在旅行中）/ `TRAVEL_DAILY_LIMIT`（今日已派）/ `TRAVEL_ARRIVED`（已到达，需先领取）/ `TRAVEL_TRAVELING`（旅行中）/ `TRAVEL_NOT_ARRIVED`（还没回来）/ `TRAVEL_SKIPPED`（无地点 / 无 Buddy / 国际版）/ `TRAVEL_ERROR`（读取或操作失败，看 `report`）。
- 仅国内版账号支持成长中心；国际版账号直接短路，不会发请求。
- Web 控制台：与「每日签到」共用总览同一张卡片，右上角自绘下拉切换［每日签到 / 派猫猫旅行］，切到旅行模式才按需读取 `/api/travel`；逐账号给出「派出 / 领取 / 重试」按钮，卡片底部按真实开关与时间说明自动规则；选择记在 localStorage。

## 1.2 对话全文检索与查看会话（上下文洞察 → 会话卡片）

数据来自本机 `~/.workbuddy/projects/` 下全部账号的转录 `.jsonl`，索引与统计同库（`~/.workbuddy/toolbox/insights.db`），首次升级到 1.3.2 会自动清空并后台重建一次（约数秒，页面有进度提示）。

- **面板里用**：点「按工作区分组」右侧的胶囊按钮「对话检索」展开面板（再点一次收起），输入关键词（空格分隔多词，默认同时包含，可勾「任一匹配」），可限定时间范围/账号；结果按会话聚合，点「查看」打开会话弹窗并定位到命中消息。点「复制给 AI 检索」得到一段提示词，直接粘给本 Agent 即可做语义筛选与汇总。
- **查看会话**：每个会话卡片右下角「查看会话」按钮 → 二级弹窗；正文可滚动，左侧目录以用户提问为锚点点击跳转，右上角搜索图标做弹窗内关键词查找（上一个 / 下一个，高亮），X 关闭（Esc 也可）。
- **CLI（供本 Agent 做语义筛选 / 汇总）**：
  - `... wb_toolbox.py search <关键词...> [--days 30 | --start YYYY-MM-DD --end YYYY-MM-DD | --all] [--any] [--role user|assistant] [--uid <账号>] [--sid <会话id>] [--limit 40] [--per-session 3] [--merge] [--include-archived] [--include-deleted] [--no-index]`（`--limit` 默认 40；`--days`/`--start`/`--end` 支持只传 `start` 或只传 `end` 的单边日期筛选）
  - **索引同步与节流**：`search` 默认在检索前触发增量索引同步，但带 **20 秒跨进程节流**（以 `insights.db` 的 `meta.last_sync_ts` 持久化记录为准）：20 秒内连续调用 `search` 直接复用已建索引，不会把正在增长的当前会话 JSONL 每次整文件重解析重写一遍；新对话最长约 20 秒后自动进入索引，需强制立即同步可加 `--no-index` 关闭本次自动同步或间隔后再搜。全文检索内部使用临时表过滤账号会话与排除集（指定 `--uid` 时**不再只搜前 900 个会话**，超过 900 会话的账号也不会随机漏结果；软删/归档排除在 SQL `LIMIT` 之前完成，`total_hits` 为真实命中数）。
  - 返回 `{ok, query, terms, any, role, range, total_hits, sessions:[{id,title,workspace,cwd,uid,account,hits,last_ts,matches:[{idx,ts,role,snippet}]}], sessions_total, scanned, truncated, index}`；`index.running=true` 时说明索引还在重建，稍等重试。
  - 默认搜索全部日期（CLI `--days` 默认为 0，即全部日期；限定近 30 天用 `--days 30`）。关键词是字面匹配（子串、不分大小写），不是正则、不是向量检索。默认排除已在客户端软删的对话（`deleted_at` 正时间戳；加 `--include-deleted` 或 HTTP `include_deleted=1` 包含），同时默认隐藏已归档会话（`status='archived'`，加 `--include-archived` 或 HTTP `hide_archived=0` / `include_archived=1` 包含；显式 `--sid` 单会话检索不受归档隐藏限制）。
  - **做「AI 语义检索」时**：先拆出 2~5 组同义词 / 相关说法分别 `search`（比如“换号/切换账号/切号”），再对命中的会话按 `sid` 读上下文（`search` 的 `query` 关键词参数为必填，空关键词会报 `EMPTY_QUERY`，不能靠 `--sid` 不带关键词读全部消息；若要看某会话全部内容或命名抽样，命名场景用 `titles context` 读取抽样，其他场景需给非空关键词检索或让用户点「查看会话」），最后按会话归纳「哪个号、哪次对话、说了什么」，并附时间与会话标题。
  - 索引里的消息只含用户与助手的可见文本（不含系统提示、工具调用参数、子代理转录），单条超过 2 万字会截断；图片不参与检索。

## 3. 查看用量与积分

- 总览（推荐）：`... status --with-usage --days 7`
- 仅积分与签到状态：`... status`（`--account <名字>` 可查绑定账号）
- 仅本机用量：`... usage --days 7`
- 汇报要点：`credits.total`（当前总积分）、`credits.subscription`、`credits.expiring_soon`（最近到期批次：剩余量/到期时间）、`credits.packages`；`checkin.today_checked_in`、`checkin.streak_days`、`checkin.total_credits`；`usage.by_day` 与 `usage.totals`（Token 与积分消耗）。
- 数字必须照脚本返回值汇报，不要自行估算或编造；`usage.note` 中的口径说明可简要转述。
- 用户问到「活动热力图 / 哪天最活跃 / 连续用了几天」时，引导到 Web 控制台「上下文洞察」页：月历热力图按月展示每日计费 Token 活跃度（7 列周日起、固定 32px 格子、只渲染到今天），点击标题可选年份和月份，‹ › 翻月（只换月历视图，不改整页日期范围），「今天」回到今天并选中当天；悬停显示当日明细，点击某日联动上方图表与统计，再次点击或「取消选中」恢复之前的范围。工具条上的「日期范围」控件点开是自绘弹层（全部 / 今天 / 近 7 天 / 近 30 天 / 本月 / 上月 / 近 90 天 + 任意起止日期 + 清除单日），选「全部」即不限制日期，切换后整页（KPI/图表/统计/会话）同步变化。数据来自 `api/insights`（含 `calendar` 字段，支持 `all=1`）与 `api/insights/calendar`，需先在本机建立索引（页面有「重建索引」按钮）。
