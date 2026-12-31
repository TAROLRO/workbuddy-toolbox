---
name: workbuddy-toolbox
description: WorkBuddy 桌面端本地工具箱：每日签到、派猫猫旅行与自动任务、多账号绑定/网页 OAuth 添加账号保存凭据/一键切号与分组随迁、登录失效重新登录、积分余额与批次/本机用量查询、对话全文检索、对话迁移与真复制/血缘回滚、共享圈配置与一键补齐、AI 会话批量重命名与分叉标题整理（命名风格/模板/按需求改/全账号副本同步/回滚）、积分池与积分接力、开机自启、本地 Web 面板、安装更新卸载。当用户提到签到、派猫、积分/余额/到期时间、切号/换号、添加账号、重新登录、搜索查找历史对话、迁移对话、批量改会话标题/整理分叉标题/换命名风格、共享同步、积分接力、打开工具箱面板或安装更新工具箱时使用。WorkBuddy 离线或未登录也可查「上次读到」积分、签到、国内派猫与修改本地设置。
---

# WorkBuddy 工具箱

所有能力由本技能目录下的 `scripts/wb_toolbox.py` 提供（Python 标准库，无第三方依赖）。
执行时用 Bash 运行其绝对路径：

```
python "<本技能目录的绝对路径>/scripts/wb_toolbox.py" <子命令> [参数]
```

在 Windows 的 Git Bash 里用 `python` 或 `python3` 均可。每条命令都输出 JSON：以 `ok` 判断成败（失败退出码 `1`，成功 `0`；**未知子命令、参数格式或互斥错误也统一输出 `ok:false` 的 JSON 且退出码 1**，只有 `-h`/`--help` 输出纯文本帮助退出 0）。优先把 `report` / `summary` 用自然语言转述给用户；报错时先读 `error.code` 与 `error.message`（部分命令另有 `report`/`reason`）；`needs_attention: true` 时必须明确提醒。

> 小贴士（仅 Windows 10/11）：长 JSON 参数优先写临时文件用 `--*-file` 传入（如 `--spec-file`、`--edits-file`、`--drafts-file`、`--policy-file`、`--settings-file`）避免转义出错；下文速查里的 `...` 均代表上面那行 `python "<本技能目录的绝对路径>/scripts/wb_toolbox.py"`。

## 能力边界

**能做**

- 签到与成长中心：每日签到（幂等，可一次签全部账号）；派猫猫旅行：状态查询、手动派出/领取，以及**可独立开关的自动任务**（自动签到 `auto_checkin`、自动派猫 `travel_auto_enabled`，每天登录后与 `travel_time` 固定时刻自动执行，约 4 小时 10 分后统一领取）。
- 多账号：绑定当前登录账号、一键切换（会重启客户端）、单账号重试、OAuth 重新登录、移除绑定。
- 对话与数据：列出对话、**对话全文检索**、**查看会话**、**迁移工作台**（移动归属 `move` 与真复制副本 `copy` 显式分离）、**会话血缘账本与护照**（来源可信度、内容指纹三口径计数与五态关系、线性领先无损快进）、**分组与随切随迁**（`groups` 独立规则组，不占原生 group_id）、**按批次哈希守卫回滚**（`lineage.db` 独立 sidecar 账本，不改 WorkBuddy 表结构）。
- AI 会话批量命名（v1.7.0）：按策略批量整理会话标题与「分叉 (N)」分支名（日期/内容主题/模板积木确定性拼装），支持全账号本地副本同步命名、dry-run 预览与按批次回滚（详见 [references/titles.md](references/titles.md)）。
- 积分与用量：积分余额与到期批次、本机 Token 用量、积分池排序与积分接力（手动或自动）。
- 本地网页面板（总览 / 账号与接力 / 上下文洞察 / 对话迁移，左下角「设置」支持个性化偏好、首次/升级 3 步新手引导、按需隐藏不需要的信息）、`settings` 命令查看与修改偏好、开机自启签到、环境自检 `doctor`。
- 安装与维护：用仓库里的 `install.ps1` 把工具箱装成 WorkBuddy 插件或独立工具、注册登录自启、更新、卸载（详见 [references/system-ops.md](references/system-ops.md) 第 8 节）。

**不做**（功能范围；遇到这类请求直接说明，不要用变通方式实现）

- 不做无上限的接口轮询：派猫猫旅行的自动流程只在「登录后 + 每日固定时刻」各触发一次，派出后固定 4 小时 10 分设一次性领取点统一领一波，不循环刷接口。
- 不内置大模型/不接外部 LLM API：所谓「AI 语义检索」由本 Agent 调 `search` 子命令换关键词、读片段、按会话汇总完成，工具箱本身只做关键词全文检索。同理，AI 会话命名的主题归纳由宿主 Agent 或其派出的 `session-titler` 子代理完成（沿用当前对话模型额度或策略所选便宜/免费模型），工具箱脚本本身不额外接外部 LLM API（注：Web 端「Web 后台自动归纳」由 Web 后端用当前登录账号的访问凭证直连用户已选模型完成归纳，不拉起独立子进程、不轮换登录态，也不外接第三方 LLM API）。
- 不做「每天把所有账号刷一遍」的保活刷新：refreshToken 一次性轮换，只在切换前预检时刷新，不与桌面客户端抢登录态。
- 不做跨端热切客户端内部存储、会话双写/增量同步、桌面悬浮栏、自动更新、重置默认浏览器配置。
- 不把 `~/.workbuddy/toolbox/backups/` 里的备份当作可外发、可分享的导入包（内含登录态）。
- 不支持 macOS / Linux（依赖 Windows 的命名互斥量、计划任务与路径）；国际版账号不支持成长中心，签到与旅行直接短路。

**必须遵守**（行为约束）

- 绝不读取、打印、转述任何令牌与凭据内容（`~/.workbuddy/auth/*.info`、`~/.workbuddy/keyblob`、`accounts.json` 等），只通过脚本的 JSON 结果工作。唯一例外详见 [references/daily-account-usage.md](references/daily-account-usage.md) 第 2 节：切换前预检 refreshToken 成功后，脚本会用客户端本机密钥把新令牌重新封装并写回**目标账号自己的快照**，全程不产生明文落盘、不向用户展示令牌。
- 一切写操作（`accounts switch`、`accounts login start/cancel`、`sessions migrate`、`sessions rollback`、`groups save/delete/run`、`lineage fast-forward`、`relay now`、`relay auto on/off`、`settings set`、`share_setup_apply`、`share_fill_now`、`share_inherit_apply`、`autostart install/uninstall`、`accounts bind/remove`、`travel depart`、`travel claim`、`travel auto on/off`，以及 AI 会话命名中的 `wb_toolbox.py titles apply --via sqlite --confirmed`（直写本地库）、`wb_toolbox.py titles rollback ... --execute`（真正回滚）、`wb_toolbox.py titles sync-replicas ... --execute`（改其他账号副本标题））在执行前必须获得用户确认；`relay now` 与 `accounts switch` 会重启客户端、中断当前会话，确认时要说清楚。凡支持 `--execute` 的命名命令（`rollback`、`sync-replicas`），在加 `--execute` 前**必须先跑不带 `--execute` 的 dry-run 并把预演结果展示给用户看**，用户确认后才执行真写。自动签到（`auto_checkin`）与自动派猫（`travel_auto_enabled`）默认都开启，可在面板左下角「设置 → 总览」或 `settings set --json` 独立开关，自动派猫还可用 `travel auto on|off` 开关；它们依赖开机自启守护进程，首次说明时告知用户即可。修改设置请用面板设置或 `settings set` / `travel auto` 命令（带白名单校验），**不要手改 `config.json`**。
- `accounts switch` 的 refreshToken 预检在**用户确认后、关闭客户端之前**只执行一次（同一账号刷新锁内串行；v1.6.4 起预检通过后把快照哈希 `precheck_sha` 交给 worker，写入阶段哈希一致不再二次刷新）：返回 `SNAPSHOT_EXPIRED` 时当前会话与所有文件均未改动，优先引导用户用 `accounts login start --account <账号名>`（或界面「重新登录此账号」）重新授权；返回 `PRECHECK_UNVERIFIED`（网络不可达/5xx/无法解密，刷新结果不明）时切换已暂停，**不要擅自加 `--allow-unverified` 绕过**，先确认网络或重新登录后再试；返回 `SNAPSHOT_WRITE_FAILED` 时新令牌已轮换但没写回主快照（可能已在同目录留下 `<uid>.info.rotated-*` 可恢复副本），同样不要重复切换，先告知用户原因。
- 不要循环重复调用签到、派出、领取等接口；数字一律照脚本返回值汇报，不估算、不编造。
- 脚本是非官方工具，依赖客户端本地凭据与官方接口；客户端大版本更新后可能失效。遇到认证/格式类错误时如实告知，不要尝试绕过。

## 常用命令速查

标【确认】的是写操作：执行前必须先向用户说明并取得明确同意；新增配套写子命令未加 `--yes` 会返回 `CONFIRM_REQUIRED`（0 写入、退出码 1），命名库写用 `--confirmed`。详细参数与错误码查下方路由表对应文件。

### 签到、派猫、积分与用量
- `... checkin` / `... checkin --all` / `... checkin --account <名字>`：签到当前/全部/指定账号（幂等，不要循环刷）。
- `... travel status [账号名]`：派猫旅行状态；`... travel depart [账号名]` / `... travel claim [账号名]`【确认】：手动派出/领取。
- `... travel auto status|on|off` 或 `... travel auto --time 08:00`【on/off 确认】：自动派猫开关与时间；自动签到用 `... settings set --json '{"auto_checkin":true}'`【确认】。
- `... status [--account <名字>] [--with-usage] [--days 7]`：积分余额、到期批次、签到状态；`... usage --days 7`：本机用量；`... pool [--threshold N]`：积分池按临期优先排序。

### 账号绑定、添加（OAuth 授权入池）与切换
- `... accounts list`：绑定账号与当前登录账号；`... accounts probe <名字>`：只读重查某账号登录态（不切号）。
- `... accounts bind <名字> [--force]`【确认】：绑定当前桌面登录账号；`... accounts remove <名字>`【确认】：移除绑定。
- **网页 OAuth 添加新账号**（只写快照进池、不替换桌面当前登录）：`... accounts login start --bind <备注名可空> --variant cn`（`cn` 国内 / `ai` 国际），从返回取 `login_id`（顶层 `login_id`、`login.login_id`，兼容字段 `loginId`），每 2~3 秒执行 `... accounts login poll <login_id>`。`poll` 返回四种 `result`：进行中是 `LOGIN_PENDING`（`ok:true` 继续等）；**只有 `result=="LOGIN_DONE"` 且顶层 `ok:true`（退出码 0、`login.ok:true`）才算授权成功**；`LOGIN_FAILED` 或 `LOGIN_CANCELLED` 时顶层 `ok:false`、退出码 1，按 `error.code` 与 `login.error` 如实告知用户失败原因，不要当成功也不要对同一已终态 `login_id` 继续轮询。
- 重登已绑定账号：`... accounts login start --account <已绑定名字>`（强制校验 UID 一致）后同样 `poll`；取消用 `... accounts login cancel <login_id>`（已取消的请求不会在后台落盘凭据并翻回成功）。授权页若自动显示旧账号，**绝不点「退出登录」**，复制链接到浏览器无痕窗口打开。
- `... accounts switch <名字>`【确认，会重启客户端中断当前对话】：单次在线预检通过后切号。可选 `--no-launch`（桌面未运行只写凭据不启动）、`--confirm-oauth-switch`（仅用户已知悉并同意外部 OAuth 凭据首刷 401/12153 风险时加）、`--follow-groups` / `--no-follow-groups`、`--no-lane` / `--lane-minutes N`。**严禁擅自加 `--allow-unverified`。**

### 对话检索、迁移、血缘与分组
- `... search <关键词...> [--account <名字>] [--days N] [--role user|assistant] [--any] [--merge]`：跨账号全文检索（默认多词同时包含，`--any` 任一包含，`--merge` 折叠同源副本）。「按语义找对话」由你换关键词多搜几次、读片段自行汇总。
- `... sessions list [--account <名字>]`：列出本地未删除会话。
- `... sessions migrate --to <目标账号名> (--ids <id...> | --all) --mode move|copy [--dry-run] [--full] [--reset-cloud-mapping]`【确认】：`move` 改归属源不再显示，`copy` 真复制新 ID 源保留；先加 `--dry-run` 看预检（dry-run 不写血缘库、不抢主库写锁）。空选择报 `NO_SELECTION` 绝不当作全量；`--all` 与 `--ids` 互斥（同传报 `BAD_REQUEST`）。**E3 云端映射守卫**：`move` 遇到源会话有 `edge_sync_mapping` 云端映射默认拦截，须改用 `copy` 或在用户明确同意清理映射后加 `--reset-cloud-mapping`（`--full` 已含）才执行（清理前自动做删前整库 `.db` 备份）。注意 `--all` 按未软删口径包含归档会话，只迁活跃会话请显式用 `--ids`。
- `... lineage overview|passport <sid或L编号>|diff --a <sidA> --b <sidB>|batches`：血缘账本、护照、五态对比与批次；`... lineage fast-forward --from-sid <A> --to-sid <B>`【确认】：严格线性前缀无损快进。
- `... sessions rollback --op-id <批次id> --dry-run` → 用户确认后去 `--dry-run`【确认】：按哈希守卫回滚，不强拽已二次迁走或回滚规划后又聊了新消息的会话（文件覆盖前自动备份当前 JSONL，覆盖/回收有快照复核）。`--manifest <路径>` 仅限 `~/.workbuddy/toolbox/backups/` 根目录下的 `migrate-*.json`（v3 与可核验 v2 统一走安全回滚通道，`backups/` 外路径一律拒绝）。
- `... groups list` / `... groups preview --trigger manual --target <名字>`（只读）/ `... groups save --json '<规则JSON>'` / `... groups run ...` / `... groups delete <group_id>`【save/run/delete 确认】：工具箱内部 `tool_group` 分组随切随迁，不占用也不直接改原生 `spaces` 语义。

### 共享圈与自动补齐（`share` CLI，与 Web 同源，进程内直调不依赖 8765 端口）
- `... share` 或 `... share status`：只读查共享状态、缺口与新账号提示；`... share preview --settings-json '<settings>'`：只读预演。
- `... share apply (--settings-json '<settings JSON>' | --settings-file <路径>) [--mark-guide-done] --yes`【确认】：应用共享范围。`--settings-*` **二选一必填非空 JSON**，且 JSON 内**必须显式带 `scope_mode`**（缺省或 `{}` 报 `BAD_REQUEST` 0 写入，不会默认全量共享）：`all` 全部账号 / `custom` 部分 / `none` 不共享；`content_mode`：`all` / `spaces` / `manual`。开启「全部账号共享全部对话」传 `{"scope_mode":"all","content_mode":"all"}`。传 `scope_mode:"none"` 关闭时会同步停用原共享分组（不再随切号/接力复制；若停用失败报 `SHARE_DISABLE_FAILED` 且不改配置）。
- `... share fill-now [--to-uids uid1,uid2] --yes`【确认】：立即补齐共享差异副本（`--to-uids` 若传必须非空且全在圈内，省略表示全部圈成员）；`... share inherit-apply --target-uids uid1,uid2 [--contribute-own] [--no-fill] --yes`【确认】：把现有策略同步到新账号（**看结果不能只看 `ok`**：部分成功时 `ok:true` 但 `errors` 非空、`incomplete_count>0`；完全失败 `copied=0` 时 `ok:false, error.code="SHARE_FILL_FAILED"`，务必一并检查 `errors` 与 `incomplete_count` 再向用户汇报）；`... share lane-return --yes` / `... share lane-protect --minutes 60 --yes`【确认】：结束临时车道保护/设置保护分钟数。

### AI 会话批量命名与重命名（titles）
用户让你「重命名/整理全部或部分会话标题」时**可以直接通过脚本完成**（不要求面板开着）：预览 → 建计划 → AI 归纳或按用户指定生成标题 → 给用户看清单并获确认 → 写入。默认只处理**当前登录账号**的会话；其他账号已有副本通过工具箱内置副本同步机制更新（**注意**：当「自动命名整理」总开关 `title_auto_tidy_enabled` 生效且前置满足时，`apply --via sqlite` 与 `record` 会在本地有成功写入项时**自动联动**用 SQL 直写方式同步副本标题；总开关未开启时只改当前账号，如需同步其他账号再用显式 `sync-replicas`）。
- `... titles policies` / `... titles templates`：只读列策略与模板积木（内置 24 套模板 + `block_types`）。
- `... titles policy-save --policy-file <p.json> [--as-new] [--set-default] --yes`【确认】：保存命名策略（`style` 六种风格 `clean/action/plain/minimal/detail/lively`、模板 `tpl_id` 或 `custom_blocks`、分隔符 `sep_override`、长度 `max_len` 6~200）。
- `... titles preview (--policy-id <id> | --ids <sid...> | --spec-file <f.json>)`：纯内存预览（0 写入）。显式 `--ids` 会自动并入 `force_ids` 避免被策略默认范围或「保护手改标题」静默过滤。
- `... titles plan <范围参数同上> [--edits-json '<JSON数组>' | --edits-file <f.json>] [--edits-mode manual_lock|requirement] [--include-archived]`：生成计划与回滚账本（不改标题），拿 `plan_id`（`edits` 必须是 `[{sid, draft}]` JSON 数组，传单个对象或非数组会报 `BAD_JSON` 而非静默丢弃）。用户指定确切标题用默认 `manual_lock`（锁定手改文字直接生效、不走 AI）；用户提「按需求改成某风格/含义」用 `--edits-mode requirement` 让 AI 按要求改写后由后端按模板拼装。
- `... titles context --plan-id <id>`：取待归纳抽样文本与 `style`/`style_hint`，由你或 `session-titler` 子代理（`Agent` 工具 `subagent_type="session-titler"`）归纳非空数组 `[{"sid":"...","summary":"..."}]`（带 `user_requirement` 的条目也可产出按要求改好的 `{"sid":"...","title":"完整标题"}`），写入临时文件后 `... titles draft --plan-id <id> --drafts-file <drafts.json>` 得到后端拼装好的最终标题（空数组或非数组报 `BAD_JSON`，sid 均不属于该计划报 `DRAFT_NO_MATCH`）。
- 把最终标题对照给用户确认后执行（二选一）：
  - 本地直写：`... titles apply --plan-id <id> --via sqlite --confirmed`（客户端运行时界面不立即刷新；加 `--allow-while-client-running` 前必须告知用户需重开列表或自行重启客户端，**绝不擅自杀客户端进程**）。未先 `draft` 归纳的 `pending_ai` 项会被自动跳过（返回 `skipped_pending_ai`），不会把占位草稿或需求原文写进标题。
  - 官方工具（运行中立即刷新）：`... titles apply --plan-id <id> --via prepare` → 按返回参数逐条调用宿主官方会话改名工具 → 结果写**非空 JSON 数组**文件后 `... titles record --plan-id <id> --results-file <r.json>` 记账。`record` 只接受 `queued` 项并核对本地真实生效标题（用户在窗口内手改过的记 `post_hash=NULL` 不被回滚覆盖；未真实改成的记 `NOT_APPLIED`）。
  - **副本联动提示**：以上 `apply`（`applied+unchanged>0`）与 `record`（本次新记 `applied>0`）在总开关生效时会自动同步副本（内部 SQL 直写副本库，目标分组强制与总开关前置批准的共享圈 `group_id` 一致且要求该分组 `enabled=true`）；**自 v1.7.2 起隐式副本同步不再绕过客户端运行保护**——若 WorkBuddy 客户端正在运行或副本同步失败，本地结果仍 `ok:true`，但会返回 `replica_sync_ok:false` 与 `replica_sync_error` 并在 `report` 写明原因（且不置 `replica_sync_done=true`），请如实转告用户并稍后重试 `sync-replicas` 补齐，不要当作已完整同步。
- `... titles sync-replicas --plan-id <id>`（先 dry-run 给用户看）→ 确认且自动命名总开关生效后加 `--execute`【确认】（`--execute` 即确认，此命令没有 `--yes`）：同步其他账号已有副本标题（只按精确副本关系匹配，预演与实写候选口径一致）。
- `... titles status --plan-id <id>` / `... titles batches --limit 30`：进度与历史批次；回滚先 `... titles rollback --batch-id <id>`（默认 dry-run）→ 确认后加 `--execute`（`--via sqlite` 另加 `--confirmed`）【确认】（模块层所有非 dry-run 回滚均校验 `confirmed`）。
- `... titles auto status`：只读查「自动命名整理」总开关与前置；`... titles auto on|off --yes`【确认】：开关总开关（`on` 要求共享圈已开「全部账号共享全部对话」且分组规则启用有目标，不满足返回 `SHARE_ALL_REQUIRED` 不强开；开启后整理会同步副本，`off` 后只改当前登录账号）。
- **命名三红线**：绝不往 JSONL 追加 `custom-title` 或改写转录正文；绝不绕过工具箱内置副本同步机制手动 SQL 改其他账号会话（跨账号改副本只走总开关自动联动或 `titles sync-replicas` 通道）；绝不未 dry-run / 未向用户展示并确认最终标题就真写（除非用户在面板明确选择了文档已声明的「Web 后台直接跑/不预览直接改」模式）。

### 积分接力、设置、自启、诊断与更新
- `... relay plan [--threshold N]`（只读）/ `... relay now [--to <账号>] (--ids ... | --all | --session-id <sid>) [--mode move|copy] [--follow-groups] [--confirm-oauth-switch]`【确认，会预检目标令牌、交接对话并重启客户端】：`--ids`/`--all`/`--session-id` **三选一**（多传报 `BAD_REQUEST`，空选择报 `NO_SELECTION`）。目标是网页 OAuth 快照（`external_oauth`）须用户同意后加 `--confirm-oauth-switch`；若返回 `RELAY_PARTIAL`（`error.code` 同为 `RELAY_PARTIAL`）表示对话已处理但切号未排上，点「仅重试切换」或单独切号，不要重跑接力；`LANE_STAY` 是车道保护驻守当前号（保护机制，不要绕过车道强切）。
- `... relay auto status` / `... relay auto on [--threshold 30] [--every 5]` / `... relay auto off`【on/off 确认】：自动接力（守护进程热读生效，有 1 分钟宽限期，不重启守护进程）。
- `... settings` / `... settings set --json '<设置JSON>'`【set 确认】：查看/修改白名单设置（**改配置只用 `settings set` 或对应 CLI，不手改 `config.json`**）。
- `... autostart status|install|uninstall`【install/uninstall 确认】：开机自启双计划任务；`... doctor --online`：诊断；`... check-update`：只读检查 GitHub 新版本。
- 报错时先读返回的 `error.code` / `report` / `message` 如实转述，不要猜测原因或盲目重试写操作；完整错误码见 [references/errors.md](references/errors.md)。

## 打开 Web 面板

- 用户说「打开工具箱/面板/界面」：执行 `... ui start`，读返回的 `url`（默认 `http://127.0.0.1:8765/`），用 `present_files` 把该 URL 打开给用户（已在运行会直接复用，**不要另起游离 `serve` 进程**）。
- 常用直达链接（拼在面板根地址后）：命名与整理 `?view=insights&itab=titles`；会话检索与查看 `?view=insights&itab=sessions`（定位某条加 `&sid=<会话ID>`）；对话迁移 `?view=migration&mtab=workbench`；账号与接力页 `?view=accounts`（设置页「添加账号」在左下角「设置 → 账号与接力」弹窗里，没有独立路由 `view=settings`）。
- 不要主动重弹新手引导；若用户想自己点按钮，给对应直达链接并一句话说明入口位置即可。

## 离线 / WorkBuddy 未登录可用性速查

| 桌面状态 | 能正常用 | 受限与说明 |
|---|---|---|
| WorkBuddy 未运行（未登出） | 积分余额/批次/用量查询、每日签到（含自动签到）、国内版派猫、共享查看/补齐/调范围/策略同步到新号、网页 OAuth 添加与重登账号、本地检索/迁移/命名、全部设置保存与面板更新 | 国际版不支持成长中心；查询与签到链路**不主动轮换 refreshToken**（防止把桌面登录踢下线），不做保活刷新 |
| 已登出（有登出标记） | 面板照常打开，积分显示**「上次读到」**数据与上次成功时间；本地检索、共享配置查看、设置修改、网页 OAuth 添加/重登可用；若本地残留快照仍有效，切回该账号可恢复登录 | 依赖当前在线登录态的操作如实返回未登录原因，不伪造成功；需要轮换令牌的刷新只在用户发起切号预检时进行 |

## 按需查阅详细说明文档（渐进式披露：用到哪块才 Read 哪块，切勿一次全读）

平时按本文件速查与安全红线执行即可。只有遇到下列具体细节需求时，才去 `Read` 对应文件的相关小节（文件较大时先 Grep 关键词/标题再局部读）：

| 什么时候去读 | 文件 |
|---|---|
| OAuth 登录细节与风控、切号预检与返回码、签到/派猫字段、检索筛选、用量积分、离线/未登录完整契约 | [references/daily-account-usage.md](references/daily-account-usage.md) |
| 共享圈 `settings` 字段、共享补齐规则、新账号继承、临时车道、`share` 全参数、积分池与积分接力细则 | [references/share-and-relay.md](references/share-and-relay.md) |
| 命名完整 SOP 与返回、`titles` 参数、策略/模板/`custom_blocks`/风格/长度/分隔符字段、需求模式 `requirement`、面板手动弹窗契约 | [references/titles.md](references/titles.md) |
| `move`/`copy` 复制细节、空间/记忆/连接器/自动化携带、血缘指纹五态与快进、回滚规则、`groups` 规则 JSON 字段 | [references/migration-groups.md](references/migration-groups.md) |
| 开机自启计划任务、`doctor` 诊断、`install.ps1` 安装/卸载参数、本地 Web 服务安全重启与白名单自更新规则 | [references/system-ops.md](references/system-ops.md) |
| **仅在修改工具箱界面或排查 DOM 时**：真实 `view`/`itab`/设置弹窗键名、深链参数、总览滚动条 DOM/CSS、v1.6.x 历史 UI 契约归档 | [references/ui-and-internals.md](references/ui-and-internals.md) |
| 非 `ok` 返回按错误码查处理方式（不猜原因、不重试写） | [references/errors.md](references/errors.md) |
