# 0006 · 块提升为节点

- 状态：已接受（M3 已实施）
- 影响面：`src/app/core/promote.ts`、`src/app/editor/document-editor.ts`、`apply_ops`

## 背景

概览要求"把块提升为 Node 时块 ID 保持不变"，并且原处留下链接。提升跨两个 node 文件加一条边，必须原子完成。

## 决策

- 提升后的块成为新节点的根块，`node.id === block.id`，ID 不变。
- 子树整体移动到新节点。**从源节点删除，而不是 tombstone**：块 ID 已在新节点继续存在，tombstone 会让两个文件出现同一个 ID。
- 源节点在原位置插入一个新块，内容为 `((blockId))`，inline 是 `blockRef`。
- 领域计算留在前端（`promoteBlock` 纯函数），Rust 只负责一次原子 `apply_ops`：
  1. 写新节点；
  2. 重写源节点；
  3. 加 `expands` 边。
- 顺序不能反：先写新节点，索引才能把源节点里的 `((blockId))` 解析到新节点，派生的 `references` 边当次就出现。

## 后果

- 已有块引用不断，`references` 边自动从源节点指向新节点。
- 源与新节点之间同时存在 `expands` 与派生 `references`；Flow 的关联列表必须排除已是父/子的节点，否则会出现重复卡片（已实现）。
- 块 ID 必须与节点 ID 同一命名空间（ULID）；编辑器生成块 ID 也已从 UUID 改为 ULID。
- 当前一次提升是一个事务，但还没有接到命令层撤销；这留给 M3 的 undo 工作。
