# 0015 · 同步日志压缩与 checkpoint

- 状态：已接受（M4 / A1 P2，第一刀）
- 影响面：`src-tauri/src/sync.rs`、`sync-transport.service.ts`、`sync.service.ts`、`settings/`、`.maru/sync`、共享 `updates/`

## 背景

P1 的日志只追加：本地 outbox 和共享目录里的 `<deviceId>.log` 会随着每次保存无限增长。长时间使用后，推送要读取整份 outbox，拉取也要保留完整历史；换设备时还要重放全部更新。

Yjs 可以把完整状态编码成一个 update。把“完整状态”作为 checkpoint，就能用固定大小的尾部替代已经收敛的历史。

## 决策

### checkpoint 条目

- 新增 `kind: "checkpoint"`：`data` 是某个 doc 当前的完整 `Y.encodeStateAsUpdate`。
- checkpoint 只做 **merge**，不替换：
  - meta 与普通 update 一样合并寄存器；
  - node doc 与 `.bin` 合并，不会覆盖另一台设备已有的编辑。
- 与 `snapshot` 的区别：`snapshot` 是提升/撤销用的替换语义；`checkpoint` 是压缩用的合并语义。

### 本地 outbox

- 当 outbox 超过 **256 KB** 且自上次压缩后至少新增 **64 条**时，自动压缩。
- 压缩前先由前端 `flushForSync()` 把 `meta.bin` 和缺失的 node `.bin` 写全，防止丢还没落到 `.bin` 的 meta 更新。
- 压缩结果：outbox 被替换为“每个 doc 一条 checkpoint”，`localSeq` 递增到新的序号，`lastCompactSeq` 记录。
- 同一批状态重复压缩会被 `lastCompactSeq` 挡住，避免手动连点让序号膨胀。
- 设置面板提供「压缩日志」手动按钮，忽略阈值并强制压缩。

### 共享日志代次

- 共享日志按设备分代：
  - 第 0 代：`<deviceId>.log`（兼容 P1）；
  - 后续：`<deviceId>-g<N>.log`。
- 压缩时：
  1. 写入新代次文件，内容是所有本地 doc 的 checkpoint + 尚未推送的 outbox 行；
  2. 删除该设备旧代次文件；
  3. 更新 `sharedGeneration`、`pushedSeq`、`lastSharedCompactSeq`、`checkpointAt`。
- 拉取端按设备分组，只读最新代次；状态里的 offset key 使用实际文件名（`deviceId` 或 `deviceId-gN`）。
- 代次变化后旧的 offset key 自然失配，下一次从 0 开始读新 checkpoint；旧的 offset 留在 state 里但不再使用。
- 阈值同样是 256 KB + 64 条；同步循环每 5 秒检查一次，另有一个 5 分钟维护定时器；设置面板可强制压缩。

### 顺序

前端：

1. 等待 transport queue 清空；
2. 写 `.bin`；
3. 调用 `sync_compact`；
4. Rust 检查阈值，必要时压缩 outbox / 共享日志。

## 后果

- 本地 outbox 和共享日志从“全历史”变成“checkpoint + 最近尾部”，长期使用不会无界增长。
- checkpoint 是完整状态，首次加入的设备可以直接从最新代次恢复，不必重放全部历史。
- 代次切换期间如果有设备正在读旧文件，最坏情况是下一轮重读最新代次；不会丢状态。
- 压缩仍依赖 `.bin` 是最新的；离线直接改文件不在支持范围内。
- 还没做：附件 blob、并发提升的 CRDT 语义、时钟偏差处理、恢复/清理后的 outbox 重置、跨设备日志保留策略。
- snapshot/checkpoint 的取舍意味着压缩不会“删除”墓碑或旧节点；tombstone 清理仍是单独维护操作。
