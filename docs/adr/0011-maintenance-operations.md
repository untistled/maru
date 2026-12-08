# 0011 · 快照恢复与 tombstone 清理是维护操作，不是事务

- 状态：已接受（M4）
- 影响面：`src-tauri/src/vault.rs`、`src/app/settings/`、`src/app/services/vault.service.ts`

## 背景

每日快照只解决"有备份"，还需要能真的恢复；tombstone 让撤销可靠，但文件会一直累积。两者都直接改动整个 vault，和 `apply_ops` 的"单事务、WAL 可重放"模型不同。

## 决策

### 恢复

- `restore_snapshot(date)` 先从当前 vault 复制出一份 `restore-<timestamp>/` 安全副本，再清空 `nodes/*.json`、覆盖 `graph.json`、复制快照节点，最后重建索引。
- 安全副本命名为 `restore-*`，不会被当成日常快照列出。
- 不做 WAL：恢复是用户显式触发的维护动作，重跑一次即可，且安全副本就是回退路径。
- 写一条 `maintenance.restore` 审计记录。

### 清理

- `purge_deleted(older_than_days)` 只删超过 N 天（默认 7）的 tombstone 文件，同时移除 `graph.nodes` 元数据和相关边，然后重建索引。
- 保留 7 天是为了让撤销历史和"刚删错了"还有余地；清理由用户二次确认触发。
- 写一条 `maintenance.purge` 审计记录。

## 后果

- 恢复会丢弃恢复点之后的所有修改，但 `restore-*` 目录保留现场。
- 清理之后，指向这些节点的撤销栈条目会失效；前端在清理成功后清空命令历史。
- 维护操作不做事务；它们失败时最多留下部分文件，但安全副本 + 幂等重跑可控。
- 设置面板是唯一入口，避免把危险操作放进日常 Flow。
