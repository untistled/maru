# 0012 · 文本真相迁到每个 Node 的 Y.Doc

- 状态：已接受（M4 / A1 P0）
- 影响面：`editor/`、`vault.service.ts`、`vault.rs`、快照与撤销

## 背景

A1 需要真正的并发合并，JSON 文件不能作为并发编辑的真相。Yjs 是唯一能同时满足离线、合并和块级编辑的方案。

## 决策

- 每个 Node 一个 Y.Doc，持久化在 `.maru/yjs/<id>.bin`（原子写）。
- `nodes/*.json` 降级为**投影**：搜索、导出、反向链接、调试继续用它，但它不再接受文本编辑。
- 编辑器用 TipTap Collaboration（`@tiptap/y-tiptap`）绑定 Y.Doc；`y-prosemirror` 只用于把初始块树灌进 Y.Doc。
- 自动保存：先写 `.bin`，再 debounce 投影 JSON（走现有 `apply_ops` / WAL）。
- 旧 vault 不迁移：第一次打开某个节点时，如果没有 `.bin`，就地用 `nodeToDoc` 播种。没有发布用户，所以不需要迁移工具。
- 快照、恢复、清理都包含 `.maru/yjs`；tombstone 清理同时删除对应的 `.bin`。
- 命令撤销新增 `writeYjs` op，提升的撤销/重做能恢复 `.bin`。
- 外部编辑 `nodes/*.json` 不再被检测为冲突；外部内容入口是导入。
- 提升在 P0 里重建两个 `.bin`（整篇替换），并发提升的 CRDT 语义留到 A1 的同步阶段。

## 后果

- `nodes/*.json` 可以删除后由 Y.Doc 重建；索引仍然是派生数据。
- P0 时标题还在 JSON 里；P1 已把标题、状态、标签、墓碑和边迁入 `meta` Y.Doc（见 ADR 0013）。
- 每次自动保存写两次（`.bin` + 投影），WAL 只保护投影；`.bin` 丢失最多损失一个 debounce。
- 提升的 P0 实现不适合并发；进入同步阶段后必须改成"源文档 tombstone + 新文档插入"的 CRDT 操作。
