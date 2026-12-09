# Maru 路线图

本文是 `docs/PROJECT-OVERVIEW.md` 的执行版：概览描述目标形态，这里记录当前状态、下一步切片和验收标准。

里程碑沿用 M0–M4（见 README），与概览"四个阶段"的对应关系：

| 概览                    | 里程碑       | 状态      |
| ----------------------- | ------------ | --------- |
| 第一阶段 · 地基         | M0           | 已完成    |
| 第二阶段 · 思考核心     | M1           | 已完成    |
| 第三阶段 · 全景与知识库 | M2 + M3 前半 | 已完成    |
| 第四阶段 · 迁移与打磨   | M3 后半 + M4 | M4 进行中 |

## 当前基线

- Angular 22.3 / TypeScript 6.0 / Tauri 2.13 / TipTap 3.35 / Bun 1.4 / Rust edition 2024。
- 前端 118 个单测（core 27 + import 6 + base64 1 + yjs 5 + export 2 + 编辑器 9 + outline 10 + schema 5 + camera 7 + views 3 + history 4 + capture 2 + workbench 7 + flow 6 + atlas 2 + onboarding 6 + sync 14 + demo 1 + 壳 1），Rust 45 个（44 通过 + 1 个 ignored 基准；含 FTS5 中文、单一写入口、临时文件过滤、线程恢复、提升事务、反向链接、块级检索、每日快照、相机与节点位置、tombstone、WAL 重放、快照恢复与清理、Y.Doc 二进制读写、同步 outbox/偏移、设备迁移与 checkpoint 压缩）。
- 真实 Flow、真实 Atlas、Document peek、停泊、线索、历史、Ctrl+K 搜索均已接线。
- vault 目录：`nodes/*.json` + `graph.json` + `.maru/`（yjs、sync、journal、index.sqlite、backups、vault.json）。

## M2 收尾切片

顺序是强制的：A → B → C → D → E。G 可并行，但不要排在 B 之前。

### A · 基线

- 全新 git 历史（不带原型历史）；`strict` + `strictTemplates` 开启。
- `.mar/` → `.maru/` 全量改名；Rust crate 改名 `maru` / `maru_lib`。
- `docs/` 与 ADR；CI 三件套（前端、Rust、Tauri debug build）。

**验收**：`bun run build`、`bunx ng test --watch=false`（33 绿）、`cargo test`（6 绿）、`bunx tauri dev` 可开真实 Flow。

### B · 单一写入口（已完成）

- Rust 用 `apply_ops(ops[])` 取代 `write_node` / `write_graph` / `append_journal` 三个写命令。
- 一次调用：取写锁 → journal 记 `tx` 并 fsync → 原子落盘 → 记 `tx.commit` → 更新索引 → 返回 summaries + graph。
- 前端 `VaultService.apply()` 用返回值 patch signal，写入后不再 `refresh()`。
- 修 watcher：`is_internal` 覆盖 `.tmpXXXXXX` 与 `.maru`；加 `recent_writes` 自写忽略窗口。
- `manifest_at` 默认不带 journal；`read_journal_tail` 从文件尾部反向读。

**验收**：一次"新建子节点" = 1 次 `apply_ops`、0 次 `manifest_at`；连续输入 30 秒不触发全量重扫；新增 Rust 测试覆盖临时文件过滤与未提交事务。

### C · 合并模式壳（已完成）

- `WorkbenchStore` 持有 `mode` / `focusId` / `path` / `history` / `docOpen`。
- Flow 与 Atlas 同时挂载、`display:none` 切换，不再 `window.location.assign`。
- URL 只作深链，切换用 `history.replaceState`。
- 前端补 `nodeMap` / `degreeMap` / `childrenByParent`，修掉 Atlas 的 O(n·e)。

**验收**：连切 20 次无重载、线索与 peek 不丢、冷启动深链可用。

### D · 线索持久化（已完成）

- `ThreadStep` 增加可选 `path`；焦点变化防抖写入 `graph.threads`。
- `.maru/vault.json` 记录 `lastPlace`，启动时恢复焦点与路径。

**验收**：退出重开停在原节点与原路径，`Alt+←` 可回退；强杀进程后 `lastPlace` 一致。

### E · 引用索引（已完成）

- 索引库新增 `block_index(block_id, node_id)` 与 `refs(from_node, to_node, block_id)`。
- `manifest_at` 注入派生 `references` 边（`derived: true`），不写回文件。
- 重建索引分两趟：先灌 `block_index`，再算 refs。

**验收**：引用块后目标节点不再是孤儿；删除引用后恢复；重开 vault 结果一致。

### G · M2 功能补齐（已完成）

| 项            | 状态   | 验收                                              |
| ------------- | ------ | ------------------------------------------------- |
| 拖拽 / 折叠   | 已完成 | 整棵子树移动；折叠只隐藏、不丢数据                |
| 搜索落块      | 已完成 | 命中后打开文档、滚动到块并短暂高亮                |
| Markdown 导出 | 已完成 | 嵌套列表 + frontmatter，块引用原样保留            |
| demo 防漂移   | 已完成 | demo vault 满足边端点存在、id 合法、kind 在枚举内 |

## M3

1. **提升为节点**（已完成）：一次 `apply_ops` 完成"写新 node + 源节点移除子树并留链接 + expands 边"，块 ID 不变。
2. 反向链接面板与引用 picker（已完成）。
3. journal 快照与崩溃恢复（已完成）：每日快照、WAL 事务重放；JSON 成为投影后不再做外部编辑冲突检测。
4. 命令层 undo 取代 snapshot undo（已完成，新建/停泊/提升/恢复可撤销）。
5. Atlas 相机、位置记忆、自由布局、小地图、具名保存视图（均已完成）。
6. 线索沉淀、问题视图（Atlas 问题镜头）、全局快速捕捉、Markdown / JSON 导入（均已完成）。

## M4

1. **Yjs 同步层**：
   - P0（已完成）：每个 Node 一个文本 Y.Doc，JSON 变投影。
   - P1（已完成）：`meta` Y.Doc（边/状态/位置/标签/标题/墓碑）、本地 outbox、`<syncDir>/<vaultId>/updates/<deviceId>.log`、5 秒轮询、增量投影、双设备收敛测试。
   - P2（已完成）：outbox/共享日志 checkpoint 压缩与代次切换、替换快照定序、恢复/清理后 outbox 重置、空设备加入、附件 blob 传输、混合逻辑时钟；并发提升采用“最新替换快照胜出”的 LWW 收敛，不是块级移动 CRDT。
   - 0.1.0 测试版：多设备同步暂不开放，UI 与后台轮询默认关闭；代码保留，重新启用与验收见 `docs/sync-acceptance.md`。
2. 设置与备份（已完成）：快照列表 / 恢复、立即备份、tombstone 清理；同步诊断已接入设置面板。
3. **外观与窗口修饰（已完成）**：系统原生标题栏偏空，改为 Maru 自定义窗口 chrome，并按简洁原则收口布局。
   - 已完成：Windows/Linux `decorations: false`，topbar 兼作标题栏；拖拽区、双击最大化、最小化/最大化/关闭；macOS 保留原生 chrome。
   - 已完成：Flow 顶栏只保留高频动作；节点动作收进 NodeActionMenu，历史/沉淀移到线索栏，`⋯` 只放新想法/导入/切换 Vault。
   - 已完成：上下文标题保留到 900px；Atlas minimap 移到右下、缩小并默认淡出，不再压住卡片。
   - 已完成：Atlas 左下“视图”和“筛选”合并为单条 dock；视图列表收进弹出菜单。
   - 已完成：窗口大小/位置保存在本地，恢复时校验是否仍在可用显示器内。
   - 已完成：设置里的原生标题栏回退开关；切换失败自动回退；窗口按钮/菜单的 focus ring 与 aria 标签。
   - 发布 QA 待做：Windows Snap / 阴影 / 高 DPI、Linux WM、macOS 红绿灯实机验收。
   - 简洁原则见 `docs/adr/0014-window-chrome-and-layout-simplicity.md`。
4. **复杂图与全局壳（已完成）**：复杂思考场景下的浏览、检索和节点动作一致性。
   - 已完成：全局搜索提到 App 级，Flow / Atlas 都能 `Ctrl+K`；Atlas 增加停泊入口。
   - 已完成：Flow 父母/子节点改为固定行高的可滚动列，滚动时边跟随；关联仍保留 4 + overflow。
   - 已完成：Atlas dense cluster 超过阈值显示 `+N` 卡，点击打开该 cluster 的完整列表。
   - 已完成：共享 NodeActionMenu（hover `⋯` + 右键）：打开文档、导出 Markdown、新建子节点、新建关联、停泊/恢复、复制引用、定位、删除。
   - 已完成：Flow/Atlas 顶栏统一为停泊、搜索、更多、设置、窗口；节点专属动作移出顶栏。
   - 已完成：NodeActionMenu 的 Shift+F10 / ContextMenu 键盘入口与 Escape 关闭。
   - 已完成：Atlas 自由位置卡片碰撞避让（拖动中的卡片不强制移动）。
   - 已完成：Flow/Atlas Lighthouse Accessibility 1.0；对比度、焦点、菜单焦点和键盘路径已修。
   - 发布 QA 待做：NVDA / VoiceOver 真机走查。
5. **发布准备（进行中）**：打包签名、自动更新、引导、性能与无障碍、reduced motion。
   - 已完成：Windows NSIS 本地 release 构建（当前用户安装、中英双语、禁止降级）；Linux 由维护者在 Arch 上构建；发布与回滚流程见 `docs/release.md`。
   - 0.1.0 测试版范围：Windows 10/11 x64 未签名 NSIS + Linux AppImage / pacman；不发布 macOS；手动从 GitHub Releases 下载，不带自动更新。
   - 待做：Windows / macOS 代码签名与公证；Tauri updater 的密钥、更新源和升级演练。
   - 已完成：首次引导（两视图、快捷键、Vault 与备份、主题、示例 Vault）、设置里的主题与引导入口、`prefers-reduced-motion`。
   - 已完成：包名 `io.github.untistled.maru`，代码 AGPL-3.0-only，文档与截图 CC BY 4.0。
   - 已完成：5,000 / 10,000 节点大 Vault 基准（`docs/performance.md`），启动、搜索、写回都在阈值内。
   - 发布 QA 待做：NVDA / VoiceOver 真机走查，清单见 `docs/accessibility.md`。

## 不变量

- 文件是真相，索引是派生数据。
- 只有一个写入入口；派生边（`references`）永不落盘。
- `node.id === root block.id`；提升块时块 ID 不变。
- 删除是 tombstone；停泊可恢复。
- Flow 不出现整理态 UI。
