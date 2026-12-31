# 对话迁移、真复制、血缘回滚与分组随迁详细契约（按需查阅）

> 用户要迁移对话、复制副本保留源、查会话从哪复制来、按批次回滚迁移、配分组跟随规则时读本文件。执行前务必阅读 `SKILL.md` 的写确认与预检红线。

## 现行补充（共享圈与分组跟随的关系）

- 面板「对话迁移 → 分组跟随」里保存的规则在工具箱内部存于独立 `lineage.db` 的 `tool_group` 表，与客户端原生侧边栏 `spaces` 完全不是一回事（详见下方 4.1 原文的重要区分）。
- 「全账号共享圈」就是 `share_circle_config.group_id`（默认 `grp-57b81d65c5e2`）指向的那条共享圈分组规则：共享补齐、切号/接力跟随与「自动命名整理」前置共用同一条规则状态。调整 `allowed_target_uids`（目标账号）、`enabled` 或共享范围会同时影响共享补齐与自动命名开关可用性；优先通过 `share` CLI / 共享向导修改，不要手改 `config.json`。

---

## 以下为迁移、血缘与分组完整契约原文

## 4. 对话迁移、真复制与血缘（v1.4.0）

目标账号必须是已绑定账号（先 `accounts list` 确认；没有就引导用户登录目标账号后 `accounts bind <名字>`，或用 OAuth 登录绑定）。

**先分清两种模式（务必在执行前向用户说清楚）**：
- **移动归属（`--mode move`，CLI 默认）**：只改 `sessions.user_id`，会话 ID 不变，执行后**原账号不再显示**这些对话；同 ID 不新增副本。当不开 `--with-spaces` 时，工具会把残留 `space_id` 映射到目标自有同名空间或置 NULL（不再指向源空间）。
- **复制副本（`--mode copy`，Web 工作台默认）**：源账号完整保留，为目标生成**新的会话 ID** 并克隆转录文件：
  - 流式精确替换正文里的源会话 ID（含 `sessionId`、`_meta.baggage` 里的 `codebuddy.session_id=` 与工具结果路径），在继承历史末尾追加 `toolbox-origin` 标记（标记之前=继承历史，标记之后追加的新对话=新增用量）；
  - 复制同名目录下的附属文件（`tool-results/` 等；`subagents/*.jsonl` 原样复制、不改子代理自身 sessionId），改写 `.acp-session.json` 的 `acpSessionId=new_sid`；
  - **不复制** `.file-rollback.ndjson`、`session_usage`、`session_turn_interruptions` 与 `edge_sync_mapping`（新会话的云端映射由客户端自建）；
  - **用量隔离（E4）**：`toolbox-origin` 之前的继承历史默认不计入 Token/积分/工具调用统计（`usage` 与「上下文洞察」只统计克隆后的新增消耗），消息正文仍可全文检索。

常用命令：

1. 列表：`... sessions list [--account <名字>]`（只列 local 未删除会话；Web 工作台会额外只读展示 cloud 会话并禁止直接改归属）。
2. 执行迁移/复制（写操作，先确认）：
   - 移动：`... sessions migrate --to <目标账号> --ids <id,...> --mode move`（或 `--all` 显式全量）
   - 复制：`... sessions migrate --to <目标账号> --ids <id,...> --mode copy`
   - 携带项：`--with-spaces`（移动时独占空间转归属/同名合并；复制时只复用或新建目标自有空间，绝不动源空间）、`--with-memory`、`--with-connectors`、`--with-automations`（移交源全部自动化归属，默认关闭）、`--reset-cloud-mapping`（移动专用，确认清理 `edge_sync_mapping` 云端映射）、`--full`（全部开启含 `--reset-cloud-mapping`，仍受 `--mode` 控制复制还是移动）。**互斥与 E3 守卫**：`--ids` 与 `--all` 互斥（同传报 `BAD_REQUEST`，不再静默全量覆盖）；`--ids` 解析为空或空选择报 `NO_SELECTION`（绝不报成引导重新登录的 `NO_SESSION`）。`move` 模式遇到源会话有 `edge_sync_mapping` 云端映射时 **E3 守卫默认拦截**（`confirm_mapping_move` 默认 False），须改用 `copy` 或在用户明确同意清理映射后加 `--reset-cloud-mapping`（`--full` 已含）再执行；实际删除映射严格按每条目 `extras.cloud_mapping` 判断，且**先对源 `edge-sync-mapping*.db` 做删前整库 `.db` 备份再删行**（备份失败则不删，fail-closed），删前行数据同时记录在清单 JSON 供回滚恢复。`--dry-run` 预览不写入（也不向 `lineage.db` 写新家族/别名，不抢 `workbuddy.db` 写锁测试），并附带 `precheck` 逐条计划。注意 `--all` 按未软删（`LIVE_SQL`）口径选取本地会话（含 `status='archived'` 归档会话）；只想迁活跃会话时请用 `--ids` 显式指定。
   - 执行前 CLI 会先做跨进程互斥（`Local\WorkBuddyToolboxMigration`）、SQLite 在线备份、`BEGIN IMMEDIATE` 与行数核对；结果写 `lineage.db` 与 v3 `backups/migrate-*.json`（含 `pre_row_json`/`post_row_json`/`pre_hash`/`post_hash` 与幂等键）。传了 `--ids` 就必须非空，空选择返回 `NO_SELECTION`（绝不当作全部）。
3. 血缘账本、护照与指纹（只读）：
   - `... lineage overview`：全库三口径统计与家族列表（`logical_count`、`replica_count`、`version_sum`、`max_identical` 等）。
   - `... lineage passport <会话ID 或 L-编号>`：根来源、当前各账号副本分组、五态 `pair_states`、按时间排序的 `events`（含 `confidence`：`observed` 实时观测 / `manifest` 历史清单回填 / `inferred` 指纹推测 / `unknown` 来源未知）与关联批次。
   - `... lineage scan`：同步计算/刷新本地会话规范化内容指纹（计算时遮蔽该家族全部已知与历史成员 sid 并归一 baggage，跳过 `toolbox-origin` 行；不是按标题判同源）。
   - `... lineage diff --a <sidA> --b <sidB>`：真实五态对比（共同前缀、各自独有消息摘要、`can_fast_forward`）。
   - 历史 `backups/migrate-*.json` 会自动回填为 `manifest` 可信度的只读历史事件（含已回滚记录，幂等不重复），因此升级后即可追溯过去的移动链。工具之外发生的复制只能标「推测/未知」，不冒充事实。
   - 线性领先无损快进：`... lineage fast-forward --from-sid <领先sid> --to-sid <落后sid>`（写操作，需确认；仅当一方消息序列是另一方严格前缀时执行，先备份再追加缺失尾部，`Diverge`/`Unknown` 一律拒绝）。
4. 回滚（写操作，需确认）：
   - 回滚指定批次：`... sessions rollback --op-id <批次op_id>` 或 `--manifest <路径>`（`--manifest` 统一限制为 `~/.workbuddy/toolbox/backups/` 根目录下的 `migrate-*.json`：同时支持在 `op_batch` 登记的 v3 清单与能通过 `lineage_event` 核验的历史 v2 移动清单；所有版本统一走 `wb_lineage` 的安全回滚通道做路径白名单、`lineage_event` 与哈希守卫校验。**`backups/` 根目录外的任意路径**（如桌面拷贝、`D:\` 导出件）一律拒绝，请把清单放回 `backups/` 或直接按 `--op-id` 回滚）；加 `--dry-run` 先看逐条回滚计划再执行。`... lineage batches` 列出全部批次与可回滚状态。
   - **回滚数据保护（哈希 fail-closed + 文件快照比对 + 覆盖前备份）**：`recycle_clone`/`revert_move` 要求存在非空 `post_hash` 且当前内容哈希相等，缺失 `post_hash` 时安全降级保留（copy 不动、move 复制回原账号，绝不强撤）；规划后若目标 JSONL 的 `(size, mtime_ns)` 发生变化（用户在规划与回滚之间又聊了消息），写事务内复核会降级跳过文件覆盖/回收并记 `warnings`；覆盖目标 JSONL 前自动把当前文件另存为同目录 `.pre-restore-*` 备份；`revert_move` 只回退归属与经归属校验的空间，用户迁移后改过的新标题默认保留；空间/自动化回滚明细同时持久化在 `op_batch.summary_json`（清单 JSON 丢失也不漏回滚空间），回滚不完整时如实报 `partial` 与失败明细不谎称完全恢复。只读接口（`diff`/`passport`/`overview`/`precheck`）不写 `family_alias` 等账本行。
   - 安全规则（D4）：不再只回滚「最新一份」。移动项若已被再次迁走（如 A→B→C）不强拽、只跳过并如实报告；移动后在目标里又聊过新内容的，不强拽归属，而是把目标最新版**另存一份恢复副本**到原账号；复制新建的副本若内容未变则软删 DB 行并把 JSONL/目录/acp **移入 `~/.workbuddy/toolbox/recycle/`（可恢复，绝不物理删除）**，若复制后已有新对话则保留不动。绝不整库覆盖备份（避免丢无关新数据）。

### 4.1 会话分组与随切随迁（`groups`）

分组保存在独立 `lineage.db`（`tool_group` 等表），**绝不占用原生 `group_id`**（原生 `group_id` 已被云端定时任务占用）。

> **重要区分（用户反馈「分组没带工作区」时先查这里）**：WorkBuddy 客户端侧边栏的「分组」= `workbuddy.db` 的 `spaces` 表 + `sessions.space_id`（按 `user_id` 隔离的空间，客户端还有内存缓存，只在收到 `spacesChanged` IPC 事件时刷新），与本节工具箱内部的「分组跟随 `tool_group`」**完全不是一回事**。
> - 复制副本（`execute_transfer` mode=copy）自 v1.6.1 起**保留源会话 `created_at` 与 `last_activity_at`**（不再刷成当前时间导致旧副本以「xx分钟前」霸占「最近」），`cwd` 保留不变；副本 `space_id` 经路径优先匹配（`_norm_space_path` 规范化比较 `primary_folder_path` / `create_folder_path` / `space_folders.path`）与 `_ensure_valid_space_for_target` 兜底，确保属于目标 `user_id` 且未删，否则置 `NULL`；新建副本空间时 `source_kind='seed'` 改写为 `'user'` 并在 `space_folders` 缺失时自动补写。返回 JSON 含 `spaces_changed` 与 `client_restart_hint`（共享补齐和迁移完成弹窗已透传提示）。
> - 若用户反馈侧边栏只显示部分分组：先用只读方式（`mode=ro`）查 `spaces` 与 `sessions.space_id` 归属，解释客户端缓存机制，建议用户**自己手动完全退出并重开 WorkBuddy 客户端**（AI 绝不擅自杀客户端进程打断当前对话）；涉及整理真实 `spaces`/`space_id` 归属的写库操作必须先向用户说明并备份、取得明确同意。

- 列表：`... groups list`（含每个分组解析出的成员数与明细）。
- 新建/更新：`... groups save --json '<JSON对象>'`。字段：
  - `name`（必填 1–40 字）、`group_id`（不传为新建，传了为更新并 `rule_rev+1`）
  - `mode`：`copy`（默认，源保留）或 `move`
  - `target_policy`：`to_target`（跟随本次切换/接力目标）/ `fixed`（配 `fixed_target_uid`，必须是已绑定账号 uid）/ `next_pool`（积分池下一站）
  - 触发器独立开关：`trigger_manual`（默认 `true`）与 `trigger_relay`（默认 `false`）
  - 冲突策略 `conflict_policy`：`pause`（默认，分叉暂停询问）、`skip_identical`（相同跳过、分叉仍问）、`keep_both`（分叉并存不覆盖）、`overwrite_clone`（只覆盖带工具克隆标记的副本，非克隆副本自动降级为并存保护）
  - 成员：`member_sids`（钉选会话 sid，按逻辑会话家族归并）、`excluded_sids`（手动排除优先于动态规则）、`filter`（`{"space":"空间名包含","keyword":"标题关键词"}`）
  - 随附包 `extras`：`{"spaces":true,"memory":false,"connectors":true,"automations":false}`（`automations` 默认 false；云端会话 `cloud_policy` 默认跳过）
  - `enabled`（默认 true）。删除规则用 `... groups delete <group_id>`（只删规则不动会话）。
- 预演与立即同步：`... groups preview --trigger manual|relay --target <绑定账号名>`（0 写入，列出跨源归并与冲突决策）；确认后 `... groups run --trigger manual --target <名>`（立即把分组同步到目标，**不切换登录态**；写操作需确认）。
- 跟随逻辑要点：成员可能分属不同源账号，引擎按每个成员当前真实 `user_id` 归集并在同一事务提交；目标已有相同指纹副本幂等跳过，重试由幂等键去重不产重复副本。
