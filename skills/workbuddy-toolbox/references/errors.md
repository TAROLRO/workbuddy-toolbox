# 错误码与处理方式

命令输出非 `ok` 时先读 `report` / `message` 并如实转述，不要自行猜测原因，也不要重试写操作。
与安全相关的三个预检状态（`SNAPSHOT_EXPIRED` / `PRECHECK_UNVERIFIED` / `SNAPSHOT_WRITE_FAILED`）以 SKILL.md「能力边界 → 必须遵守」为准，本文件是完整查表。

## 环境与凭据

- `RUNTIME_NOT_FOUND`：WorkBuddy 安装路径非标准，提示用户用环境变量 `WORKBUDDY_EXE` 指定 `WorkBuddy-app.exe`。
- `NO_AUTH` / `NO_SESSION` / `AUTH_INVALID`：请用户先在 WorkBuddy 客户端登录。
- `KEY_MISMATCH` / `DECRYPT_FAILED`：凭据与当前客户端不匹配，请重新登录后再试。
- `LOGGED_OUT` / `NO_ACCESS_TOKEN`：当前客户端处于已登出或无有效令牌状态，先在客户端登录后再绑定。
- `SNAPSHOT_MISSING`：该账号快照丢失，需重新登录该账号后 `accounts bind <名字> --force`。
- `DB_LOCKED`：数据库被占用，稍后重试（脚本已先备份）。

## 切换与预检

- `SIDECAR_CLEAR_FAILED`：无法清除登出标记等旁路文件（通常被客户端占用），关闭 WorkBuddy 后重试。
- `OAUTH_SWITCH_CONFIRM_REQUIRED`：目标账号的凭据来自工具箱网页 OAuth 授权（`accounts.json` 中 `auth_source="external_oauth"`），切入客户端存在首刷令牌被拒（401/12153）风险。未确认时在预检 refresh 与关客户端之前拦截（`ui_action` 返回 `result:"OAUTH_SWITCH_CONFIRM_REQUIRED"` 与 `oauth_risk:true`，`cmd_accounts_switch` 抛同名 `ToolError`），0 文件改动。处理方式：如实告知用户风险并让其选择——更稳妥的做法是切到客户端原生登录（或先在客户端登录后再绑定）或在「工具箱登录」后用无痕窗口授权；若用户明确知悉风险仍要继续，Web 端勾选风险确认框后重试，CLI 端在用户明确同意后加 `--confirm-oauth-switch`。
- `SNAPSHOT_EXPIRED`：目标账号的 refreshToken 已被服务端撤销（`session revoked`）或属于旧网关（`www.codebuddy.cn`/`copilot.tencent.com`）会话不被 `www.workbuddy.cn` 接受，快照无法再用于切换。**客户端未被关闭、任何文件都未被改动**。优先让用户 `accounts login start --account <账号名>`（v1.6.4 起国内版走 `www.workbuddy.cn` 并带 `X-Domain`）重新登录（或先在客户端登录再 `accounts bind <名字> --force`）；旧快照无法靠代码救活。
- `PRECHECK_UNVERIFIED`：预检结果不明（网络不可达 / 5xx / 无法解密 / 拿不到刷新锁），切换已暂停、未改任何文件。先确认网络恢复或重新登录后再切换；不要默认建议 `--allow-unverified`。
- `SNAPSHOT_WRITE_FAILED`：新令牌已轮换但没能写回主快照（可能已有 `<uid>.info.rotated-<时间>` 副本）。阻止了继续切换；告知用户副本路径并建议重新登录该账号，不要重复切换。
- `SWITCH_VERIFY_FAILED` / `CLIENT_REJECTED`：写入后客户端没保持登录（可能判定会话失效），按提示重新登录该账号。
- 切换后客户端仍显示未登录：查 `switch.log` 的 `verify FAILED` 与 `~/.workbuddy/logs/daemon.log` 的 `logoutMarkerHit`。

## 重新登录（OAuth）

- `OAUTH_START_FAILED`：申请 state 失败，检查网络或稍后重试。
- `OAUTH_DOMAIN_MISMATCH`：授权返回的 domain 与发起档位不符，已拒绝入库。
- `OAUTH_UID_MISMATCH`：授权的账号不是要重新登录的那个，已拒绝入库。
- `OAUTH_SAVE_FAILED`：新登录态写入快照失败（磁盘/权限问题），可重试。
- `BAD_URL` / `OPEN_BROWSER_FAILED`：`login_open_browser` 打开授权页失败。`BAD_URL` 表示链接非 `http(s)`、含引号/空白或超长，已拒绝且未启动浏览器；`OPEN_BROWSER_FAILED` 表示无痕启动失败、普通窗口回退也失败。处理方式：让用户点弹窗「复制链接」手动粘贴到**浏览器无痕窗口**地址栏打开；提醒用户若网页自动显示为上次登录的账号，**不要点「退出登录」**（会在服务端注销当前会话），直接关闭标签页换无痕窗口打开。国内版链接已自动追加 `force_login=1`。

## 接力与旅行

- `TARGET_LOW` / `NO_TARGET`：目标账号余额不足或没有可用目标，换账号或调整阈值/先绑定账号。
- `TRAVEL_ERROR` / `TRAVEL_SKIPPED`：旅行状态读取或操作失败 / 当前不适用（无地点、无 Buddy、国际版），按 `report` 如实转述，不要循环重试。

## 对话迁移、复制与分组（v1.4.0）

- `NO_SELECTION`：未选择任何会话且未显式指定全部（或接力未勾选且未开启分组跟随）。不会执行任何写入；提示用户勾选会话或明确选择全量。
- `PRECHECK_BLOCKED`：工作台执行前预检未通过（如存在未选处理方式的冲突、`pause` 冲突、或 E3 云端映射守卫未确认），整批 0 写入。按 `block_reasons` 调整后再执行，或改用 `copy` 模式。
- `IDEMPOTENCY_CONSUMED`：请求携带的 `idempotency_key` 已对应过一个批次且该批次后来已回滚/失败。幂等键全局至多执行一次，已拒绝写入。如需重新执行请重新生成草稿（前端会自动生成新幂等键）。
- `SESSION_CHANGED`：预检后源会话的归属、删除状态或内容哈希发生变化（并发乐观校验未过），已整批回滚 0 写入。刷新列表重新预检。
- `GROUP_CONFLICT_PAUSE`：分组规则中有会话与目标已有副本冲突，且冲突策略为「暂停询问」。手动切号/接力在关闭客户端与迁移数据之前拦截；到「分组与随迁」调整冲突策略，或加 `--no-follow-groups` 仅切登录态。
- `GROUP_FOLLOW_FAILED`：切号流程中分组随迁阶段失败，已中止写登录态（原账号登录态未改动，客户端可能处于关闭状态，重新打开 WorkBuddy 即可恢复原账号）。按提示排查磁盘/锁后重试。
- `GROUP_FOLLOW_CLIENT_RUNNING`：请求了分组随迁但 WorkBuddy 客户端仍在运行（`--no-launch` 分支），为避免运行中改库已中止且未改任何文件。关闭客户端后重试或加 `--no-follow-groups`。
- `CLIENT_STILL_RUNNING`：切换 worker 关闭客户端多次等待后进程仍未退出，已中止切换（未写登录态、未改数据）。手动关闭 WorkBuddy 后重试。
- `LOCK_TIMEOUT`：等待跨进程迁移互斥锁 `Local\WorkBuddyToolboxMigration` 超时（另一个迁移/回滚/切号随迁正在执行），未进入写库。稍后重试，不要绕过锁并发执行。
- `ROLLBACK_NO_MATCH`：要回滚的历史批次会话当前已不在目标账号（例如后来又迁到了第三个号），为保护后续迁移未做任何回退，也未把清单标为已回滚。请到「任务与回滚」或 `lineage passport` 查看会话当前所在账号，选择最新批次处理。
- `ALREADY_ROLLED_BACK`：该批次已回滚过，不重复执行。
- `NOT_FAST_FORWARD`：请求快进的两个副本不是严格的线性前缀关系（属于双向分叉或证据不足 Unknown），为避免覆盖分叉内容已拒绝。改用并存保留或人工合并。

## AI 会话批量命名（titles，v1.7.0）

统一错误结构为 `{"ok":false,"error":{"code":"...","message":"..."},"report":"..."}`（官方工具返回的单条结果码见末尾）。

- `CONFIRM_REQUIRED`：未获显式确认时拒绝写入。出现场景：① `titles apply --via sqlite`、`sync-replicas --execute`、离线 `titles rollback` 未传 `confirmed=True`（CLI 对应 `--confirmed`）；② 新增配套子命令写操作未加 `--yes`：`share apply` / `share fill-now` / `share inherit-apply` / `share lane-return` / `share lane-protect` 与 `titles policy-save` / `titles auto on` / `titles auto off`（未加 `--yes` 时 0 写入、返回退出码 1，并附带 `error.message` 提示先向用户说明）。处理方式：先向用户说明并取得明确同意，再补 `--confirmed` 或 `--yes` 重跑，不要擅自直接加。
- `CLIENT_RUNNING_CONFIRM_REQUIRED`：客户端正在运行，执行 `apply --via sqlite`、副本同步或离线回滚且未传 `--allow-while-client-running`。触发条件：客户端进程存活；0 写入。处理方式：告知用户「运行中直写库界面不会立即刷新，需重开列表或重启软件才完全显示（或改用官方工具方式立即生效）」，用户同意后再加 `--allow-while-client-running`。
- `SYNC_NOT_CONFIGURED`：执行 `sync-replicas` 同步时前置条件不满足（如绑定账号不足 2 个、共享圈 `allowed_target_uids` 为空或 `sync_all_accounts` 未勾选）。未写任何副本库。处理方式：读取返回的 `reason` 如实转述；共享圈目标账号请到面板「对话迁移 → 分组跟随」里编辑（`allowed_target_uids`），不要手改配置文件绕过。
- `SYNC_POLICY_FORBIDDEN`：在「自动命名整理」总开关未开启/未生效（`title_auto_tidy_enabled=false` 或共享圈前置不满足）时，以非 dry-run 方式强制同步其他账号副本（`sync-replicas --execute`）。命名页总开关开启且前置满足时副本同步由 `title_auto_tidy_enabled` + 共享圈前置统一控制（见 `SHARE_ALL_REQUIRED`）。注意：凡通过 `wb_toolbox.py` 调起的 CLI 与 Web 一样都会在 `_titles()` 注入 `title_auto_enabled` hook，走同一总开关判断；只有不经过 `wb_toolbox.py` 直接 import `wb_titles` 的纯模块调用才回退要求预置策略 `pol-sync-demo` 且 `sync_all_accounts=true`。0 写入。处理方式：告知用户当前只改当前登录账号；如需多账号副本同步，引导在「命名与整理」主页开启「自动命名整理」或执行 `titles auto on --yes`。
- `SHARE_ALL_REQUIRED`（Web 业务返回 `ok:false`，HTTP 200，非系统异常）：在「命名与整理」主页开启「自动命名整理」总开关（`titles_auto_set {enabled:true}`）时，前置条件不满足——分组跟随未开启「全部账号共享全部对话」（`share_circle_config.scope_mode != "all"`），或共享圈规则停用 / 无目标账号。返回 `{ok:false, need_share_all:true, prereq, error:{code:"SHARE_ALL_REQUIRED", message}}`，**不会写入 `config.json`，开关保持关闭**。前端会弹简洁引导窗，点「去开启全部账号共享全部对话」打开共享配置向导（预选 `all`、`returnTo:"titles"`），向导完成后自动回到命名页重试开启。
- `INVALID_VIA`：`apply` 的 `--via` 不是 `prepare`/`sqlite`，或 `rollback` 的 `--via` 不是 `prepare-mcp`/`sqlite`。处理方式：改用受支持的 `--via` 值。
- `INVALID_PLAN_ID`：`plan_id` 为空或含非法字符（只允许 1~80 位字母/数字/`_`/`-`）。处理方式：核对并使用 `titles plan` 返回的原始 `plan_id`。
- `PLAN_NOT_FOUND`：找不到对应 `plan_id` 的计划 JSON（或文件损坏不可读）。处理方式：重新执行 `titles preview` → `titles plan` 生成新计划，不要沿用旧编号。
- `DB_LOCKED`：另一个改名/写库任务正在持有命名写锁，未进入写入。处理方式：稍后重试一次，不要绕过锁并发执行。
- `DB_WRITE_FAILED`：本地 `workbuddy.db` 直写失败，事务已回滚（已做的数据库备份仍在 `backups/`）。处理方式：把 `message` 如实转述给用户，排查数据库占用/磁盘后重试，或改用 `--via prepare` 官方工具。
- `SYNC_WRITE_FAILED`：目标账号本地副本写库失败，事务已回滚。处理方式：如实转述原因，稍后重试 `sync-replicas`（可先 dry-run 再 `--execute`）。
- `ROLLBACK_FAILED`：离线回滚写库失败，事务已回滚，未恢复成功。处理方式：如实转述，可改走 `--via prepare-mcp` 在线恢复当前账号文字。
- `guard_mismatch`（跳过原因码，非顶层 `error.code`）：计划生成后某会话的标题又被改过，当前哈希与 `pre_hash` 不一致，已安全跳过该条（计入 `skipped`，不阻断其他行）。处理方式：告知用户该条被人工改动已跳过；如确需改请重新 `preview`/`plan`。
- `INVALID_TEMPLATE`：自定义模板内容格式不对、模板名为空或没有放任何积木（`titles` 模板保存时）。处理方式：修正模板名称与积木列表后重新保存。
- `AUTO_MODEL_UNAVAILABLE`：Web 后台自动归纳时 `effective_models.chain` 为空（所选模型均超出当前费用上限；模型目录优先本地缓存并合并官方 `/v3/config` 云端模型目录与限免活动（只读 GET、不轮换 RT），未登录/网络失败回落按 uid 缓存的 last-good 目录，且免费档已加 `hy4.1-flash` 兜底，正常不会为空）。未归纳也未写回。处理方式：在策略里勾选可用的低价/限免模型（先跑 `titles models` 看 `free` 与倍率，确认桌面已登录可拉取 `/v3/config`），或放宽费用上限；Web 直连归纳不再按 CLI 白名单排除模型。
- `AUTO_SUMMARY_UNAVAILABLE` / `AUTO_SUMMARY_FAILED` / `SUMMARY_EXCEPTION`：Web 后台纯 HTTP SSE 归纳失败（鉴权、上游、网络或异常），单批会按可重试闸门自动换链上备选模型重试一次。Web `web_run.state` 置为 `error`。处理方式：如实把原因告诉用户，可稍候重试或改用会话内 Agent「`titles context` → 子代理归纳 → `titles draft`」流程兜底。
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
  - **不再单独报错的情形**：模型返回空正文或非 JSON 时，后端按 `ok:true, summaries:[]` 走规则草稿兜底，不再单独发射 `SUMMARY_PARSE_FAILED` / `SUMMARY_EMPTY`。
- `BAD_JSON`：CLI 传入的 `--spec-json` / `--drafts-json` / `--results-json` 等 JSON 字符串语法错误，或 `--drafts-json` 不是数组。未执行写入。处理方式：优先把 JSON 写入临时文件，改用 `--spec-file` / `--drafts-file` / `--results-file` 传入。
- `BAD_JSON_FILE`：读取 `--drafts-file` / `--results-file` / `--spec-file` 指定的文件失败（路径不存在、权限不足或文件内容不是合法 JSON）。处理方式：检查路径与 JSON 格式后重跑。
- `BAD_SPEC`：`--spec-json` 解析结果不是 JSON 对象（例如传了数组或数字）。处理方式：改为 JSON 对象（如 `{"policy_id":"pol-daily"}`）或直接用 `--policy-id <id>`。
- `BAD_ACTION`：子命令缺失或不在白名单。`titles` 支持 `context/preview/plan/draft/apply/record/status/batches/rollback/sync-replicas/models/policies/templates/policy-save/auto`；`share` 支持 `status/preview/apply/fill-now/inherit-apply/lane-return/lane-protect`（缺省 `share` 等价 `share status`）。处理方式：核对子命令拼写，或用 `<命令> -h` 查看参数。
- `TITLES_INTERNAL_ERROR`：`wb_titles` 模块内出现未预期的内部异常兜底返回（非 `ok`）。处理方式：把 `message`/`report` 如实反馈用户，不要反复重试写操作；可先跑 `titles status` 查看计划账本当前进度。
- 官方工具单条结果码（出现在 `titles record --results-file` 的结果项里，而非后端顶层 `error.code`）：`NOT_FOUND`（非当前登录账号可见会话，计入跳过）/ `PERMISSION_DENIED`（`genie` 等特殊来源官方工具禁改，计入跳过）/ `RATE_LIMITED`、`CONFLICT`（可稍候重试一次）/ `OFFICIAL_RENAME_FAILED`（未提供具体错误码时的兜底失败码）。处理方式：重试后仍失败的保留原样并在 `record` 后如实汇报跳过与失败条数。
