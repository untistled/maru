# 0001 · vault 元数据目录用 `.maru/`

- 状态：已接受（2026-12）
- 影响面：`src-tauri/src/vault.rs`、`.gitignore`、README、docs

## 背景

概览的架构图写作 `.mar/`，数据目录一节写作 `.maru/`，原型实现统一用 `.mar/`。两套写法并存会让备份脚本、迁移工具和文档互相打架。

## 决策

vault 内部元数据目录统一为 **`.maru/`**：

```text
<vault>/
├─ nodes/*.json
├─ graph.json
├─ attachments/
└─ .maru/
   ├─ vault.json
   ├─ journal/ops.jsonl
   ├─ index.sqlite
   └─ backups/
```

改名发生在任何真实用户 vault 出现之前，因此不需要迁移器。

## 后果

- Rust 侧 6 处常量与目录创建、watcher 过滤、测试断言同步更新。
- 用户可见的只有一个隐藏目录，`.maru/` 与产品名一致。
- `.gitignore` 忽略 `.maru/`：vault 放在仓库里也不会误提交用户的想法。
