# 0003 · 块引用生成的 `references` 边是派生数据

- 状态：已接受（M2 已实施）
- 影响面：SQLite 索引、`graph.json`、`Edge` 类型

## 背景

文档里插入的 `((块引))` 会产生"弱引用"关系。如果把它作为普通边写进 `graph.json`，就会有两个问题：

1. 边会随文本编辑产生/消失，需要精确 diff，否则残留脏边。
2. 节点被删除或块被提升时，边必须跟着修，跨文件事务复杂化。

## 决策

`references` 边**不落盘**。它由索引库派生：

- `block_index(block_id, node_id)`：块到节点的解析表。
- `refs(from_node, to_node, block_id)`：由块内 `blockRef` atom 解析而来。
- `manifest_at` 在返回 graph 时注入这些边，标记 `derived: true`。

因为写入口只有 `apply_ops`（见 ADR 0002），派生边没有机会被写回文件。

## 后果

- 重建索引分两趟：先灌 `block_index`，再算 `refs`，避免跨节点引用因顺序而解析失败。
- Atlas 的"孤儿"判断、Flow 的关联计数可以直接使用这些边。
- 索引可随时删除重建，`references` 会精确复原。
- 索引滞后于文本时（例如文件被外部改动），`references` 也会滞后，需要重开 vault 或手动 reindex 收敛。
