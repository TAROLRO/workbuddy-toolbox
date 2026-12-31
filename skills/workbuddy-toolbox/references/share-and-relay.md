# 共享圈、共享同步与积分池/接力详细契约（按需查阅）

> 日常先用 `SKILL.md` 速查与新 `share` CLI。需要调共享范围、新账号继承、临时车道保护或积分接力边界规则时读本文件。

## 现行权威契约（先读这里）

### 概念与命名关系（用户拍板口径）

- 「全账号共享圈」只是共享圈名字/「全部账号共享全部对话」这一范围的称呼，**不是特殊策略类型**，界面与文档里都不要写「当前为全账号共享特殊策略，只整理共享圈……」这类额外解释文案。
- 预置共享策略 `pol-sync-demo` 本质是「当前账号所有对话（`scope=all`）+ 开启 `sync_all_accounts` 勾选」的普通配置组合；不要给它额外加【】特殊类型说明。命名页的「命名多账号同步」也不做独立并列开关，统一由「自动命名整理」总开关接管（总开关关闭 = 只改当前登录账号、不同步副本，所以那个独立开关是多余选项）。
- 「全状态共享圈 / 全账号共享全部对话」与「自动命名整理」的依赖关系：自动命名总开关开启的前置是——共享圈范围 `scope_mode="all"` 且内容范围 `content_mode="all"`（即「全部账号共享全部对话」），且对应共享圈分组跟随规则存在、`enabled=true`、且有非空 `allowed_target_uids`。前置不满足时开总开关返回 `SHARE_ALL_REQUIRED`（`need_share_all:true`），0 写入，不擅自强开。

### `share` CLI 子命令（v1.7.0 新增，与 Web 面板共用同一 `ui_action` 处理函数，离线进程内直调、不要求 8765 端口在线）

统一前缀 `python "<技能目录>/scripts/wb_toolbox.py" share <子命令>`；除 `status`/`preview` 外**均为写操作，必须取得用户明确确认后加 `--yes`**（不加返回 `CONFIRM_REQUIRED`，0 写入，退出码 1）。

| 命令 | 说明 | 参数 |
|---|---|---|
| `share` 或 `share status` | 只读：共享圈状态、各账号缺口、新账号提示与临时车道信息（返回 `{ok, status, lane}`） | 无 |
| `share preview` | 只读预演共享配置（不保存、不复制、0 写入），返回预计池规模与各账号预计补齐数 | `--settings-json '<JSON>'` 或 `--settings-file <路径>` |
| `share apply` | 应用共享圈配置（写） | `--settings-json` / `--settings-file` **二选一必填**（非空 JSON 对象，且**必须显式包含 `scope_mode`**：`all`/`custom`/`none`；缺省或空 `{}` 报 `BAD_REQUEST` 0 写入，绝不默认按「全部账号全量共享」处理），可选 `--habits-json` / `--habits-file`、`--mark-guide-done`、`--snooze-guide`、`--yes` |
| `share fill-now` | 立即补齐共享圈差异副本（写，默认复制副本保留源会话） | 可选 `--to-uids uid1 uid2`（或逗号分隔；**省略/None 表示补齐全部圈成员**；若显式传入则必须非空且全部是圈内 `account_uids` 成员，越界或空列表报 `BAD_REQUEST`），`--yes` |
| `share inherit-apply` | 把现有共享策略同步给指定（如新绑定）账号（写） | `--target-uids uid1,uid2`（必填），可选 `--contribute-own`（目标自己的会话也贡献进共享池）、`--no-fill`（只写规则本次不立即补齐），`--yes` |
| `share lane-return` | 结束临时车道保护，回到全局积分池顺位（写） | `--yes` |
| `share lane-protect` | 设置临时车道保护分钟数（写） | `--minutes N`（默认 60），`--yes` |

`settings` JSON 字段（由 `wb_share.py` 白名单校验）：

- `scope_mode`：`"all"`（全部账号共享全部对话）/ `"custom"`（部分账号/部分内容）/ `"none"`（暂不自动共享，各号独立）。开启「全部账号共享全部对话」时传 `{"scope_mode":"all","content_mode":"all"}`（至少需 2 个已绑定账号，`account_uids` 为空且 `scope_mode="all"` 时自动取全部已绑定账号）。
- `content_mode`：`"all"`（全部对话）/ `"spaces"`（指定空间，配 `spaces` 名称数组）/ `"manual"`（指定会话，配 `session_ids` 数组）。
- `account_uids`：参与共享圈的账号 uid 数组（`scope_mode="custom"` 或指定子集时用）。
- 布尔开关（均有默认值，传了就必须是布尔，否则报 `BAD_REQUEST`）：`follow_switch`（手动切号跟随，默认 true）、`follow_relay`（积分接力跟随，默认 true）、`keep_both`（冲突并存保留，默认 true）、`initial_fill`（保存后立即做首次补齐，默认 true）。
- `new_account_policy`：以后新绑定账号如何处理，`"ask"`（询问，默认）/ `"auto"`（自动套用）/ `"none"`（不处理）。
- `habits` 可顺带修改的设置白名单：`auto_checkin`、`travel_auto_enabled`、`mg_show_tech`（布尔）、`travel_time`（`HH:MM` 字符串）、`lane_protect_minutes`（数值）。

> 说明：以下为历次版本契约原文完整归档（为保证零丢失未删原文，含版本演进过程描述）。若下文历史段落与本文件顶部「现行权威契约」或 `SKILL.md` 当前红线不一致（例如早期把已移除的 UI 开关当作存在、或已废弃的纯 CLI 回退说明），**一律以本文件顶部现行权威契约与 `SKILL.md` 为准**。

---

## 0.1 省心共享、状态面板与临时车道（v1.6.0）

- 新增独立引擎 `scripts/wb_share.py`（只读写 `~/.workbuddy/toolbox/share-state.json` 与 `session-lane.json` 两个附属文件；`config.json` 只通过 `wb_toolbox` 合并 `config_patch` 后写入，绝不产生双写冲突）。
- 顶栏常驻「同步状态胶囊」`#wbSyncPill`（在 `index.html` `#wbSyncPillMount` 中，任何页面可见）：绿「同步正常」/ 琥珀「差 N 篇」/ 蓝紫「临时保护中」/ 灰「未开共享」。点击滑出右侧「同步与接力中心」抽屉（`window.WBTSharePanel.openDrawer('sync'|'relay'|'rules')`）：会话同步（各成员进度、缺失标题、一键补齐、同步策略到新增账号、临时车道卡）、积分接力（只读状态与池顺序，设置跳「账号与接力」`#relayCard`）、自动生成的规则（摘要 + 跳「分组跟随」编辑）。
- 【对话迁移】顶部「共享与同步总览」横幅（`window.WBTSharePanel` 渲染）：已配置共享圈时显示各成员覆盖进度条、一键补齐差异、「同步策略到新增账号」与「调整共享范围」；未配置时只显示一条可关闭的纤细提示条（localStorage `wbt-share-banner-closed` 记忆），不挤压工作台。
- 同步策略到新增账号（三入口：横幅按钮、新账号提示条「同步给它/暂不处理」、账号与接力页未入圈账号卡「同步策略到它」）：
  - 圈成员 `account_uids` 与池来源 `pool_owner_uids` 分离：`contribute_own=False`（默认）只让新号接收圈内对话，**不**把它自己的本地私有对话外传给圈；`contribute_own=True` 才把它的对话也纳入共享池。
  - 新号默认策略 `share_new_account_policy`：`ask`（默认，面板提示条提醒，确认后一键继承）、`auto`（`accounts bind` 成功后自动把新号加入当前共享圈并按 `contribute_own=False` 补齐，绑定本身永不因继承失败而失败）、`none`（保持独立：不自动加入也不弹新号提示条，仍可随时手动「同步策略到它」）。
- 覆盖口径按**逻辑家族（`lid_by_sid`）**而非裸会话 sid 判定：复制副本生成新会话 ID 也视为同一家族已拥有，首次补齐后 `share_status.missing_total` 真实归零；补齐用 `execute_transfer` `mode="copy"` 生成普通批次，可在「历史与恢复」里撤销，只搬数据不切登录不重启客户端。圈外（非 `pool_owner_uids`）账号的私有对话不会被抓进共享范围。
- **临时车道（手动跳顺位保护）**：存储于 `session-lane.json`（独立于 `config.json`）。
  - 触发：`accounts switch <非全局默认下一站账号>`（含 Web 切号弹窗勾选「开启临时接管保护」）在**切号写登录态成功后**自动激活；CLI 加 `--no-lane` 关闭本次保护、`--lane-minutes N` 指定分钟（5–240）。切到全局默认下一站或点「回到全局顺位」（`lane_return_global`）立即归位清空；到达 `protect_until`（默认 `lane_protect_minutes=30` 分钟）读取时自动过期归位。
  - 效果（只作用于临时层，长期配置与池排序 0 改动）：
    1. 保护期内 `_auto_relay_step` 低余额自动值守让位，只更新 `relay_auto_state` 为 `paused_by_lane` 提醒、绝不关客户端（每 60 秒节流写一次状态）。
    2. 手动 `relay now` / `_relay_handoff_core` 未显式指定 `--to` 时下一跳以当前 `anchor_uid` 向后顺延并跳过 `skipped_uids`（剩余候选均已跳过则返回 `LANE_STAY` 驻守当前号，绝不回弹到 #1）；接力切号**在 worker 确认客户端登录成功后**才把 `anchor_uid` 更新为新目标、截止时间不变（切号失败不提前推进锚点）。显式指定 `--to` 时完全尊重用户指定。注意 `LANE_STAY` 返回 `ok:false, error.code="LANE_STAY"`（退出码 1）属于**保护性驻守而非故障**，不要绕过车道盲目重试或强切。

### 共享预览/关闭与补齐结果的返回口径
- **关闭共享 `scope_mode:"none"`**：`apply` 会同时把原共享圈对应的工具分组停用（`enabled=false`、`trigger_manual=false`、`trigger_relay=false`，保留成员列表以便回溯，不动全局 `mg_follow_switch`），确保之后切号/接力不会再自动复制旧圈对话。若停用旧分组失败，整个 `apply` 报 `SHARE_DISABLE_FAILED` 失败且**不写 `config.json`**（保持原配置不动，绝不出现「界面显示已独立、后台仍复制」）。
- **`share preview` 缺口字段口径**：`missing_total` 与新增的 `missing_copies_total` 都是「各成员缺口副本份数之和」（前端「还缺 N 篇」口径，保持不变）；新增的 `pending_count` 是「至少被一个圈内成员缺失的逻辑家族数」（与 `share status` 的 `pending_count` 口径一致）。`preview` 与 `apply` 共用同一套参数校验（非布尔开关、`custom` 人数 <2 均报 `BAD_REQUEST`），不会出现预演通过、保存被拒。
- **配置归一化 fail-closed**：`config.json` 中 `share_circle_config` 若显式写了非法 `scope_mode`/`content_mode` 枚举值或非布尔开关（如字符串 `"false"`），非严格加载视为未配置共享（0 共享），**不会**回退成 `"all"` 把池主全部对话共享出去；`manual` 空 `session_ids` 同样为 0 共享。
- **`share inherit-apply` 结果三态（`ok`、`errors`、`incomplete_count` 必须一起看）**：
  - 完全成功：`ok:true`、`errors:[]`、`incomplete_count:0`，`report` 写明实际新复制份数；
  - 部分成功（有复制成功但有失败项）：按契约 `ok:true`，**但 `errors` 非空、`incomplete_count > 0`**，`report` 写「本次已复制 C 份，仍有 Y 项未完成：…」。**调用方与前端不能只看 `ok` 就当全成**，须同时检查 `errors`/`incomplete_count`；
  - 全部失败（`copied=0` 且存在未完成项，或补齐调用异常）：`ok:false`、`error.code="SHARE_FILL_FAILED"`，`report` 写「共享策略已保存给…，但对话补齐未完成（复制 0 份…）」，并带 `errors` 明细。注意即使补齐失败，共享策略本身已保存（`config_patch` 仍会写入），报告已如实区分「策略已保存」与「对话未补齐」，可稍后重试补齐。
  - 继承操作保留原分组的手动暂停状态（原来 `enabled=false` 的组不会被继承强行重新启用）；补齐源严格只从 `pool_owner_uids` 池主账号选，不会抓圈外账号版本；`manual` 模式的 `member_sids` 与建圈口径一致（经过 `_build_pool` 过滤，不混入未过滤的原始 `session_ids`）。
- **`share fill-now` 源与目标约束**：目标只能来自 `account_uids`，来源严格来自池主 `pool_owner_uids`；指定 `pair_from_uid`/`pair_to_uid` 时校验二者均在对应集合内，否则报 `BAD_REQUEST`。
    3. `lane_return_global` 一键回到全局顺位；已复制的对话副本保留不撤回。若用户希望长期改变接力习惯，引导其在「设置」里显式修改，不自动把临时跳过写进全局配置。
- 程序化操作走 `ui_action`（需用户明确确认后执行写操作）：`share_setup_apply`（`settings:{scope_mode,account_uids,content_mode,spaces,session_ids,follow_switch,follow_relay,keep_both,initial_fill,new_account_policy}`、`habits:{auto_checkin,travel_auto_enabled,travel_time,mg_show_tech,lane_protect_minutes}`、`mark_guide_done`）、`share_fill_now`（可选 `to_uids` 或 `pair_from_uid`+`pair_to_uid`）、`share_inherit_apply`（`target_uids`、`contribute_own`、`fill_now`）、`share_dismiss_hint`（`uids`）、`lane_return_global`、`lane_set_protect`（`minutes`）、只读 `share_status`、`share_setup_preview`（传 `settings` 同 `share_setup_apply`，返回后端同源 `_build_pool` 去重池 `pool_total` 与各号 `have`/`missing`/`planned`、`initial_fill` 联动后的 `planned_copies_total`，零写副作用，供向导第 2 步预览使用）。`ui_state` 在 `data.share_status` 与 `data.share_lane` 下发最新快照。设置项 `share_new_account_policy` 与 `lane_protect_minutes` 也可通过 `settings set --json` 修改。

---

## 5. 积分池与积分接力

场景：多个账号各有独立积分与到期时间（积分不融合），需要“先用快到期的那份、余额不足时换号继续干，任务不断档”。

- 查看积分池与排序：`... pool`（`--threshold N` 可覆盖阈值）；排序按**临期优先**（最早到期时间升序、其次余额降序），当前账号之外余额 > 阈值的绑定账号才能当目标。
- 接力计划：`... relay plan [--threshold N]`。
- 立即接力：`... relay now [--to <账号>] [--ids <id1,id2> | --all | --session-id <sid>] [--mode move|copy] [--follow-groups|--no-follow-groups]`
  - **v1.4.0 安全顺序变化（重要）**：先对目标快照做**在线 refreshToken 预检**——若目标令牌 401/已撤销（`SNAPSHOT_EXPIRED`）或网络不明（`PRECHECK_UNVERIFIED`），在**迁移任何对话与关闭客户端之前**直接中止，不会再出现「对话搬过去但号切不过去」。如浏览器授权已过期，引导 `accounts login start --account <账号名>` 重新登录后再接力。
  - 范围：默认取当前对话 `CODEBUDDY_SESSION_ID`（或 `--session-id`），`--ids` 指定多条，`--all` 显式全量；`--mode` 默认 `move`（交接当前进度，源不再显示），可选 `copy`（源保留副本，copy 模式下 `--all` 也不移交自动化归属）。
  - 分组跟随：默认读设置 `mg_follow_relay`（默认开，开启后把 `trigger_relay` 分组并入交接清单，跨组按家族去重），CLI `--follow-groups` / `--no-follow-groups` 显式指定时优先于设置。若分组有 `pause`（界面「先暂停问我」）未决冲突，会在迁移前报 `GROUP_CONFLICT_PAUSE`（数据未动）。Web 控制台「积分接力」卡的手动交接使用独立勾选框，未勾选且未选全量时绝不搬全部。
  - **手动目标阈值规则（v1.5.2）**：显式指定 `--to` / 页面选定目标账号时不再拿自动阈值卡目标余额（余额偏低只在报告里温馨提示，尊重用户选择）；未指定目标时按 `--threshold`（缺省读 `relay_threshold`）从积分池临期优先里挑余额高于阈值的下一站。自动接力仍严格要求目标余额 > 阈值。
  - 迁移完成后写 `group_transfer_done=True` 并以 `follow_groups=False` 启动切换 worker，避免接力已迁移后又触发一次分组随迁。目标令牌刷新在 `_apply_switch` 内会再次串行复核。
  - **必须先向用户确认**：会处理对话并重启客户端（当前回应中断）；返回 `RELAY_SCHEDULED` 时分开说明「会话处理结果」与「稍后自动切号」，若返回 `RELAY_PARTIAL`（`result` 为 `"RELAY_PARTIAL"`，**`error.code` 也为 `"RELAY_PARTIAL"`**，具体切号原因见 `switch_code` 如 `SWITCH_SPAWN_FAILED`）表示会话已处理但切号未排上（可在 Web「历史与恢复」点「仅重试切换」，不会重复迁移会话）。
  - **参数与 OAuth 门禁**：`--ids`、`--all`、`--session-id` **三选一**（同时传多个报 `BAD_REQUEST`，空选择报 `NO_SELECTION` 而非 `NO_SESSION`）。若目标账号是网页 OAuth 快照（`auth_source="external_oauth"`），手动 `relay now` 必须显式加 `--confirm-oauth-switch`（与 `accounts switch` 同一风险门禁，否则报 `OAUTH_SWITCH_CONFIRM_REQUIRED` 0 迁移）；**自动接力不会自动切入 `external_oauth` 快照**（自动跳过该类候选，无可切安全目标则安全跳过本轮并记状态）。切号已有在途任务时返回 `SWITCH_BUSY` 安全跳过，不会并发迁移到 A 却切登录到 B。
- 自动接力（v1.5.2 起与手动接力共用 `_relay_handoff_core` 规则）：`... relay auto on [--threshold 30] [--every 5]` / `off` / `status`
  - **生效方式**：`config.json` 保存 `relay_auto` / `relay_threshold` / `relay_every_min` 后由守护进程每 20 秒热读生效；守护进程在运行时**绝不重启它**（避免脱离计划任务 `svchost.exe` 托管），也不调用 `schtasks`；仅当守护进程完全未运行时才兜底拉起并在 report 如实说明。
  - **1 分钟宽限期**：刚开启（False→True）或守护进程刚启动时，首次检查安排在约 **60 秒后**（`_relay_auto_tick_decision`），不会一打开开关就立即关客户端重启。
  - **交接与保护规则**：余额 ≤ 阈值时先在线预检目标令牌（未通过则跳过本次，0 写入 0 切号）；交接当前号全部本地对话（move）+ `trigger_relay` 分组（尊重 `mg_follow_relay`），**遇到分组 `pause`「先暂停问我」冲突会安全跳过本次**并记录状态，绝不硬搬硬盖；非分组对话的定时自动化默认不移交（组内单独显式开启的按组规则）。每次触发/跳过结果写入 `~/.workbuddy/toolbox/relay-auto.json`，面板「积分接力」卡实时展示最近记录。
  - 日志：`~/.workbuddy/toolbox/logs/daemon.log`。默认关闭；开启/关闭前必须向用户确认。
- 数据文件：`~/.workbuddy/toolbox/lineage.db`（sidecar 血缘/分组/批次账本，WAL 模式）、`recycle/`（回滚或补偿移入的克隆文件，可手动恢复）、`relay-last.json`、`backups/`。
