# 0008 · 节点 tombstone 与命令层撤销

- 状态：已接受（M3 已实施）
- 影响面：`src-tauri/src/vault.rs`、`src/app/workbench/history.service.ts`、Flow / DocumentEditor

## 背景

M3 要求"停泊可以恢复，编辑有撤销"。文本编辑已经有 ProseMirror 的历史，但新建、停泊、提升、恢复这些结构性操作没有逆操作：

- 提升块会产生一个新节点，撤销需要让这个节点"消失"；
- 新建/停泊会产生节点与边，撤销需要回到操作前；
- 硬删除会丢数据，不符合概览里的"可逆"。

## 决策

### 节点 tombstone

- `MaruNode` 增加可选 `deletedAt`。删除节点只写这个字段，文件保留。
- manifest、搜索索引、Flow/Atlas 都只看未删除节点；`read_node` 仍能读到 tombstone，供撤销使用。
- 删除时**不清理 graph.json 里的边**：UI 依据节点 summary 过滤悬空边；保留边可以让"恢复"立即复原关系。
- `ApplyResult` 增加 `removed` 列表，前端据此从 manifest 里移除节点。

### 命令撤销

- `HistoryService` 保存显式逆操作：每次结构性命令成功后记录 `{ label, undo[], redo[] }`。
- 覆盖：新建想法 / 子节点 / 关联、停泊、恢复、块提升。
- 撤销/重做通过同一个 `apply_ops` 写入口执行，因此仍然是单事务、带 journal。
- 栈上限 50；切换 vault 清空；重做栈在记录新命令时丢弃。
- 编辑器内的 `Ctrl+Z` 不经过命令栈，仍由 TipTap 处理。

## 后果

- 删除后的文件会留在 `nodes/` 里，vault 会随撤销历史增长；后续需要"清空 tombstone"的维护动作。
- journal 里记录的是 `deleteNode` / `restoreNode` 这类结构操作，不记录内容差异；真正的崩溃重放仍未实现。
- 撤销提升时先写回旧源节点、再 tombstone 新节点、最后删边；重做时顺序相反。块 ID 在两边保持一致，索引会随写入顺序收敛。
- 悬空边暂时留在 `graph.json`；等 M4 做清理或压缩时统一处理。
