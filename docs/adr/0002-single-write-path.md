# 0002 · 单一写入口，journal 先于落盘

- 状态：已接受（M2 已实施）
- 影响面：`src-tauri/src/vault.rs`、`src/app/services/vault.service.ts`

## 背景

原型有三个写命令（`write_node` / `write_graph` / `append_journal`），一次"新建子节点"要连调三次，前端再各自 `refresh()`。由此产生三个问题：

1. 每次自动保存触发多次全量 manifest 读取（读所有 node 文件 + 整个 journal）。
2. journal 是事后记账：文件已改、journal 未记的崩溃窗口真实存在。
3. 写入没有串行化，自动保存与停泊可以交错。

## 决策

只保留一个写命令：

```rust
apply_ops(ops: Vec<Op>) -> ApplyResult
```

单次调用内的顺序固定为：取写锁 → 追加 `tx` 记录并 `fsync` → 逐项原子落盘 → 追加 `tx.commit` → 更新索引 → 返回 summaries 与最新 graph。

同时删除旧的三个写命令。没有别的入口，就不存在绕过去写的情况。

## 后果

- 前端不再在写入后 `refresh()`，直接用返回值 patch signal。
- watcher 只负责外部改动；自己的写入在 1 秒窗口内被忽略，且临时文件（`.tmpXXXXXX`）必须先被过滤。
- `graph.json` 仍是整文件重写，作为已知债务记录；超过 500KB 时再引入 journal 折叠快照。
- 崩溃恢复（重放未提交 `tx`）在 M3 补齐，M2 阶段至少保证"未提交事务可被发现"。
