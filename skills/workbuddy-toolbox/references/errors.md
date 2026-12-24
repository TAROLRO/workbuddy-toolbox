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
