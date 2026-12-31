# AI 会话批量命名详细契约（按需查阅）

> 用户让 Agent「帮我把全部/某些会话改名、整理分叉标题、换命名风格」时读本文件。先按下面现行契约执行，不要一次通读底部历史演进存档。

## 现行权威契约（执行命名必读）

### 1. 面板入口与界面现状（第三轮 v3 现行版）

- 入口：Web 面板「上下文洞察」→「命名与整理」页签，直达链接 `http://127.0.0.1:8765/?view=insights&itab=titles`。
- 主页只有**两张彼此分开的卡片**（不要合并成一张卡）：
  1. **放大的「自动命名整理」总开关卡**：右上角大开关；卡上写「当前策略：<策略名>」；底部只有「切换策略」「手动修改」两个按钮。**前置条件已满足时不显示任何前置提示框/横幅**；只有前置未满足时才显示提示与「去开启」按钮（点了打开共享配置向导并预选「全部账号共享全部对话」，向导完成后回到命名页）。
  2. **独立的「历史记录」卡**（与上一卡有清晰间距）：居中对齐、紧凑排版，只展示最多 **3 条**子记录小卡（显示时间段、修改条数、示例原标题→新标题）；右上「查看更多」打开全量历史弹窗；若点主页第 N 条子记录，打开全量弹窗并**定位滚动到该条且高亮选中它**。回滚只在全量历史弹窗里操作，主页不做内联回滚。已删除旧「准备改成这些名字」预览卡和「专业模式」入口。
- 「切换策略」→「+ 新建策略」或策略 `⋯ → 编辑`：**直接进「标题样式」单页**（不要先落到挑选现成策略列表页）。页面只有：模板选择列表、实时预览框（`#wbtStep2PreviewBox`）、排布 chips、**6 种命名风格**卡、标题长度与分隔符下拉。已移除「模型与账号」分页、「选对话范围」分页与「专业模式」。新建「保存并使用」直接保存为新策略（`as_new=true`）并设为当前策略；编辑保存保留原 `scope`/`model_ids`/`cost_cap`/`rule_only` 等字段。

### 2. 「自动命名整理」总开关与前置（与共享圈关系）

- 存储：`config.json` 的 `title_auto_tidy_enabled`（布尔）；修改一律走 `titles auto on|off`（CLI）或 Web action `titles_auto_set`，不要手改配置文件。
- 前置：共享圈为「全部账号共享全部对话」（`share_circle_config.scope_mode=="all"` 且 `content_mode=="all"`），且共享圈分组跟随规则存在、启用、有目标 `allowed_target_uids`（校验函数 `_title_auto_prereq`）。
- 开总开关（`titles auto on --yes`）：前置不满足返回 `{ok:false, need_share_all:true, prereq, error:{code:"SHARE_ALL_REQUIRED"}}`，**不写配置、开关保持关闭**；满足则写入 `title_auto_tidy_enabled=true`。
- 开关与副本同步的关系：`wb_titles._policy_sync_enabled` 统一读取 `_titles()` 注入的 `title_auto_enabled` hook（= `title_auto_tidy_enabled` 为 true **且** 当前共享圈前置实时满足）。凡经 `wb_toolbox.py` 发起的 CLI 与 Web 一样都会注入该 hook（`wb_toolbox.py` 的 `_titles()` 第 810 行），因此 **CLI 和面板开关语义完全一致**；关掉总开关后只改当前登录账号，不同步其他账号副本。
- 纯 CLI `sync-replicas`：默认 dry-run；只有总开关生效（或用户明确在共享圈前置满足下开启）后才允许 `--execute` 真写，否则报 `SYNC_POLICY_FORBIDDEN`（0 写入）。预览用 `titles sync-replicas --plan-id <id>`（不带 `--execute`）先看将同步哪些账号副本。

### 3. 手动修改弹窗与会话卡渐进式披露（现行契约）

- 打开方式：主页「手动修改」按钮，或会话卡左下角 `⋯` →「重命名」（跳命名页并直接打开手动修改弹窗，定位选中该会话）。
- 弹窗内容与布局（只保留这些）：
  - 右上角：`×` 左边是「当前账号：<账号名>」胶囊（`WBTBridge.ensureCurrentAccount()` 确保拿到非空 `curUid`；只列当前登录账号会话，必须 `c.uid===curUid` 过滤，拿不到当前账号时宁可报错也不退回全账号列表）。
  - 同一工具栏行：搜索标题、日期筛选、排序、隐藏归档开关、`#wbtMpStatText` 统计文字、当前页显示条数选择。弹窗内**没有「对话检索」**（洞察主页面的全文检索保留，此处说的是手动修改弹窗内没有），**也不展示「合并相同对话」**（只针对本机当前账号会话）。
  - 列表：复用会话卡组件，**左下角原 `⋯` 位置改为打勾勾选按钮**（点一下勾上、再点一下取消，选中态清晰）；右下角固定「查看会话」按钮（有副本的会话额外显示「展开副本」）。点「查看会话」由 `titles.js` 直接调 `window.WBTBridge.openSessionViewer(sid)` 叠开真实会话查看器（`#sessMask` z-index 高于手动弹窗），方便确认会话内容后再决定怎么命名。
  - 底部：修改要求输入框 + 「生成给 AI 的对话」按钮。点生成后打开「复制给 AI 的对话」弹窗，提供一键复制完整提示词。
- 普通会话卡（洞察/手动列表通用）渐进式披露：右下角只放「查看会话」（有副本时多一个「展开副本」）1~2 个按钮；左下角 `⋯`「更多」菜单收「迁移副本与来源」和「重命名」。

### 4. 会话内 Agent 改名 SOP（用户把「复制给 AI 的对话」发来，或直接在对话里让 Agent 改名）

**关键认知**：`custom-title` 是客户端内部维护的，**绝不往 JSONL 写 `custom-title`**；工具箱后端只生成计划与受控写库（`sqlite` 直连 `workbuddy.db`）或准备官方 `conversation_title` 工具参数（`via="prepare"` 由 Agent 逐个调用官方工具改名并 `record` 结果）。所有真实写入都要先经用户确认。

标准流程（推荐 `via="sqlite"` 快速通道或 `via="prepare"` 官方工具通道，按用户偏好/客户端状态选）：

1. **确认范围与策略**：`... titles policies` 看现有策略与 `current_default_id`，`... titles templates` 看 24 套内置模板与自定义模板；必要时先帮用户配策略（见下「策略与标题样式」）。
2. **预演（0 写入磁盘与数据库）**：
   `... titles preview --policy-id <id>` 或 `--ids <sid1> <sid2>` 或 `--spec-file <spec.json>`；返回每个会话的新标题预览与命中数。**显式 `--ids` 会自动并入 `force_ids`**（绕过策略默认 `scope`/`project` 范围与 `protect_manual`/`skip_empty` 默认跳过，与 Web 手动弹窗 override 分支一致）。
3. **创建改名计划（生成账本，不改会话标题）**：
   `... titles plan --policy-id <id> ...`（或 `--spec-file`），记下返回的 `plan_id`。
   - 若用户已给出具体改名结果：把用户指定的标题放进 `--edits-json '[{"sid":"...","draft":"新标题"}]'`（或 `--edits-file`），默认 `edits_mode="manual_lock"`（手改锁定，直接按用户给的文字作为标题、不走 AI 改写）。
   - **按需求改标题**（复现面板手动弹窗「依照我的需求改成这个名字」）：传 `--edits-mode requirement` 并在 `edits` 里带 `{sid, draft}`（`draft` 为该条命名要求或初步要求，配合提示词「依照我的需求改成这个名字」由 AI 改写 `summary`，后端再按模板/排布/长度拼装完整标题）。
   - 需要包含已归档会话：加 `--include-archived`（或 `--spec-json` 里带 `"include_archived": true`）。
4. **AI 主题归纳**（标题含 `summary` 积木且非纯 `rule_only` 时）：
   - 在 WorkBuddy 会话内：读 `... titles context --plan-id <plan_id>` 拿抽样文本与 `style`/`style_hint`；可把每批 10~20 条（含 `sid`、`sample_text`/`text`、分叉标注与风格要求）交给插件声明的 `session-titler` 子代理（`Agent` 工具 `subagent_type="session-titler"`，模型按策略低价/免费模型）或直接由主 Agent 归纳，产出 `[{"sid":"...","summary":"4~16字主题短语"}]`，写临时 JSON 文件后执行 `... titles draft --plan-id <plan_id> --drafts-file <路径>`。后端用 `build_from_blocks` 按模板积木、`style`（非 clean 时拼 summary 要求）、`sep_override`（自动 `.strip()`）、`max_len` 确定性拼出完整标题，返回每条最终 `draft` 供确认。
   - 面板「Web 后台自动归纳」无需 Agent 经手：Web 后端直连所选低价/免费模型 SSE 归纳（`reasoning_effort:"none"`、`stream:true`，`max_tokens` 按批次动态放大；全局并发信号量限制同时归纳请求 ≤2，超时/限流/解析失败最多退避 1.5 秒后换备选模型重试一次，不拉起子进程、不轮换登录态）。**写回安全规则**：对模型未返回有效主题的个别条目**保留原标题不写入**（绝不拿用户 `user_requirement` 原文或 `rule_draft` 占位当正式标题兜底强写）；写回结果如实反映：`web_run.state` 为 `"done"`（全部写回成功）、`"partial"`（部分写回成功，`done` 为真实写回数，`message` 说明未写回原因，面板弹黄色部分完成提示并保留可点击查看的胶囊）、或 `"error"`（全部未写回，弹红色失败提示）。接口 `titles_execute_web` 返回 `started:true/false`：若该计划已在后台运行返回 `ok:true, started:false`，前端提示并同步真实进度，不伪造「排队启动中」。
5. **把最终标题对照展示给用户并取得确认**（这一步不可省略）。
6. **执行写入**：
   - 本地直写库：`... titles apply --plan-id <id> --via sqlite --confirmed`（若客户端正在运行还需 `--allow-while-client-running`——运行中直写 SQLite 界面不会立即刷新，需重开列表或重启客户端显示；**绝不擅自杀 WorkBuddy 进程**，先提示用户）。
   - 官方工具方式（运行中立即生效、客户端原生刷新）：`... titles apply --plan-id <id> --via prepare` 返回每条应调用的官方 `conversation_title` 工具参数 → Agent 逐条调用该官方工具（仅当前账号可见会话；`genie` 等特殊来源或 `NOT_FOUND`/`PERMISSION_DENIED` 的跳过）→ 汇总结果写 JSON 文件执行 `... titles record --plan-id <id> --results-file <结果.json> --phase apply` 记账。
7. **其他账号本地副本同步**（可选，受总开关与共享圈前置约束）：先 `... titles sync-replicas --plan-id <id>`（dry-run 预演给用户看）→ 确认且总开关生效后加 `--execute`（运行中需另加 `--allow-while-client-running`）。
8. **查询与回滚**：
   - `... titles status --plan-id <id>`（计划进度）、`... titles batches --limit 30`（历史批次与 `can_rollback`）。
   - 回滚先预演 `... titles rollback --batch-id <批次id>`（默认 dry-run）；用户确认后 `--via sqlite --execute --confirmed`（离线回滚）或 `--via prepare-mcp --execute`（拿官方工具参数在线恢复文字后 `titles record --phase rollback` 记账）。模块层对所有 `via` 的**非 dry-run 回滚统一强制 `confirmed=True`**（CLI 的 `--execute` 即确认并自动传 `confirmed=True`；Web 调用须传 `confirmed:true`），未确认返回 `CONFIRM_REQUIRED` 不改账本。`rollback_queued` 中当前标题哈希仍等于 `post_hash` 的条目可再次纳入回滚（在线恢复中途取消/漏执行后仍可重新发起，不会永久丢失回滚入口）；原标题为空的项安全跳过，绝不把占位文字写进会话名。

### 5. 策略与标题样式字段（`titles policy-save` / `titles policies` / `titles templates`）

- 只读：`titles policies`（返回 `policies`、`current_default_id`、`mig_sync`、`migration_sync`、`group_options` 等）、`titles templates`（返回 `{ok, all, builtin, custom, block_types}`：内置 24 套模板、自定义模板与全部合法积木类型说明）。
- 写策略（需 `--yes`）：`... titles policy-save --policy-file <policy.json> [--as-new] [--set-default] --yes`（也支持 `--policy-json '<JSON>'`）。
  - 常用策略字段（后端 `_normalize_policy` 白名单归一化）：
    - `id`（更新已有策略时传原 `id`；不传或加 `--as-new` 生成新 `pol-xxxxxxxx` id 且 `builtin=false`）、`name`（名称）
    - `tpl_id`（模板 id，内置或自定义模板 id 均可；默认 `t-date-topic`）或 `custom_blocks`（非空自定义积木数组时优先于 `tpl_id`；每个元素 `{"t": 类型, "v": 文本}`，**只有 `text` 和 `sep` 带 `v`**（限 30 字），其余只写 `{"t": 类型}`。合法 `t` 见 `titles templates` 的 `block_types`：`date` 日期、`time` 时间、`slot` 星期/时段、`project` 项目名、`family` 主题组名、`summary` 内容概括、`seq` 分支序号、`status` 完成状态、`result` 执行结果、`text` 固定文字、`sep` 分隔符、`result-sep` 可选分隔；`result-sep` 的文字占位写作 `{可选分隔}`，`result` 写作 `{结果}`，两者不会混淆；非空 `custom_blocks` 若类型非法或全为未知积木报 `INVALID_BLOCKS`）。策略 `sep_override` 限长 ≤8 字并清理换行控制符；`max_len` 较小时优先省略日期/项目等装饰块以保留 `summary` 主题（`max_len=6` 也不会只输出日期而吞掉主题），截断后自动剥离尾部残留分隔符、孤立 ZWJ、组合附加符与半枚国旗区域指示符
    - `style`（命名风格，6 选 1，默认 `clean`）：`clean` 简洁清晰 / `action` 动作结果 / `plain` 直白记事 / `minimal` 极简短语 / `detail` 信息完整 / `lively` 自然口语。非 `clean` 风格同时作用于预览占位摘要、AI 归纳 system prompt 与「复制给 AI」提示词；用户的具体修改要求始终优先于风格。
    - `max_len`（完整标题最大长度字数，**范围 6~200**，默认 28）、`sep_override`（分隔符覆盖，例如 `"·"` 或 `" - "`；后端会 `.strip()`，留空 `""` 用模板默认分隔符）
    - `scope`（范围：`smart` 智能/`project` 项目/`family` 分支家族/`auto` 自动任务/`all` 全部；旧 `group` 自动归一为 `all`）、`project`（项目名过滤）
    - `protect_manual`（保护手动改过的标题不自动覆盖，默认 true）、`skip_empty`（跳过空会话，默认 true）、`rule_only`（只用规则拼装不调 AI 归纳，默认 false）
    - `model_ids`（归纳模型候选 id 数组，最多 20 个）、`cost_cap`（费用上限枚举：**`free` / `0.10` / `0.15` / `any`**，默认 `free`）、`fallback`、`cloud_result`
    - `sync_all_accounts` 仅为预置策略 `pol-sync-demo` 的遗留兼容字段（其他策略 `_normalize_policy` 强制归一为 false）；实际副本同步由全局「自动命名整理」总开关统一决定。
  - `--set-default`：保存后把该策略设为当前默认 `current_default_id`；**与 `--as-new` 同用也可一次完成新建并设为默认**。策略文件 JSON 示例：`{"name":"极简16字·分隔","tpl_id":"t-topic-first","style":"minimal","max_len":16,"sep_override":"·","protect_manual":true}`。

### 6. 命名安全红线（绝不违反）

- **绝不向会话 JSONL 转录文件追加 `custom-title` 行或改写正文**（会破坏内容指纹与云端同步）。
- **绝不通过 SQL 直接 UPDATE 其他账号的会话**而不走 `sync-replicas` 专用通道（`apply --via sqlite` 对非当前账号行也会拒绝）。
- **绝不绕过 `--execute` / `--confirmed` / `--yes` 做未获用户确认的批量写入**；`rollback` 与 `sync-replicas` 必须先跑 dry-run 并把结果给用户看。
- 修改 `title-policies.json` / `config.json` 相关配置一律通过 `policy-save` / `settings` / `titles auto` 等接口，不手工裸改文件。

---

## 附：v1.7.0 契约原文与演进记录（含历史段落，冲突处以顶部现行契约为准）

## 0.9 v1.7.0 AI 会话批量命名契约（titles）

适用场景：用户说「批量重命名会话 / 整理分叉 (1) 标题 / 把分支名改成日期+内容概览 / 同步整理其他账号副本的会话名 / 回滚上次批量改名」。以下命令统一通过 `python "<本技能目录的绝对路径>/scripts/wb_toolbox.py" titles ...` 运行（与全文一致，Windows Git Bash 下 `python` / `python3` 均可），每条命令输出 JSON，先看 `ok`，报错时读 `error.code` 与 `report`。

1. **只读预览（0 写入）**：`titles preview --policy-id pol-daily`（或 `--policy-id <其他策略id>`，也可 `--spec-json '<json>'` / `--spec-file <路径>`）。纯内存计算，**0 写入磁盘文件与任何数据库**。先用它向用户讲清楚：哪些会话会改、改成什么样（AI 模式下 `draft` 初值只是首句占位预览，`needs_ai=true` 表示正式执行前还要走第 3 步归纳），以及哪些被保护跳过——历史手动改过的原名（`protect_manual` 手改保护）、刚分出来还没聊的空分叉（`skip_empty` 空分叉保护）、官方工具禁止改的小助手类型；返回的 `out_of_scope` / `stats.out_of_scope` 表示**不在当前策略整理范围内的活跃对话数**（方便向用户说明「范围内的已全部列出，不是漏了」）。内置默认策略有 `pol-daily`（日常省心整理）、`pol-fork-only`（只整理分支）、`pol-auto`（自动任务打卡，纯规则）等，完整列表见 Web 面板「上下文洞察 → 命名与整理」。
2. **建计划（不改会话名，只建账本与计划文件）**：`titles plan --policy-id <id>`（可加 `--selected-sids <sid1> <sid2> ...` 限定范围，也可 `--edits-file`/`--edits-json` 传用户手改标题 `[{sid, draft}]`）→ 返回 `plan_id`（**同时就是回滚用的批次号 `batch_id`**）。**手改直通铁律（CLI 默认不变）**：CLI `titles plan`（不传 `edits_mode`）里凡出现在 `edits` 中的会话，其 `draft` 即用户输入的**最终完整标题原文**，工具箱自动锁定为 `needs_ai=False`、`manual_edit=True`、`status="drafted"`——不送入 AI 归纳、不套模板、不进 `context` 的 `need_ai_items`，也不被 `draft_plan` 的 AI summary 覆盖（只有显式传 `{"sid","title"}` 才允许改写）。**Web 命名页需求模式（2026-12-30 起）**：Web「整理」按钮调 `titles_plan` 时传 `edits_mode="requirement"`，用户在输入框写的内容视为「我的修改需求」而非锁定终稿——对应条目落盘 `user_requirement=<用户原文>`、`manual_edit=False`、`needs_ai=True`、`status="pending_ai"`，进入 `context` 的 `need_ai_items`（每项带 `user_requirement`，顶层带 `user_req_count`）；前端生成的「复制给 AI 的对话」里含专门段落「依照我的需求改成这个名字」列出各 sid 的原标题与用户原文，指引 AI 对这些条目用 `titles draft` 传 `{"sid","title":"依照需求改好的最终完整标题"}` 定稿（其余条目仍传 `{"sid","summary"}`）。Web 后台直接跑（`titles_execute_web`）同样会把 `user_requirement` 传给归纳 prompt 并优先用返回的 `title` 落稿。此步只在 `<data_dir>/title-jobs/<plan_id>.json` 和 `lineage.db` 的独立账本表（`title_batch`/`title_item`）里记账，不改 `workbuddy.db`、不碰 JSONL。查可用策略模型与动态模型列表/折后倍率/限免用 `titles models`（可加 `--refresh`）：模型池优先本地缓存并合并官方 `/v3/config` 云端模型目录与限免活动（只读 `GET {domain_base}/v3/config`、带当前桌面 accessToken、不轮换 refreshToken；未登录或请求失败时回落按 uid 缓存的 last-good 目录并兜底并入免费 `hy4.1-flash`）；优先选 `free=true` 或倍率低的模型（如当前 `hy4.1-flash`）；Web 直连归纳不再按 CLI 白名单排除模型，免费档链为空时也会用已知免费的 `hy4.1-flash` 兜底非空。
3. **归纳主题（策略 `rule_only` 为 true 时跳过本步，直接进第 4 步）**：
   - `titles context --plan-id <id>` → 返回 `need_ai_items`（每项含 `sid, kind_label, current_title, rule_draft, sample_text`）与 `effective_models`（含 `chain` 候选模型链）。注意：只有 `context` 返回抽样正文，`status` 不返回正文。
   - **推荐派子代理归纳**：用 `Agent` 工具调 `subagent_type="session-titler"`（模型优先用 `effective_models.chain` 里第一个可用便宜/免费模型，或直接依赖子代理 frontmatter 的 `model: hy4.1-flash`），每批 10~20 条分批并行归纳。若子代理不可用，主 Agent 也可自己根据每批抽样归纳主题。
   - 把每批返回的原样收齐、合并成一个 JSON 数组文件。**为避免 Windows 命令行长度限制与引号转义问题，优先把结果写到系统临时目录（或 `<data_dir>` 下的临时文件，不要覆盖 `title-jobs/` 里的计划文件）的 JSON 文件**，用完可清理。
   - `titles draft --plan-id <id> --drafts-file <路径>` 写入主题草稿：元素推荐 `{"sid":"...","summary":"4~16字主题短语"}`，后端会按用户策略的积木模板/长度上限/分隔符确定性拼装完整标题（保证日期、括号、序号正确）；也兼容 `{"sid":"...","title":"完整标题"}`（直接采用该完整标题，截 200 字）。写完跑 `titles status --plan-id <id>` 核对各项 `draft` 与 `status='drafted'` 再向用户确认最终名单。
4. **写回（二选一，按用户意愿，执行前必须获得用户确认）**：
   - **默认推荐 · 官方工具（侧边栏立即刷新、支持当前账号的云端会话、不直写数据库）**：`titles apply --plan-id <id> --via prepare`（不加 `--via` 默认也是 `prepare`）→ 返回 `mcp_calls: [{conversationId, title}]`（已预检剔除不支持类型与非当前账号行）。主 Agent 先调 `ToolSearch(tool_names=["workbuddy_app_set_conversation_title"])` 加载官方工具，再用 `DeferExecuteTool` 分批（每批 5~10 个）执行 `conversationId=sid, title=...`：
     - 该官方工具只能改**当前登录账号**可见的会话；非当前账号会话返回 `NOT_FOUND`，`genie` / `personal-cloudagents` / `enterprise-cloudagents` 来源返回 `PERMISSION_DENIED`——这两类计入跳过并向用户说明，不要硬改或换 SQL 强改；
     - 同名且已是用户标题时返回 `changed:false` 也算成功；遇到 `RATE_LIMITED` / `CONFLICT` 等 `retryable` 错误可稍候重试一次；
     - 每批结果整理成 JSON 数组文件：`[{"sid":"...","ok":true,"changed":true}]`（失败的写 `{"sid":"...","ok":false,"code":"错误码","message":"原因"}`），再执行 `titles record --plan-id <id> --results-file <路径>` 写回独立账本。**记账与回滚守卫**：`results` 必须是 JSON 非空数组（非数组或空数组报 `BAD_JSON`）；只接受当前处于 `queued` 状态的条目，其他计入返回 `ignored` 不改状态；官方工具报 `ok:true` 后会核对本地库实际标题——等于计划草稿才写 `post_hash`，被用户在窗口内手改成其他标题的标 `external_edit=true` 且 `post_hash=NULL`（后续回滚绝不覆盖用户手改标题，并在返回 `external_edits` 列出），实际未改动的标 `failed`/`NOT_APPLIED`。若「自动命名整理」总开关生效（见第 5 条），`record` 仅在**本次实际新记本地 `applied` 数 >0** 时自动触发一次全账号副本同步并在返回值里给出 `replica_summary`（副本同步失败不吞：仅 `rep.ok` 才标 `replica_sync_done=true`，否则返回 `replica_sync_ok:false`、`replica_sync_error` 并在 `report` 追加提示）。`apply`（含 `apply --via sqlite`）同样在总开关生效且有本地成功项时自动联动副本同步，其内部副本同步使用 SQL 直写，**自 v1.7.2 起不再硬编码 `allow_while_client_running=True`**：若客户端正在运行，隐式副本同步会被客户端运行保护拦截（内部码 `CLIENT_RUNNING_CONFIRM_REQUIRED`），本地改名仍成功（顶层 `ok:true`），但 `replica_sync_done` 不置位且返回 `replica_sync_ok:false`、`replica_sync_error` 与 `report` 追加提示，需告知用户稍后（客户端关闭后）重跑 `sync-replicas` 补齐（或用户明确同意在运行中写副本时用显式 `sync-replicas --execute --allow-while-client-running`）。同时，总开关接管时副本同步分组强制取总开关前置检查批准的共享圈 `group_id`（经 `title_auto_sync_group` hook 对齐），且该分组规则 `enabled=false`（已停用）时拒绝同步（`B-P2-30` 修复）。`apply` 还会跳过所有 `needs_ai=true` 且尚未 `draft` 定稿（非 `drafted`）的条目（计入返回 `skipped_pending_ai`），sqlite 直写要求能读取当前桌面 `cur_uid` 且复核实时 `user_id` 一致（否则报 `CURRENT_UID_REQUIRED` 或跳过已迁走条目）。
   - **备选 · 本地直写库（仅限当前账号 local 会话，云端 cloud 会话改不了）**：`titles apply --plan-id <id> --via sqlite --confirmed`（**高风险确认命令**）。若客户端正在运行且未加 `--allow-while-client-running`，会返回 `CLIENT_RUNNING_CONFIRM_REQUIRED`——此时必须向用户说明「客户端运行中直接写库不会立即刷新界面，需重开列表或重启软件才完全显示；也可以改用官方工具方式立即生效」，用户同意后才加 `--allow-while-client-running` 重跑。脚本在确有写入前会自动备份数据库到 `backups/workbuddy-title-*.db`、逐行核对 `pre_hash` 乐观守卫（不一致的标 `guard_mismatch` 跳过）、用 `BEGIN IMMEDIATE` 事务只更新 `title` / `custom_title` 两列，不改 `updated_at` 等排序时间戳、不碰 JSONL。
5. **全账号副本同步（统一由「自动命名整理」总开关 `title_auto_tidy_enabled` 控制）**：

  - 历史明细契约：`list_batches` 只把真正执行过的条目（`status` 为 `applied`/`rolled_back`）放进 `items`，`has_applied` 标记是否含真实执行结果；仅 `prepared`/`drafted` 未执行方案不计入历史批次与明细（`has_applied` 为 false）。前端仅展示真实执行历史。测试只读重拉入口：`window.WBTTitles.reloadBatches()` / `reloadAutoMaster()`。
  - Web 命名与整理两卡契约（2026-12-30 第二轮）：主页只渲染放大的「自动命名整理」主卡（无首选模型、无专业模式入口；前置满足时不渲染 `.wbt-auto-prereq`，不满足时才显示提示条和「去开启」按钮）和「历史记录」卡（最多 3 条 `.wbt-hi-card` 子记录，点击打开全量弹窗并定位加 `.hm-sel` 选中对应明细；回滚按钮只在全量弹窗内）。主卡「手动修改」打开复用「会话与检索」卡片与工具栏的大弹窗（无「合并相同对话」，只列当前登录账号 `uid` 会话，左下 `.ins-pick-btn` 打勾多选、支持对话检索 `merge=0`，底部可填统一修改要求）：提交后调用 `titles_plan` 并传 `ids=sids`、`force_ids=sids`、`selected_sids=sids`、`edits_mode="requirement"`、`include_archived=true`（`include_archived` 已加入 `wb_toolbox.py` 的 `titles_plan` spec 白名单），填了要求时 `edits` 为 `[{sid, draft: 要求原文}]`（AI 依照需求定稿），留空时 `edits=[]` 按当前策略让 AI 起名。会话页卡左下 `⋯` 菜单「重命名」跳转命名页后同样打开该手动弹窗并自动勾选目标会话（非当前账号会话提示不支持并取消勾选）。
   - **总开关模型（2026-12-30 重构版，取代按策略勾选 `sync_all_accounts`）**：「自动命名整理」是命名与整理主页第一张卡的总开关，落盘于 `config.json` 的 `title_auto_tidy_enabled`（布尔值；未落盘时兼容读取 `pol-sync-demo.sync_all_accounts`，默认 `True`）。Web action：`titles_auto_state`（纯只读，返回 `{ok, enabled, effective_enabled, prereq}`）与 `titles_auto_set`（`{enabled: true|false}`；开启时校验前置，不满足返回 `{ok:false, need_share_all:true, prereq, error:{code:"SHARE_ALL_REQUIRED"}}` 且不写 `config.json`；关闭立即生效）。
   - **前置条件（`_title_auto_prereq`）**：`config.json` 的 `share_circle_config.scope_mode == "all"` 且 `content_mode == "all"`（分组跟随已开启「全部账号共享全部对话」），且对应共享圈规则在 `lineage.db` 的 `tool_group` 里 `enabled=1` 且 `allowed_target_uids` 非空。`titles_auto_set enabled=true` 不满足前置时拒绝开启；已开启后若用户后来在迁移侧改掉了 `scope_mode=all` 或停用共享圈规则，`title_auto_enabled` hook（`_title_auto_hook_enabled = _title_auto_raw_enabled() and _title_auto_prereq().ok`）会让副本同步自动安全暂停（`effective_enabled=false`），不会误写其他账号。
   - **与策略解耦**：Web 服务进程通过 `wb_titles.configure({"title_auto_enabled": _title_auto_hook_enabled})` 注入 hook；注入后 `_policy_sync_enabled(policy)` 只看总开关 hook 与 `policy` 非空，**不再要求 `id="pol-sync-demo"` 或策略自身的 `sync_all_accounts`**。未注入 hook 的纯 CLI 直调场景回退旧判断（`pol-sync-demo` 且 `sync_all_accounts=true`），或由 CLI `titles sync-replicas` 命令自身逻辑处理。迁移页「分组跟随」与策略向导里不再提供独立的「命名多账号同步」开关/状态条，避免双开关打架。
   - **命名范围与共享圈配置正交**：命名预览的整理范围完全由策略自身的普通 `scope`（`smart/project/family/auto/all`，其中 `all` 指**当前登录账号的全部对话**，旧 `group` 归一为 `all`）决定，不按共享圈 `member_sids` 过滤，`preview` 的 `group_scope` 固定为 `null`。「全部账号共享全部对话」只决定共享圈与副本同步的目标账号范围，不改变命名预览挑哪些会话。
   - **同步目标账号与执行顺序**：总开关生效时，在**先完成当前账号本机改名**后，把新标题同步到共享圈 `allowed_target_uids` 指定的目标账号（排除当前本机 uid）中**已存在的同族/同名副本**（目标账号在「对话迁移 → 分组跟随」维护）。`allowed_target_uids` 为空时同步 `enabled=false` 并返回明确 `reason`（绝不默认写到全部绑定账号）。总开关未开启时 `preview` 的 `replica_preview` 直接返回 `ready:false` 与原因，并跳过副本 SQL 计算。
   - 先跑 dry-run：`titles sync-replicas --plan-id <id>`（默认 dry-run，0 写入；可加 `--replica-manual keep|overwrite`，默认 `keep` 保护手改过的副本标题）→ 查看 `per_account` 里每个目标账号的 `will_change` / `skip_manual`（手改保护跳过）/ `skip_unchanged`（已同名）/ `skip_ambiguous`（多义副本安全跳过）。
   - 把 dry-run 结果给用户看并获得明确确认后，才执行 `titles sync-replicas --plan-id <id> --execute`。
   - 匹配严格按**精确副本关系**绝不按标题字符串瞎配对：只认 `instance.cloned_from_sid` 指向源会话、或未被回滚撤销的 `type='copy'` 血缘事件记录（且实例在目标账号、未回收、未软删），**不再仅凭共享 `logical_id` 且目标唯一候选就认定为副本**（避免 `link_inferred_family` 合并家族里的分叉兄弟会话被误改名）；多条精确副本歧义时宁可跳过不改。只改本地副本 DB 的 `title` / `custom_title` 两列，不动 JSONL（内容指纹与血缘不变），副本在下次切号或重开列表时显示新名（官方工具改不了非当前登录账号的会话）。dry-run 预演与 `--execute` 使用完全相同的候选过滤（只同步本地状态已为 `applied`/`unchanged` 的项），预演多少条实写就是多少条。
6. **回滚**：
   - 先跑默认 dry-run：`titles rollback --batch-id <id>`（`--batch-id` 就是当初的 `plan_id`，不加 `--execute` 一律只预演）→ 返回 `restorable`（可恢复数）与 `skipped_modified`（「你后来又改过，已自动跳过」，哈希守卫保护）。把预演结果给用户确认。
   - 确认后二选一执行：
     - **离线精确恢复（最彻底）**：`titles rollback --batch-id <id> --via sqlite --execute --confirmed`（若客户端运行中报 `CLIENT_RUNNING_CONFIRM_REQUIRED`，说明需重开列表/重启后完全显示并经用户同意后加 `--allow-while-client-running`）。精确回填 `pre_title` 与 `pre_custom_title`（含恢复 `NULL` 无锁状态），同时支持本机与已同步副本的本地行；写前自动备份数据库。
     - **在线恢复（仅当前账号可官方工具改的项）**：`titles rollback --batch-id <id> --via prepare-mcp --execute` → 返回 `mcp_calls` 与 `rollback_note`，让 Agent 用官方工具 `workbuddy_app_set_conversation_title` 改回 `pre_title`（注明在线恢复只恢复标题文字，`custom_title` 仍为锁定状态；非当前账号副本行需离线 sqlite 恢复）。之后用 `titles record --plan-id <batch_id> --phase rollback --results-file <路径>` 登记结果，把账本标为 `rolled_back`。
7. **查看历史批次**：`titles batches`（可加 `--limit N`）列出最近批次的标题示例、改名条数、`can_rollback` 与 `rolled_back` 状态；Web action `titles_batches` 传 `include_items:true` 时额外返回每批起止时间段 `range_text` 与完整逐条对照 `items`（`sid, role, old_title, new_title, status`，默认 `include_items` 省略时每批只带前 3 条并标 `items_truncated:true`），纯只读，供主页历史滚动卡与「查看更多」弹窗展示。命名与整理主页为两张分开的卡片：① 放大的「自动命名整理」总开关卡（底部只显示当前策略名，仅「切换策略」「手动修改」两个按钮；前置未满足时才出现提示条与「去开启」按钮）→ ② 独立「历史记录」卡（最多展示 3 条子记录小卡，右上「查看更多」打开全量弹窗定位高亮，主页不做内联回滚）；「手动修改」弹窗复用会话卡并只显示当前登录账号会话，底部写修改要求后生成「复制给 AI 的对话」。
8. **第三轮 UI 与标题样式扩充契约（2026-12-30 v3）**：
   - 内置模板 `TEMPLATES` 已扩充为 24 套（覆盖日期/内容/项目/组名/状态/序号/时分/括号等排布组合）；策略新增可选字段 `style`（枚举 `clean` 简洁清晰、`action` 动作结果、`plain` 直白记事、`minimal` 极简短语、`detail` 信息完整、`lively` 自然口语，默认 `clean`）。`_normalize_policy` 白名单保留 `style`，`_policy_blocks` 支持自定义模板 `tpl_id` 查找（不再只查内置表）。
   - `style` 生效路径：① 预览 `preview_template` / `preview_titles` 的 `summary` 占位按 `style` 风格化（Web action `titles_template_preview` 已透传 `style`）；② 正式 AI 归纳：`context_pack` 返回 `style`/`style_hint`，`web_auto_run` 给 `_titles_run_summary_batch` 的 `samples` 带 `style`，非 `clean` 风格在 system prompt 追加对应风格要求（带 `req`/`user_requirement` 的条目仍严格优先按用户要求写）；③ Web「复制给 AI 的对话」提示词里写入命名风格说明（不动「2. 依照我的需求改成这个名字」段）。AI 写完 `summary` 后仍由 `build_from_blocks` 按模板/排布/`sep_override`（后端 `.strip()`）/`max_len` 确定性拼装完整标题。
   - Web「切换策略」里的「+ 新建策略」不再进挑选现成策略页，直接打开「标题样式」单页配置（干净默认草稿、名称留空或填「xxx（副本）」仅克隆时），「模型与账号」「选对话范围」分页与「专业模式」均已从 UI 移除；编辑策略（`⋯ → 编辑`）也进同一标题样式单页，保存修改保留原 `scope`/`model_ids`/`cost_cap`/`rule_only` 字段。单页包含模板列表、原有大预览框（`#wbtStep2PreviewBox`）、排布 chips、6 种命名风格卡、长度与分隔符下拉；新建「保存并使用」直接 `titles_policy_save(as_new=true)` 并设为当前策略。
   - 「手动修改」弹窗只含：右上角 `×` 左侧的「当前账号：xxx」胶囊、同一工具栏行内的搜索/日期/排序/隐藏归档/工作区分组/统计文字、复用会话卡的滚动列表与打勾勾选、底部修改要求与「生成给 AI 的对话」；手动弹窗内不再有「对话检索」，也不再有「选对话范围」之外的账号步骤。弹窗内「查看会话」由 `titles.js` 直接调 `WBTBridge.openSessionViewer(sid)` 打开查看器（绕过 `#wbtSubMask` 的冒泡拦截）。

9. **手动修改弹窗与桥接加固**：`window.WBTBridge.openSessionViewer(sid)` 直调会话查看器（`#sessMask` z-index 89 高于 `#wbtSubMask` 88，`titles.js` 手动弹窗拦截 `[data-ins-view]` 冒泡直调）；`window.WBTBridge.ensureCurrentAccount()` 返回 Promise `{uid, label}`，`/api/state` 未就绪时自动 `loadState({force:true})` 补拉。手动修改弹窗 `fetchPickBaseItems` 必须先拿到非空 `curUid` 再请求并按 `c.uid===curUid` 过滤（未识别时宁可报错不列出，绝不退回全账号 `uid=""`）；胶囊显示 `label`（如「当前账号：小号1611（沈易安）」）位于关闭 × 左侧，统计文字 `#wbtMpStatText` 与搜索框同在 `.sess-tools` 行右端，手动弹窗无「对话检索」UI。预览占位摘要 `_preview_inner` 清洗 `@"..."` 文件附件引用与非中文片段，过短时回退干净原标题，避免预览出现路径残段。

**红线重申（绝不违反）**：
   - **绝不向会话 JSONL 转录文件追加 `custom-title` 行或改写正文**（会破坏指纹与云端同步）；
   - **绝不通过 SQL 直接 UPDATE 其他账号的会话**而不走 `sync-replicas` 专用通道（`apply --via sqlite` 对非当前账号行也会拒绝）；
   - **绝不绕过 `--execute` / `--confirmed` 做未获用户确认的批量写入**，绝不未跑 dry-run 就加 `--execute`。
