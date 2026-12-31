# 错误码与处理方式

命令输出非 `ok` 时先读 `error.code` 与 `error.message`（部分命令另有顶层 `report` 或 `reason`，命名模块错误返回会附带顶层 `reason`），如实转述给用户，不要自行猜测原因，也不要盲目重试写操作。
**CLI 统一 JSON 与退出码约定**：业务失败与参数解析失败（未知子命令、互斥参数冲突、参数格式错误等）一律在 stdout 输出 `{"ok":false,"error":{"code":"...","message":"..."}}` JSON 并以退出码 `1` 结束（不再出现 argparse 裸文本 stderr + exit 2）；只有 `-h`/`--help` 输出纯文本帮助并以退出码 0 结束。业务执行期未捕获异常兜底为 `error.code="UNEXPECTED"`（消息经脱敏），同样退出码 1。
与安全相关的三个预检状态（`SNAPSHOT_EXPIRED` / `PRECHECK_UNVERIFIED` / `SNAPSHOT_WRITE_FAILED`）以 SKILL.md「能力边界 → 必须遵守」为准，本文件是完整查表。

## 环境与凭据

- `RUNTIME_NOT_FOUND`：WorkBuddy 安装路径非标准，提示用户用环境变量 `WORKBUDDY_EXE` 指定 `WorkBuddy-app.exe`。
- `NO_AUTH` / `NO_SESSION` / `AUTH_INVALID`：请用户先在 WorkBuddy 客户端登录。注意 `NO_SESSION` 仅用于「缺少登录态 / 源账号没有可用本地会话」；「用户未选择会话、`--ids` 为空或接力未选对话」一律用 `NO_SELECTION`（见迁移小节），看到 `NO_SESSION` 也要结合 `error.message` 判断，不要对明确的选择为空问题误导用户重新登录。
- `KEY_MISMATCH` / `DECRYPT_FAILED`：凭据与当前客户端不匹配，请重新登录后再试。
- `LOGGED_OUT` / `NO_ACCESS_TOKEN`：当前客户端处于已登出或无有效令牌状态，先在客户端登录后再绑定。
- `SNAPSHOT_MISSING`：该账号快照丢失，需重新登录该账号后 `accounts bind <名字> --force`。
- `DB_LOCKED`：数据库被占用，稍后重试（脚本已先备份）。
- `HELPER_TIMEOUT` / `HELPER_PROTOCOL` / `RUNTIME_UNAVAILABLE`：凭据助手互斥锁获取超时（`HELPER_TIMEOUT`，不会再未拿到锁也并发跑解密）、解密子进程超时或协议输出异常。工具箱会先尝试内存缓存与磁盘 `token-cache.json` 回退，再尝试一次隔离 worker 解密兜底；仍失败才抛出。处理方式：稍后重试一次，不要并发重复发起解密。

## 切换与预检

- `SIDECAR_CLEAR_FAILED`：无法清除登出标记等旁路文件（通常被客户端占用），关闭 WorkBuddy 后重试。
- `OAUTH_SWITCH_CONFIRM_REQUIRED`：目标账号的凭据来自工具箱网页 OAuth 授权（`accounts.json` 中 `auth_source="external_oauth"`），切入客户端存在首刷令牌被拒（401/12153）风险。未确认时在预检 refresh 与关客户端之前拦截（`ui_action` 返回 `result:"OAUTH_SWITCH_CONFIRM_REQUIRED"` 与 `oauth_risk:true`，`cmd_accounts_switch` 抛同名 `ToolError`），0 文件改动。处理方式：如实告知用户风险并让其选择——更稳妥的做法是切到客户端原生登录（或先在客户端登录后再绑定）或在「工具箱登录」后用无痕窗口授权；若用户明确知悉风险仍要继续，Web 端勾选风险确认框后重试，CLI 端在用户明确同意后加 `--confirm-oauth-switch`。
- `SNAPSHOT_EXPIRED`：目标账号的 refreshToken 已被服务端撤销（`session revoked`）或属于旧网关（`www.codebuddy.cn`/`copilot.tencent.com`）会话不被 `www.workbuddy.cn` 接受，快照无法再用于切换。**客户端未被关闭、任何文件都未被改动**。优先让用户 `accounts login start --account <账号名>`（v1.6.4 起国内版走 `www.workbuddy.cn` 并带 `X-Domain`）重新登录（或先在客户端登录再 `accounts bind <名字> --force`）；旧快照无法靠代码救活。
- `PRECHECK_UNVERIFIED`：预检结果不明（仅限网络不可达 `HTTP -1` / 5xx / 429 限流 / 响应不完整 / 无法解密 / 拿不到刷新锁等结果不明情形），切换已暂停、未改任何文件。**服务端明确拒绝（HTTP 401/403、业务码 `12153`、文案含 `session revoked`/`invalid_grant` 及其他非 429 的 4xx）一律归为 `SNAPSHOT_EXPIRED` 或明确拒绝，不会进入 `PRECHECK_UNVERIFIED`，`--allow-unverified` 也绝不放行明确拒绝**。处理方式：先确认网络恢复或重新登录后再切换；不要默认建议 `--allow-unverified`。
- `SNAPSHOT_WRITE_FAILED`：新令牌已轮换但没能写回主快照（会留下 `<uid>.info.rotated-<时间>-<随机>` 救急副本）。阻止了继续切换；告知用户副本路径并建议重新登录该账号，不要重复切换。（主文件缺失、损坏或比救急副本更旧的情况下，工具箱会在刷新锁内优先自动把有效的 `.rotated-*` 救急副本恢复回主快照，避免把仍有救的新令牌误判成 `SNAPSHOT_EXPIRED`。）
- `SWITCH_VERIFY_FAILED` / `CLIENT_REJECTED`：写入后客户端没保持登录（可能判定会话失效），按提示重新登录该账号。
- `SWITCH_PARTIAL_APPLIED`：目标 `.info` 主凭据已写入磁盘，但写后读回校验（已自动短退避重试）或二次登出标记清理仍未完全完成。错误文案会明确说明**不是「已放弃写入」**。**严禁马上重复切换或把旧备份 `.info` 回写**（旧 refreshToken 可能已轮换失效，回写必坏）；让客户端按当前磁盘凭据启动，请用户打开 WorkBuddy 确认实际登录账号，未登录成功再对该账号执行网页 OAuth 重登。
- `CLIENT_RUNNING`（或提示指定 `--no-launch` 但客户端在运行）：指定了不启动客户端（`--no-launch`）但 WorkBuddy 仍在运行，工具箱拒绝在运行中的客户端下热写凭据（避免客户端内存旧凭据回写覆盖）。先关闭客户端后重试，或去掉 `--no-launch` 走正常重启切换。
- `CLIENT_LAUNCH_FAILED`：切号凭据已写入磁盘，但未找到启动器自动拉起 WorkBuddy。告知用户手动打开 WorkBuddy 客户端确认登录，不要重复执行迁移或重写凭据。
- `SWITCH_BUSY`：已有正在进行的切号或接力任务（检测到未终态 `switch-state.json` 或并发接力互斥锁占用）。手动与自动并发时已安全拦截第二路（避免对话搬到 A 而客户端切到 B），稍后待前一任务完成后再操作。
- 切换后客户端仍显示未登录：查 `switch.log` 的 `verify FAILED` 与 `~/.workbuddy/logs/daemon.log` 的 `logoutMarkerHit`。

## 重新登录（OAuth）

- `OAUTH_START_FAILED`：申请 state 失败，检查网络或稍后重试。
- `OAUTH_DOMAIN_MISMATCH`：授权返回的 domain 与发起档位不符，已拒绝入库。
- `OAUTH_UID_MISMATCH`：授权的账号不是要重新登录的那个，已拒绝入库。
- `OAUTH_SAVE_FAILED`：新登录态写入快照失败（磁盘/权限问题），可重试。
- `OAUTH_NOT_FOUND`：`poll`/`cancel` 传入的 `login_id` 不存在或已过期清理（若 Agent 传了 `None`/`"None"`，说明上一步 `start` 没取对字段——`start` 返回的键同时有顶层 `login_id`、`login.login_id` 与兼容 `loginId`，不要读错键名后硬传 `None`）。处理方式：重新 `accounts login start` 获取有效 `login_id`。`OAUTH_TIMEOUT`：浏览器授权超时未完成，已按失败终态返回（`result:"LOGIN_FAILED"`），请用户重新发起；`OAUTH_CANCELLED`：用户主动取消（`result:"LOGIN_CANCELLED"`，`error_code` 同步透出在 `login.error_code`）。
- `OAUTH_NO_UID` / `OAUTH_DOMAIN_MISMATCH`：授权资料缺少有效 uid（不会以空值相等误判通过），或授权域与发起档位不一致，均已拒绝写入快照。
- **`poll` / `cancel` / `status` 返回契约区分（v1.7.2）**：
  - `accounts login poll <login_id>` 轮询到「被取消的登录终态」：返回 `result:"LOGIN_CANCELLED"`，`error_code:"OAUTH_CANCELLED"`；CLI 下顶层 `ok:false`、`error:{code,message}`、退出码 `1`（Web `login_poll` 外层仍 `ok:true`，前端看 `login.completed`/`login.ok`/`login.cancelled`）。轮询超时为 `result:"LOGIN_FAILED"`、`error.code:"OAUTH_TIMEOUT"`、退出码 1。
  - `accounts login cancel <login_id>` **主动取消命令本身执行成功**：返回顶层 `ok:true`、`result:"LOGIN_CANCELLED"`、退出码 `0`（取消动作已完成；`login.cancelled=true`），**不要误判成命令失败去重试**。
  - `accounts login status [--account <名字>]`：返回 `ok:true, result:"LOGIN_STATUS"`，`login_id` 在顶层与 `login.login_id` 同时提供（无历史请求时 `login` 为 `null`）。
  - 其余 OAuth 失败兜底码：`OAUTH_FAILED`（未给出具体 `error_code` 的登录失败兜底）、`OAUTH_BAD_RESPONSE`（申请 state 或换令牌响应非预期 JSON/缺字段）、`OAUTH_PROFILE_FAILED`（授权后拉取账号资料失败，未入库）。
- `BAD_URL` / `OPEN_BROWSER_FAILED`：`login_open_browser` 打开授权页失败。`BAD_URL` 表示链接非 `http(s)`、含引号/空白或超长，已拒绝且未启动浏览器；`OPEN_BROWSER_FAILED` 表示无痕启动失败、普通窗口回退也失败。处理方式：让用户点弹窗「复制链接」手动粘贴到**浏览器无痕窗口**地址栏打开；提醒用户若网页自动显示为上次登录的账号，**不要点「退出登录」**（会在服务端注销当前会话），直接关闭标签页换无痕窗口打开。国内版链接已自动追加 `force_login=1`。

## 接力与旅行

- `TARGET_LOW` / `NO_TARGET`：目标账号余额不足或没有可用目标，换账号或调整阈值/先绑定账号。
- `RELAY_PARTIAL`：`relay now` 对话已按模式处理（如 `move` 已迁走），但后续切换任务未能排上/启动（`result` 与 `error.code` 均为 `RELAY_PARTIAL`，具体原因在 `switch_code` 如 `SWITCH_SPAWN_FAILED`）。处理方式：告知用户对话当前所在账号与切号未完成两件事，使用 Web「历史与恢复」的「仅重试切换」或单独 `accounts switch` 切到目标账号，**不要直接重跑整个 `relay now` 以免重复处理对话**。worker 后续执行失败时也会在 `switch-state.json` 标 `failed` 并注明对话处理结果。
- `LANE_STAY`：临时车道保护下其余候选均已跳过，保护性驻守当前号（返回 `ok:false, error.code="LANE_STAY"`，退出码 1）。**这是预期保护而非系统故障**：不要绕过车道强行切号或循环重试；如需恢复全局顺位由用户确认后执行 `share lane-return`（或面板「回到全局顺位」）。
- `TRAVEL_ERROR` / `TRAVEL_SKIPPED` / `TRAVEL_IDLE` / `TRAVEL_NOT_ARRIVED`：旅行状态读取或操作失败 / 当前不适用（无地点、无 Buddy、国际版，国际版签到与派猫直接短路返回跳过不算失败）/ 当前无待领取行程（服务端已 `idle`，守护会自动清理卡住的本地待领取记录）/ 服务端尚未到达（带重试上限退避重试）。按 `report` 如实转述，不要循环重试。
- `CHECKIN_UNSUPPORTED`（签到单项字段 `code`，非失败）：国际版账号不支持成长中心签到时，`checkin_one` 直接短路返回 `{"ok":true,"result":"SKIPPED","code":"CHECKIN_UNSUPPORTED","needs_attention":false,...}`（顶层 `ok:true`、不发签到网络请求、不计入失败或待关注）。向用户说明该账号为国际版、不支持签到即可，不要重试或提示重新登录。
- `FORBIDDEN`（HTTP 403）：接口可达但服务端拒绝权限/活动条件（与 HTTP 401 登录失效严格区分）。签到遇 403 记 `FORBIDDEN`（不触发 `call_with_token_retry` 清缓存重解密、不判 `SNAPSHOT_EXPIRED`）；积分汇总查询遇 403 抛 `ToolError("FORBIDDEN")`。处理方式：如实告知权限/活动限制，不要引导重新登录或绕过。
- `CREDITS_PACKAGES_FAILED`：积分套餐明细子接口（免费/付费套餐列表）任一返回非 2xx/业务失败时，`fetch_credits_snapshot` 抛出 `ToolError("CREDITS_PACKAGES_FAILED")`，不再伪造 HTTP 200 残缺列表。账号状态记录为读取失败并保留上一次成功的 `last_credits` 与 `earliest_expiry`（不被残缺列表覆盖，避免「临期优先」排序错乱）。处理方式：稍后重试查询；若持续失败如实告知套餐明细暂不可用。

## 对话迁移、复制与分组（v1.4.0）

- `NO_SELECTION`：未选择任何会话、显式传了空 `--ids`（如 `--ids ""`）且未指定 `--all`（或接力未勾选且未开启分组跟随）。不会执行任何写入；提示用户勾选会话或明确选择全量。`--ids` 与 `--all`（接力再加 `--session-id` 三选一）同传报 `BAD_REQUEST` 而非静默优先级覆盖。
- `E3 云端映射守卫`（预检 `PRECHECK_BLOCKED` / 阻断原因）：`move` 移动遇到源会话存在 `edge_sync_mapping` 云端同步映射且未确认清理映射（`confirm_mapping_move` 默认 False）。处理方式：向用户说明清理映射的影响，改用 `copy` 模式，或在用户明确同意后加 `--reset-cloud-mapping` 重试（清理前已做删前 `.db` 整库备份，回滚可恢复映射记录）。
- `PRECHECK_BLOCKED`：工作台执行前预检未通过（如存在未选处理方式的冲突、`pause` 冲突、或 E3 云端映射守卫未确认），整批 0 写入。按 `block_reasons` 调整后再执行，或改用 `copy` 模式。
- `IDEMPOTENCY_CONSUMED`：请求携带的 `idempotency_key` 已对应过一个批次且该批次后来已回滚/失败。幂等键全局至多执行一次，已拒绝写入。如需重新执行请重新生成草稿（前端会自动生成新幂等键）。
- `SESSION_CHANGED`：预检后源会话的归属、删除状态或内容哈希发生变化（并发乐观校验未过），已整批回滚 0 写入。刷新列表重新预检。
- `GROUP_CONFLICT_PAUSE`：分组规则中有会话与目标已有副本冲突，且冲突策略为「暂停询问」。手动切号/接力在关闭客户端与迁移数据之前拦截；到「分组与随迁」调整冲突策略，或加 `--no-follow-groups` 仅切登录态。
- `GROUP_FOLLOW_FAILED`：切号流程中分组随迁阶段失败，已中止写登录态（原账号登录态未改动，客户端可能处于关闭状态，重新打开 WorkBuddy 即可恢复原账号）。按提示排查磁盘/锁后重试。
- 分组随迁遇到客户端仍在运行：请求了分组随迁但客户端在运行（`--no-launch` 分支）时，统一返回 `CLIENT_RUNNING`（或并入 `GROUP_FOLLOW_FAILED` 包装，具体 `error.code` 以返回为准），为避免运行中改库已中止且未改任何文件。关闭客户端后重试，或加 `--no-follow-groups` 仅切登录态。
- `CLIENT_STILL_RUNNING`：切换 worker 关闭客户端多次等待后进程仍未退出，已中止切换（未写登录态、未改数据）。手动关闭 WorkBuddy 后重试。
- `LOCK_TIMEOUT`：等待跨进程迁移互斥锁 `Local\WorkBuddyToolboxMigration` 超时（另一个迁移/回滚/切号随迁正在执行），未进入写库。稍后重试，不要绕过锁并发执行。
- `ROLLBACK_NO_MATCH`：要回滚的历史批次会话当前已不在目标账号（例如后来又迁到了第三个号），为保护后续迁移未做任何回退，也未把清单标为已回滚。请到「任务与回滚」或 `lineage passport` 查看会话当前所在账号，选择最新批次处理。
- `ALREADY_ROLLED_BACK`：该批次已回滚过，不重复执行。
- `NOT_FAST_FORWARD`：请求快进的两个副本不是严格的线性前缀关系（属于双向分叉或证据不足 Unknown），为避免覆盖分叉内容已拒绝。改用并存保留或人工合并。

## AI 会话批量命名（titles，v1.7.0）

统一错误结构为 `{"ok":false,"error":{"code":"...","message":"..."},"report":"...","reason":"..."}`（`_err` 同时补顶层 `reason` 与 `report`；CLI 层 `ToolError` 直接抛出时返回含 `error.message` 的 `{"ok":false,"error":{"code","message"}}` 退出码 1。官方工具返回的单条结果码见末尾）。

- `CONFIRM_REQUIRED`：未获显式确认时拒绝写入。出现场景：① `titles apply --via sqlite`、离线 `titles rollback`（**包括 `--via prepare-mcp` 非 dry-run**，模块层所有 `via` 的非 dry-run 回滚都要求 `confirmed`）未传确认；② `sync-replicas` 未加 `--execute`（`--execute` 即副本同步确认）；③ 新增配套子命令写操作未加 `--yes`：`share apply` / `share fill-now` / `share inherit-apply` / `share lane-return` / `share lane-protect` 与 `titles policy-save` / `titles auto on` / `titles auto off`（未加 `--yes` 时 0 写入、返回退出码 1，并附带 `error.message` 提示先向用户说明）。处理方式：先向用户说明并取得明确同意，再按命令对应补参重跑：`apply`/`rollback` 补 `--confirmed`（或确认 `rollback` 的 `--execute`），`sync-replicas` 补 `--execute`（**它没有 `--yes` 参数，不要补 `--yes`**），配套子命令补 `--yes`。不要擅自直接加确认参数。
- `CLIENT_RUNNING_CONFIRM_REQUIRED`：客户端正在运行，执行 `apply --via sqlite`、副本同步或离线回滚且未传 `--allow-while-client-running`。触发条件：客户端进程存活；0 写入。处理方式：告知用户「运行中直写库界面不会立即刷新，需重开列表或重启软件才完全显示（或改用官方工具方式立即生效）」，用户同意后再加 `--allow-while-client-running`。
- `SYNC_NOT_CONFIGURED`：执行 `sync-replicas` 同步时前置条件不满足（如绑定账号不足 2 个、共享圈 `allowed_target_uids` 为空或 `sync_all_accounts` 未勾选）。未写任何副本库。处理方式：读取返回的 `reason` 如实转述；共享圈目标账号请到面板「对话迁移 → 分组跟随」里编辑（`allowed_target_uids`），不要手改配置文件绕过。
- `SYNC_POLICY_FORBIDDEN`：在「自动命名整理」总开关未开启/未生效（`title_auto_tidy_enabled=false` 或共享圈前置不满足）时，以非 dry-run 方式强制同步其他账号副本（`sync-replicas --execute`）。命名页总开关开启且前置满足时副本同步由 `title_auto_tidy_enabled` + 共享圈前置统一控制（见 `SHARE_ALL_REQUIRED`）。注意：凡通过 `wb_toolbox.py` 调起的 CLI 与 Web 一样都会在 `_titles()` 注入 `title_auto_enabled` hook，走同一总开关判断；只有不经过 `wb_toolbox.py` 直接 import `wb_titles` 的纯模块调用才回退要求预置策略 `pol-sync-demo` 且 `sync_all_accounts=true`。0 写入。处理方式：告知用户当前只改当前登录账号；如需多账号副本同步，引导在「命名与整理」主页开启「自动命名整理」或执行 `titles auto on --yes`。
- `SHARE_ALL_REQUIRED`（Web 业务返回 `ok:false`，HTTP 200，非系统异常）：在「命名与整理」主页开启「自动命名整理」总开关（`titles_auto_set {enabled:true}`）时，前置条件不满足——分组跟随未开启「全部账号共享全部对话」（`share_circle_config.scope_mode != "all"`），或共享圈规则停用 / 无目标账号。返回 `{ok:false, need_share_all:true, prereq, error:{code:"SHARE_ALL_REQUIRED", message}}`，**不会写入 `config.json`，开关保持关闭**。前端会弹简洁引导窗，点「去开启全部账号共享全部对话」打开共享配置向导（预选 `all`、`returnTo:"titles"`），向导完成后自动回到命名页重试开启。
- `INVALID_VIA`：`apply` 的 `--via` 不是 `prepare`/`sqlite`，或 `rollback` 的 `--via` 不是 `prepare-mcp`/`sqlite`（CLI 已移除 argparse `choices` 拦截，非法值会真正返回此 JSON 错误码与退出码 1）。处理方式：改用受支持的 `--via` 值。
- `CURRENT_UID_REQUIRED`：`apply --via sqlite` 无法确认当前桌面登录账号 uid（未登录或读不到当前 uid），为避免跨账号误写已硬拒绝（0 写入）。处理方式：先在 WorkBuddy 客户端登录目标账号，确认当前桌面账号无误后再重试，或改用 `--via prepare` 官方工具通道。
- `BAD_PLAN`：Web 后台自动执行任务 `titles_execute_web` 收到空 `plan_id`（返回 `{"ok":false,"started":false,"error":{"code":"BAD_PLAN",...}}`，`started:false`）。前端已按 `started === false` 判启动失败处理，不会显示为已排队。处理方式：确认计划已用 `titles plan` 成功创建并带有效 `plan_id` 重试。
- 隐式副本同步客户端运行拦截（`replica_sync_ok:false`，非本地写入失败）：自 v1.7.2 起，`apply`/`record` 触发的自动副本同步**不再硬编码 `allow_while_client_running=True`**；当 WorkBuddy 客户端正在运行时，隐式副本同步会被 `CLIENT_RUNNING_CONFIRM_REQUIRED` 拦截。本地改名本身仍成功（顶层 `ok:true`），但返回 `replica_sync_ok:false`、`replica_sync_error` 且不置 `replica_sync_done=true`。处理方式：如实告知用户本机已改、其他账号副本暂未同步；待客户端关闭后执行 `titles sync-replicas --plan-id <id> --execute` 补齐（或用户明确同意在运行中写副本时加 `--allow-while-client-running`）。
- `DRAFT_NO_MATCH`：`titles draft` 传入的 `drafts` 为空数组或所有 `sid` 均不属于该计划（没有任何条目被实际更新）。未修改任何草稿与批次状态，避免误把批次翻成 `drafted` 诱导写入占位草稿。处理方式：从 `titles context` 的 `need_ai_items` 取真实 `sid` 构造非空草稿数组重试。
- `PENDING_AI_NOT_DRAFTED`（跳过原因/计数字段 `skipped_pending_ai`，非顶层失败码）：`apply` 跳过了 `needs_ai=true` 且尚未 `draft` 定稿（状态不是 `drafted`）的选中项，防止把首句占位草稿或用户修改要求原文直接写成会话名。处理方式：先对这些条目执行 `titles context` → 归纳 → `titles draft`，确认最终标题后再 `apply`。
- `INVALID_PLAN_ID`：`plan_id` 为空或含非法字符（只允许 1~80 位字母/数字/`_`/`-`）。处理方式：核对并使用 `titles plan` 返回的原始 `plan_id`。
- `PLAN_NOT_FOUND`：找不到对应 `plan_id` 的计划 JSON（或文件损坏不可读）。处理方式：重新执行 `titles preview` → `titles plan` 生成新计划，不要沿用旧编号。
- `DB_LOCKED`：另一个改名/写库任务正在持有命名写锁，未进入写入。处理方式：稍后重试一次，不要绕过锁并发执行。
- `DB_WRITE_FAILED`：本地 `workbuddy.db` 直写失败，事务已回滚（已做的数据库备份仍在 `backups/`）。处理方式：把 `message` 如实转述给用户，排查数据库占用/磁盘后重试，或改用 `--via prepare` 官方工具。
- `SYNC_WRITE_FAILED`：目标账号本地副本写库失败，事务已回滚。处理方式：如实转述原因，稍后重试 `sync-replicas`（可先 dry-run 再 `--execute`）。
- `ROLLBACK_FAILED`：离线回滚写库失败，事务已回滚，未恢复成功。处理方式：如实转述，可改走 `--via prepare-mcp` 在线恢复当前账号文字。
- `guard_mismatch`（跳过原因码，非顶层 `error.code`）：计划生成后某会话的标题又被改过，当前哈希与 `pre_hash` 不一致，已安全跳过该条（计入 `skipped`，不阻断其他行）。处理方式：告知用户该条被人工改动已跳过；如确需改请重新 `preview`/`plan`。
- `INVALID_TEMPLATE`：自定义模板内容格式不对、模板名为空或没有放任何积木（`titles` 模板保存时）。处理方式：修正模板名称与积木列表后重新保存。
- `AUTO_MODEL_UNAVAILABLE`：Web 后台自动归纳时 `effective_models.chain` 为空（所选模型均超出当前费用上限；模型目录优先本地缓存并合并官方 `/v3/config` 云端模型目录与限免活动（只读 GET、不轮换 RT），未登录/网络失败回落按 uid 缓存的 last-good 目录，且免费档已加 `hy4.1-flash` 兜底，正常不会为空）。未归纳也未写回。处理方式：在策略里勾选可用的低价/限免模型（先跑 `titles models` 看 `free` 与倍率，确认桌面已登录可拉取 `/v3/config`），或放宽费用上限；Web 直连归纳不再按 CLI 白名单排除模型。
- `AUTO_SUMMARY_UNAVAILABLE` / `AUTO_SUMMARY_FAILED` / `SUMMARY_EXCEPTION` / `AUTO_APPLY_NO_EFFECT`：Web 后台纯 HTTP SSE 归纳失败（鉴权、上游、网络、解析或异常）或写回后实际生效 0 条，Web `web_run.state` 置为 `error`（`done` 为真实写回数，绝不拿总数顶替）。处理方式：如实把原因告诉用户，可稍候重试或改用会话内 Agent「`titles context` → 子代理归纳 → `titles draft`」流程兜底。**部分完成不是失败码**：部分条目写回成功、部分未命中保留原标题时 `web_run.state="partial"`（`stage:"部分完成"`、`partial:true`、`undrafted_count` 给出未写回数），前端与调用方应显示警告色提示而非成功或报错，未写回项保持 `pending_ai` 可稍后重跑。
- 归纳通道细分错误码（由后端 `run_summary_batch` hook 返回，`AUTO_SUMMARY_FAILED` 会把 `message` 透出；归纳请求体固定 `reasoning_effort: "none"`、`stream: true`，直连 `/v2/chat/completions`，不拉起子进程、不轮换登录态）：
  - `MODEL_REQUIRED`（不可重试）：归纳请求未指定模型（链上模型 id 为空）。处理方式：在策略里勾选至少一个可用模型后重试。
  - `SUMMARY_AUTH_UNAVAILABLE`（不可重试）：桌面未登录、本地拿不到可用 accessToken，或工具箱解析出的账号与桌面当前登录 uid 不一致。处理方式：先在桌面端登录到当前要整理的账号，再重试后台归纳；该码不代表会话已被改动。
  - `SUMMARY_AUTH_REJECTED`（不可重试）：模型网关返回 401/403，桌面登录态已失效，触发 10 分钟鉴权冷却。处理方式：重新登录桌面端后再重试；冷却期间不要重复发起。
  - `SUMMARY_AUTH_COOLDOWN`（不可重试）：处于 10 分钟鉴权保护冷却中，本次请求未发出。处理方式：等待冷却结束后重试，或改用「复制给 AI」会话内归纳。
  - `SUMMARY_TIMEOUT`（可重试）：HTTP SSE 30 秒无响应，或超过 55 秒批次预算。后端会换链上备选模型再试一次。
  - `SUMMARY_UPSTREAM_BUSY`（可重试）：网关返回 429 或 5xx，或上游返回 overloaded 提示（消息含 `overloaded`）。后端会换链上备选模型再试一次。
  - `SUMMARY_NETWORK`（可重试）：连接中断 / 网络错误（消息含 `temporary`）。后端会换链上备选模型再试一次。
  - `SUMMARY_BAD_REQUEST`（不可重试）：HTTP 4xx 或流内业务错误码（如 11101，通常为请求参数或模型档位不被接受）。不自动换模型；核对模型与参数后重试，或改用「复制给 AI」。注意该码文案不要包含 `500` 或 `timeout` 字样，以免被可重试闸门误判。
  - `SUMMARY_MODEL_ERROR`（兼容保留码）：早期 CLI 通道遗留的模型侧错误；纯 HTTP 通道下一般不再发射，仅作历史兼容。
  - **已删除、不再发射的 CLI 专属码**：`CLI_RUNTIME_NOT_FOUND`、`CLI_ENTRY_NOT_FOUND`、`SUMMARY_CLI_ERROR`。
  - `SUMMARY_PARSE_FAILED`（可重试）：模型返回内容未能解析出 JSON 数组（截断、夹杂无法分离的解释文本等）。后端会退避后换链上备选模型再试一次；重试仍失败则整批标失败，**不会**静默拿规则草稿或需求原文兜底写库。模型返回合法 JSON 数组但漏了个别 sid 时不报此码，未命中项保留原标题并在最终 `partial` 报告中列明。`SUMMARY_EMPTY` 仅为历史兼容保留码。
- `BAD_JSON`：CLI 传入的 `--spec-json` / `--drafts-json` / `--results-json` / `--edits-json` 等 JSON 字符串语法错误，或 `edits`/`drafts`/`results` **不是数组、为空数组、元素非含 `sid` 的对象**（例如把 `--edits-json` 传成单对象 `{"sid":"...","draft":"..."}` 也会被拒绝，不再静默丢掉全部手改标题后返回 `ok:true`）。Web 的 `titles_record` 同样校验非数组拒绝。未执行写入。处理方式：优先把 JSON 数组写入临时文件，改用 `--spec-file` / `--drafts-file` / `--results-file` / `--edits-file` 传入，且数组不能为空。
- `INVALID_BLOCKS`：保存策略/模板或预览模板时，非空 `custom_blocks` / `blocks` 含不支持的积木类型或清理后为空。处理方式：只用 `titles templates` 返回的 `block_types` 类型重新组装积木。
- `BAD_JSON_FILE`：读取 `--drafts-file` / `--results-file` / `--spec-file` 指定的文件失败（路径不存在、权限不足或文件内容不是合法 JSON）。处理方式：检查路径与 JSON 格式后重跑。
- `BAD_SPEC`：`--spec-json` 解析结果不是 JSON 对象（例如传了数组或数字）。处理方式：改为 JSON 对象（如 `{"policy_id":"pol-daily"}`）或直接用 `--policy-id <id>`。
- `BAD_ACTION`：子命令缺失或不在白名单（现在 `accounts`/`sessions` 缺子命令也统一抛 `BAD_ACTION` JSON 退出码 1，不再打印 `-h` 文本退出 0）。`titles` 支持 `context/preview/plan/draft/apply/record/status/batches/rollback/sync-replicas/models/policies/templates/policy-save/auto`；`share` 支持 `status/preview/apply/fill-now/inherit-apply/lane-return/lane-protect`（缺省 `share` 等价 `share status`）。处理方式：核对子命令拼写，或用 `<命令> -h` 查看参数。
- `BAD_REQUEST`：通用参数校验未通过（argparse 层无法解析的参数/未知子命令选项、互斥参数同传如 `--all`+`--ids`、`share apply` 缺非空 settings 或未显式指定 `scope_mode`、`share fill-now` 的 `to_uids` 含圈外 uid 或显式传空列表、pair 参数越界、阈值/周期传非有限浮点 `inf`/`nan` 等）。统一输出 JSON `ok:false` 退出码 1，0 写入。处理方式：按 `error.message` 修正参数，不要带原参数盲目重试。
- `EMPTY_QUERY`：`search` 检索关键词为空或全空白（包括只传 `--sid` 不传关键词）。0 索引同步与检索开销即返回（`search` 会先校验关键词再决定是否同步索引）。处理方式：提供非空关键词；不要试图用空关键词拉取会话全部消息（读全部内容请让用户在面板点「查看会话」）。
- `SHARE_FILL_FAILED`：共享补齐完全失败（`copied=0` 且存在未完成项），常见于 `share inherit-apply` 或补齐写库全部失败。返回带 `errors` 与 `incomplete_count`；注意 `share inherit-apply` 在**部分成功（`copied>0`）时按契约 `ok:true` 但 `errors` 非空**（`error.code` 不存在或 `SHARE_FILL_FAILED` 视情况——统一以 `errors`/`incomplete_count` 为准），`report` 会写明已复制数与未完成数。处理方式：先读 `errors` 排查具体目标/会话原因，稍后重试补齐；Web 面板遇到 `errors` 非空会保留弹窗供重试。
- `SHARE_DISABLE_FAILED`：把共享范围改为 `none`（暂不自动共享）时，停用原共享分组（`groups_save` 或读取）失败。为防「界面说不共享了但后台还在复制」的隐私泄露，整个 `apply` 失败返回且 `config.json` 保持原共享配置不变（fail-closed）。处理方式：稍后重试关闭，或先在面板「对话迁移 → 分组跟随」手动暂停该共享分组后再关闭共享圈。
- `MANIFEST_ITEM_UNVERIFIED` / `BATCH_NOT_FOUND` / `NO_MANIFEST`：旧清单回滚核验失败（会话不在 `lineage_event` 中可核验、声明 `op_id` 但未在 `op_batch` 登记）或找不到批次/迁移清单；清单路径不在 `backups/` 根目录或不叫 `migrate-*.json` 会被路径白名单拒绝。处理方式：通过 `lineage batches` / 面板「历史与恢复」按已登记 `batch_id`/`op_id` 回滚，不要把外来或另存的 JSON 当可信清单回滚。
- `UPDATE_VERSION_CHANGED`：点击确认更新后，在线核对发现远端最新版本号已高于你在确认弹窗里看到的 `target_version`（例如 main 刚推进了新版本）。已中止安装，**不会越级安装未确认的版本**；传给安装函数的版本严格等于你确认过的版本（并已规范化剥掉 `v` 前缀）。处理方式：重新执行 `check-update` 查看最新版本号，向用户确认新版本后再更新。
- `AUTOSTART_FAILED` / `AUTOSTART_VERIFY_FAILED`：开机自启注册/启停/卸载指令失败，或指令已执行但读取计划任务状态核对结果失败（`autostart uninstall` 与 `install` 现在一致透传底层原始 `error.code` 与 `autostart` 字段，不再把 `AUTOSTART_VERIFY_FAILED` 改写成 `AUTOSTART_FAILED`）。**重要**：这两个码可能出现在「计划任务实际已被禁用/修改，只是状态查询受限（如沙箱拦截 `schtasks`）」的场景！处理方式：先运行 `autostart status` 复查三态（`available:false` / `installed:null` 表示查询受限，不代表未安装/未开启），把真实状态如实告诉用户，**不要盲目重装或重复执行卸载**。
- `PORT_IN_USE`：启动本地 Web 面板时默认端口（默认 `8765`）已被占用（服务**不会**偷偷改随机端口）。处理方式：先执行 `ui start` 复用已在运行的健康面板实例；若占用者不是健康工具箱面板，由用户确认后处理占用进程或换 `--port` 指定空闲端口。
- `UI_START_FAILED`：`ui start` 已在后台分离拉起 `serve` 进程，但健康检查在超时窗口内未就绪（`ui start` 本身不是前台阻塞进程）。处理方式：查看 `~/.workbuddy/toolbox/logs/` 日志或稍后直接访问 `url` 确认是否只是启动慢，不要同时拉起多个游离 `serve` 实例。
- `TITLES_INTERNAL_ERROR`：`wb_titles` 模块内出现未预期的内部异常兜底返回（非 `ok`）。处理方式：把 `message`/`report` 如实反馈用户，不要反复重试写操作；可先跑 `titles status` 查看计划账本当前进度。
## 配置并发锁与自更新

- `CONFIG_BUSY`：跨进程配置读-改-写互斥锁 `Local\WorkBuddyToolbox_Config_RMW`（10s 超时）未获取到，本次配置修改 0 写入（不会覆盖其他进程刚写入的设置）。处理方式：稍后重试一次。
- `QUEUE_BUSY`：共享自动补缺队列跨进程命名互斥锁 `Local\WorkBuddyToolbox_ShareFillQueue` 未获取到，本次队列修改未执行（队列项带 `qid` 与处理中时间戳，超过 600 秒的卡死 `processing` 项会自动回收重排）。处理方式：稍后重试，不要手改队列文件。
- `UPDATE_BUSY`：自更新互斥锁 `Local\WorkBuddyToolbox_SelfUpdate` 被另一更新进程持有或无法创建。处理方式：等另一更新结束后重试，不要手动强删锁或并发跑两次更新。
- `UPDATE_CHECK_FAILED` / `UPDATE_NETWORK_FAILED` / `UPDATE_TIMEOUT` / `UPDATE_DOWNLOAD_FAILED`：检查更新接口失败 / 网络连接失败 / 请求超时 / 安装包下载失败。网络与超时类可稍后重试；下载阶段失败发生在写盘前，不会触碰现有安装文件。
- `UPDATE_VERIFY_FAILED`：下载内容校验失败（Git blob SHA-1 不一致、`plugin.json` 缺失或版本号与确认目标不符、staging 结构校验未过等）。已中止安装或触发完整回滚，现有文件保持更新前状态；不要忽略校验强行安装。
- `UPDATE_WRITE_FAILED`：更新文件写入或安装后步骤失败。`install_from_github` 已捕获所有非预期异常并执行回滚；若回滚全部成功，报错会明确「已完成回滚到更新前文件」，若回滚本身有文件未完成，会报「部分文件回滚未完成」并给出保留的备份目录绝对路径（供人工恢复）。遇到后者先把备份目录路径告知用户并停止重复更新。
- `UPDATE_AUTH_REQUIRED` / `UPDATE_GH_FAILED` / `UPDATE_BAD_REMOTE` / `UPDATE_NOT_NEEDED`：私有仓库需要 GitHub Token / `gh` 命令行拉取失败 / 远端仓库或分支响应异常 / 远端版本不高于当前版本无需更新。按 `message` 如实说明，不要把 `UPDATE_NOT_NEEDED` 当故障。

- 官方工具单条结果码（出现在 `titles record --results-file` 的结果项里，而非后端顶层 `error.code`）：`NOT_FOUND`（非当前登录账号可见会话，计入跳过）/ `PERMISSION_DENIED`（`genie` 等特殊来源官方工具禁改，计入跳过）/ `RATE_LIMITED`、`CONFLICT`（可稍候重试一次）/ `OFFICIAL_RENAME_FAILED`（未提供具体错误码时的兜底失败码）。处理方式：重试后仍失败的保留原样并在 `record` 后如实汇报跳过与失败条数。
