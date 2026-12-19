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
- `SNAPSHOT_EXPIRED`：目标账号的 refreshToken 已被服务端撤销（`session revoked`），快照无法再用于切换。**客户端未被关闭、任何文件都未被改动**。优先让用户 `accounts login start --account <账号名>` 重新登录（或先在客户端登录再 `accounts bind <名字> --force`）；旧快照无法靠代码救活。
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
