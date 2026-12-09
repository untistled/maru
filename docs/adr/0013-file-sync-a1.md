# 0013 · A1 文件同步：meta Y.Doc + 每设备追加日志

- 状态：已接受（M4 / A1 P1）
- 0.1.0 测试版：实现保留，UI 与后台同步默认关闭；重新启用与验收见 `docs/sync-acceptance.md`。
- 影响面：`sync/`、`vault.service.ts`、`sync.rs`、`settings/`、`.maru/sync`、`.maru/yjs/meta.bin`

## 背景

P0 已经让每个 Node 的文本由 Y.Doc 承载，但 `graph.json` 与 Node JSON 头部的边、状态、位置、标签、墓碑仍是单机 JSON。没有这些元数据的 CRDT，第二台设备无法合并节点关系，也无法安全地传播提升/删除。

A1 选择桌面优先、无服务器的文件同步：用户在已有的同步文件夹（Dropbox / iCloud / Syncthing 等）里放追加日志，Maru 只写自己的设备日志。

## 决策

### 元数据真相

- 新增一个名为 `meta` 的 Y.Doc，持久化在 `.maru/yjs/meta.bin`。
- 覆盖：Node 的 `title` / `kind` / `status` / `tags` / `createdAt` / `deletedAt`，边集合，Atlas 节点位置。
- `threads`、`views`、`lastPlace`、同步文件夹路径仍是本地状态，不进 meta。
- 每个字段写成“设备 → 寄存器”的独立键：
  - 字段值：`{ value, at }`，读取时取 `at` 最大者，`at` 相同则按 device id 决胜。
  - 因此 A 设备改标题、B 设备改状态可以同时保留，不会互相覆盖。
- 边是边 id 的 observed-remove set：每个设备写 `{ present, edge, at }`，读取取最新；同一 id 的添加/删除按 `at`（再按 device id）决胜，不同 id 的边互不影响。
- 删除节点写 `deletedAt` 墓碑；恢复写 `deletedAt: null`。

### 投影

- `meta` Y.Doc 是元数据真相；`graph.json` 和 Node JSON 仍是投影。
- 本地元数据写入先改 meta，再由现有 `apply_ops` → WAL → 原子写投影；搜索、反向链接、导出继续读 JSON。
- 远程 meta 更新只投影发生变化的部分（`diffMeta`）：变化的边、位置、Node 头部。
- 启动时做一次全量对账：补建缺失的 Node 文件、修正过期投影、把尚未进入 meta 的旧节点并入。
- 文本真相仍是 `.maru/yjs/<nodeId>.bin`；meta 更新不会重写文本。
- 播种使用由 node id 派生的确定性 Yjs client id，播种完再恢复随机 client id：两台设备独立从同一 JSON 播种时产生相同 struct，合并编辑不会把整篇内容复制一份。

### 传输

- 本地 outbox：`.maru/sync/<deviceId>.log`（JSON Lines），每条包含 `seq`、`doc`、`kind`、`hash`、`data`（base64 Yjs update）。
- 本地状态：`.maru/sync/state.json`：
  - `localSeq` / `pushedSeq`：本地序号与已推送序号；
  - `offsets`：每个远端设备已应用到的字节偏移；
  - `hashes`：最近 512 条 update hash，用于本地去重；
  - 上次推送/拉取时间与错误。
- 共享位置：`<syncDir>/<vaultId>/updates/<deviceId>.log`，只追加。
- `vaultId` 在 `.maru/vault.json`；`deviceId` 存在应用配置目录（不是 vault 内），避免复制 vault 时复制设备身份。
- 推送：把 outbox 中 `seq > pushedSeq` 的行追加到共享日志。
- 拉取：按 `offsets[deviceId]` 读取其他设备日志，只返回完整行；应用成功后 `sync_ack` 提交新偏移，崩溃时可以重放。
- 轮询：5 秒一次，窗口聚焦时也跑一次；没有同步文件夹时只积累本地 outbox。
- 条目有三种：
  - `update`：增量 Yjs update，编辑器每次保存写入；
  - `seed`：确定性播种的完整状态，只做 Yjs merge，不替换 `.bin`，所以两台设备各自播种或后加入设备补种都不会覆盖已知编辑；
  - `snapshot`：完整替换语义，用于提升和撤销提升。远端遇到 snapshot 时直接替换 `.bin`，避免把两段不同历史合并出重复内容。
- P2 已补：checkpoint 压缩与共享日志代次（见 ADR 0015）；仍暂不做 blob 附件、自建中继、移动端。

## 后果

- 两台设备编辑同一节点文本、改不同元数据字段、增删不同边时可以收敛；同一字段并发写按时间/设备决胜。
- 新设备要通过复制 vault（至少 `.maru/vault.json`）拿到相同 `vaultId`；新建的空 vault 不会被识别为同一 vault。
- Node 新建、标题、状态、墓碑会随 meta 传播；文本随 node doc 传播。
- 旧 vault 第一次启动会为每个节点补 `.bin` 并写入 outbox；节点多时首启成本更高。
- 提升仍是 snapshot 语义，不是 CRDT 级“移动块”；并发提升留到 P2。
- 时钟明显偏斜时 LWW 结果可能反直觉；后续可加入逻辑时钟或设备序号。
- outbox 与共享日志都会持续增长；P2 需要 compaction / checkpoint。
- 快照恢复不会清空 outbox，恢复后可能把旧 update 再推给其他设备；开发期可接受，发布前要处理。
