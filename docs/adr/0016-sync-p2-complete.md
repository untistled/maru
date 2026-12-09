# 0016 · 同步 P2：替换定序、维护重置、加入与 blob

- 状态：已完成（M4 / A1 P2）
- 0.1.0 测试版：实现保留，UI 与后台同步默认关闭；重新启用与验收见 `docs/sync-acceptance.md`。
- 影响面：`sync.rs`、`vault.service.ts`、`sync/`、`settings/`、`docs/roadmap.md`

## 背景

P2 第一刀解决了日志无限增长。剩下四个问题会让长时间使用和多设备加入不稳定：

1. 提升/恢复用的是替换快照，两台离线设备同时替换会互相覆盖，甚至来回交换；
2. 快照恢复/清理后，旧 outbox 可能把已经回滚的状态再次推出去；
3. 新设备无法只靠同步文件夹加入已有 vault；
4. 附件没有 blob 传输；设备时钟偏差会让 LWW 结果不可解释。

## 决策

### 替换快照定序

- `snapshot` 是替换语义；每次本地发布记录 `(at, device)` 戳，持久化在本地 `maru.snapshot.stamps`。
- 收到的远端 snapshot 只有在 `(entry.at, sourceDevice)` 比本地戳新时才应用；否则跳过并正常 ack。
- `sourceDevice` 从共享日志文件名解析（`<device>.log` / `<device>-gN.log`）。
- 两台设备并发提升或恢复时，所有设备最终采用 `(at, device)` 最大的那份替换快照。
- `seed` / `checkpoint` 不受这个戳影响，它们始终 merge。

### 维护后的 outbox 重置

- 新增 `sync_reset`：清空 outbox，`localSeq=0`、`pushedSeq=0`、offsets/hashes 清空，保留设备 id 与共享日志代次。
- 快照恢复后：
  1. 后端恢复 snapshot；
  2. 重置 meta 与 outbox；
  3. 重新发布 meta + 每个 Node 的替换 snapshot（带新的 `(at, device)` 戳）。
- tombstone 清理后只重置 outbox，不主动发布快照，避免清理操作顺带覆盖远端内容。
- 远端不会被删除“恢复快照里不存在的节点”；这是本地维护，不是全库远程回滚。

### 空设备加入

- 新增 `sync_join(syncDir, vaultId, deviceId)`：
  - 只允许空 vault；
  - 目标 `<syncDir>/<vaultId>/updates` 必须存在；
  - 写入 `vaultId`，清空本地 `.maru/yjs`、outbox 和同步状态。
- 设置面板显示本机 Vault ID；空 vault 在同步文件夹已选时显示「加入现有 Vault」输入框。
- 加入后重新加载 meta/node，拉取远端 checkpoint；不需要复制整个 vault。

### 附件 blob

- 共享位置：`<syncDir>/<vaultId>/blobs/<hash>`。
- 新增 `sync_blob_put` / `sync_blob_get`，base64 传输，单 blob 上限 16 MB。
- hash 只允许字母数字、`-`、`_`；写入原子化，同名已存在则复用。
- 当前没有附件 UI，但传输层已可供后续附件功能使用。

### 时钟

- meta 写入使用混合逻辑时钟：`max(now, last + 1ms)`；观测到远端 `at` 后把本地时钟推进到之后。
- 这保证因果顺序和本地单调性，但不能让两台严重偏斜的墙钟完全一致。
- LWW 仍是 `(at, device)`；设备时钟长期错误时仍可能产生反直觉结果，设置里没有暴露时钟调参。

## 后果

- 并发提升/恢复不再无限交换，统一收敛到最大 `(at, device)` 的替换快照。
- 被替换分支在快照之后做出的编辑不会合并，这是 LWW 的明确代价；块级“移动”CRDT 仍未实现。
- 恢复会重置本地 outbox，旧更新不会再次推送；远端额外节点需要手动处理。
- 加入流程只接受空 vault；已有本地内容的合并仍走正常同步，而不是 join。
- blob 只是传输基础，附件 UI、引用和清理策略待后续。
- P2 的自动化验收：101 个前端单测、44 个 Rust 测试；真实双设备 Dropbox/iCloud/Syncthing 验收归入发布 QA。
