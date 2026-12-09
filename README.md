# Maru

一个安静、离线、以图为导航的思考工具。

Maru 想解决的不是“怎么画一张更漂亮的思维导图”，而是：**联想来得太快、线索丢失、深度内容一打开就离开当前语境**。因此它有两个模式：

- **Flow**：聚焦当前思考点，只显示直接邻居；用线索、停泊和原地展开保持心流。
- **Atlas**：全景、检索、整理和知识库操作；所有“整理态”的功能都留在这里，不侵入 Flow。

当前仓库是 **M0–M3 已完成、M4 发布准备中（0.1.0 Beta）**：默认入口是真实 Flow（Tauri 里用 vault 数据），顶部可切到真实 Atlas；静态视觉壳保留在 `?mockup=1`。M1 的 core domain、vault repository、真实 TipTap 编辑器、Flow/线索/停泊/历史都已落地；M2 的 Atlas 第一版和 SQLite FTS5 搜索、M3 的导入/提升/撤销/快照、M4 的 Y.Doc 文本真相与 A1 文件同步都已接；A1 多设备同步在 0.1.0 Beta 中暂未开放。

发布构建、签名、自动更新预留步骤和回滚方式见 [`docs/release.md`](docs/release.md)；大 Vault 基准见 [`docs/performance.md`](docs/performance.md)；无障碍走查清单见 [`docs/accessibility.md`](docs/accessibility.md)。

## 0.1.0 测试版

- 平台：Windows 10/11 x64（未签名 NSIS）；Linux 由维护者在 Arch 上构建 AppImage / pacman。
- 不发布 macOS。
- 手动从 GitHub Releases 下载，不带自动更新。
- 多设备同步暂未开放；代码保留，重新启用与验收见 [`docs/sync-acceptance.md`](docs/sync-acceptance.md)。
- 本地日志最多 5 MB × 5 份，只写本机，不上传。

## 预览

| Flow                                                 | Atlas                                                          |
| ---------------------------------------------------- | -------------------------------------------------------------- |
| ![Flow](design/screenshots/flow.png)                 | ![Atlas](design/screenshots/atlas.png)                         |
| **Document peek**                                    | **Ink theme**                                                  |
| ![Document](design/screenshots/document.png)         | ![Ink](design/screenshots/flow-ink.png)                        |
| **Editor spike**                                     | **200-block self-test**                                        |
| ![Editor spike](design/screenshots/editor-spike.png) | ![Self-test](design/screenshots/editor-spike-selftest.png)     |
| **Canvas spike**                                     | **CPU draw benchmark**                                         |
| ![Canvas spike](design/screenshots/canvas-spike.png) | ![Canvas benchmark](design/screenshots/canvas-spike-bench.png) |

也可以直接打开独立视觉稿：

```bash
# 直接双击 design/mockup/index.html，或：
python3 -m http.server 8080 --directory design/mockup
# http://127.0.0.1:8080/
```

视觉稿支持这些 query 参数：`?screen=atlas`、`?doc=1`、`?theme=ink`、`?still=1`。现在默认入口是真实 Flow；静态视觉壳在 `?mockup=1`，仍然支持这些参数。

## M0 编辑器 spike

```bash
bun run start
# http://127.0.0.1:4200/?spike=editor
```

- 自定义 `block` schema：稳定 ID、`indent`、`collapsed`。
- `Enter` 新建块，`Tab` / `Shift+Tab` 缩进，`Backspace` 合并。
- 工具栏可插入 `((块引))` 和 `[[节点]]` 的内联 atom。
- JSON 保存 / 读取；`?spike=editor&selftest=1` 生成 200 个块并验证唯一 ID 与 JSON round-trip。
- 懒加载：主视觉壳初始包约 159KB，TipTap spike 单独约 410KB chunk。

当时未完成：拖拽、折叠、持久化、把编辑器嵌进 Document peek。现在持久化和 Document peek 已完成；拖拽/折叠仍在待办。中文 IME 已在 Tauri 中手动验证：Enter/Tab/Shift+Tab/Backspace 正常，输入法 composition 不触发外部变化。

## M0 5k canvas spike

```bash
bun run start
# http://127.0.0.1:4200/?spike=canvas
# CPU 基准：?spike=canvas&bench=1
```

- 5,000 个节点、约 7,000 条边；Canvas2D 绘制，选中节点用单个 DOM overlay 卡片。
- 视口裁剪、LOD 标签、拖拽平移、滚轮缩放、点击 hit-test。
- “跑 5 秒平移”做真实 rAF/FPS 基准；`?bench=1` 做同步 CPU 绘制基准。
- Headless Firefox 结果：CPU draw **avg 7.59 ms / p95 11.00 ms / ~132 fps ceiling**（5k/7k，DPR 1）。
- WebKitGTK 手动 5s 基准：**avg 60.0 fps / p95 20ms / DPR 2.0**；min/max 标签已修正（之前把最短帧时间误标成了 min fps）。
- 懒加载：主壳初始包约 160KB，canvas spike chunk 约 17KB。

## M0 Linux 打包

```bash
bunx tauri build --bundles appimage,deb
```

| 产物     | 大小       | 说明                                                      |
| -------- | ---------- | --------------------------------------------------------- |
| AppImage | 101.59 MiB | 自带 WebKitGTK，便携；已在 Wayland 下启动验证 20 秒无报错 |
| deb      | 3.15 MiB   | 依赖系统 WebKitGTK；体积小                                |

- AppImage 大是因为打包了 WebKitGTK；`bundleMediaFramework` 默认就是 `false`，不是 GStreamer 导致的。
- Arch 上建议后续做 PKGBUILD / 原生包，体积会接近 deb；AppImage 作为便携 fallback。
- 字体：M0 继续使用系统 fallback（Noto Serif/Sans CJK + Georgia/system-ui），M4 再决定是否打包 Newsreader/Inter。

## M1 当前进度

- [x] Core types：Node / Block / Edge / Thread / View。
- [x] ULID、fractional order、tombstone。
- [x] Block 树操作：append / indent / outdent / move / delete / path / tree。
- [x] Snapshot undo stack（M1 基础；命令层以后替换）。
- [x] append-only journal + JSONL 序列化。
- [x] Node / graph 序列化与校验。
- [x] 25 个 core 单测。
- [x] Tauri vault repository 基础版：打开/创建 vault、`nodes/*.json`、`graph.json`、原子写、journal、watcher。
- [x] 45 个 Rust 测试（44 通过 + 1 个 ignored 大 Vault 基准；含 FTS5 中文搜索、单一写入口、临时文件过滤、线程恢复、提升事务、反向链接、块级检索、每日快照、相机与节点位置、tombstone、WAL 重放、快照恢复与清理、Y.Doc 二进制读写、同步 outbox/偏移、设备迁移与 checkpoint 压缩）。
- [x] TipTap Node ↔ doc 转换 + 真实编辑器（Vault spike 的 Editor tab）。
- [x] core 27 + import 6 + base64 1 + yjs 5 + export 2 + editor 9 + outline 10 + schema 5 + camera 7 + views 3 + history 4 + capture 2 + workbench 7 + flow 6 + atlas 2 + onboarding 6 + sync 14 + demo 1 + shell 1 = 118 个前端单测。
- [x] Flow 真实数据基础版：nodes/edges、1 跳邻居、聚焦、新想法/子节点。
- [x] 线索 breadcrumb + 同层岔路下拉 + 返回。
- [x] 关联节点创建（`relates` / `opposes` / `answers` / `cites`）。
- [x] 关联溢出布局：上/下各 2 个 + `+N 关联` chip。
- [x] 停泊：parked 节点、Flow 隐藏、停泊 popover、恢复。
- [x] 历史 popover + `Alt+←/→`。
- [x] `Ctrl+K` 搜索跳转 + 面包屑“跳跃”标记。
- [x] 真实 Flow 设为默认入口；`?mockup=1` 保留静态视觉壳。
- [x] Document peek 嵌入真实编辑器（`D` / 双击）。
- [x] 真实 Atlas 第一版：全图、按 kind 聚类、问题/停泊/孤儿/最近筛选、inspector、双击回 Flow。
- [x] Node summary 暴露 `lastTouchedAt`（“最近”镜头按真实触碰时间）。
- [x] SQLite FTS5 搜索：标题 + 块内容、中文 trigram、两字查询 LIKE 回退、索引随写入更新。
- [x] 单一写入口 `apply_ops`：journal-first、原子落盘、watcher 忽略自写与临时文件。
- [x] 线索与最后位置持久化：`graph.threads` 保存带 path 的历史，`.maru/vault.json` 保存 `lastPlace`。
- [x] 块引用索引：`block_index` 与派生 `references` 边；引用不再被误判为孤儿。
- [x] 块提升为节点：块 ID 不变、原处留链接、一次 `apply_ops` 完成。
- [x] 反向链接：文档底部显示引用它的节点，点击跳转。
- [x] 块引用 picker：工具栏或输入 `((`，搜索块并插入引用原子。
- [x] 每日快照：`.maru/backups/YYYY-MM-DD/`，保留 7 天。
- [x] 外部编辑处理：JSON 成为投影后不再做冲突检测；外部内容统一走导入。
- [x] 块拖拽（整棵子树移动）与折叠（点击圆点 / `Mod-.`），折叠只隐藏、块仍在文档里。
- [x] Atlas 相机：滚轮缩放（以光标为中心）、拖拽平移、适合窗口；相机存进 `graph.views`。
- [x] Atlas 自由布局：拖动节点写入 `graph.nodes[id].position`；“重排”回到聚类。
- [x] Atlas 小地图：节点缩略点 + 当前视口框，点击/拖动即可跳转。
- [x] 具名保存视图：保存当前镜头与相机，点击应用，可删除。
- [x] 搜索结果直接跳到块：展开文档、滚动到块并短暂高亮。
- [x] Markdown 导出：嵌套列表 + frontmatter，块引用原样保留。
- [x] 导入 Markdown / JSON：嵌套列表、frontmatter、`((块引))`、块 ID 冲突重映射。
- [x] 全局快速捕捉：`Ctrl+Shift+N`，创建一个孤立想法并聚焦。
- [x] 线索沉淀：把当前线索总结成一句话，显示在线索栏。
- [x] 设置面板：快照列表与恢复、立即备份、清理 tombstone。
- [x] 外部编辑处理：JSON 成为投影后不再做冲突检测；外部内容统一走导入。
- [x] WAL 事务重放：每次写入先落 `.maru/journal/wal.jsonl`（含全文），打开 vault 时重放未提交事务并提示。
- [x] 文本 Y.Doc 化：编辑器绑定 Y.Doc，`.bin` 原子持久化，JSON 变投影；快照/恢复包含 `.bin`。
- [x] 元数据 Y.Doc：边、状态、位置、标签、标题、墓碑进入 `.maru/yjs/meta.bin`，按字段 LWW + 边 OR-Set 收敛。
- [x] A1 文件同步：`.maru/sync` outbox + `<syncDir>/<vaultId>/updates/<deviceId>.log`，5 秒轮询、偏移 ack、设置面板诊断。
- [ ] App settings / 单篇历史 / 应用内快照恢复。
- [x] 命令层撤销：新建 / 停泊 / 提升 / 恢复可 `Ctrl+Z` / `Ctrl+Shift+Z`（编辑器内仍用 TipTap 撤销）。
- [x] 节点 tombstone：删除保留文件，manifest / 搜索 / 视图统一过滤。

Vault spike：

```bash
bunx tauri dev
# 应用里按 Ctrl+Shift+3；或浏览器：
# http://127.0.0.1:4200/?spike=vault
```

- 打开/创建 vault、新建想法、改标题、重新读取、复制 JSON。
- 目录结构：`nodes/*.json` + `graph.json` + `.maru/`（`yjs/` 文本与 meta 文档、`sync/` outbox、`journal/ops.jsonl`；事务全文另存 `wal.jsonl`，提交后清空）。
- watcher 事件会显示在 sidebar 底部，并触发 manifest 刷新。
- 浏览器里会提示“需要 Tauri”，按钮禁用；真实读写只在 Tauri 窗口里工作。

![Vault spike](design/screenshots/vault-spike.png)

## M1 真实编辑器

Vault spike 的 Editor tab 现在就是真实 TipTap 编辑器：

- 标题 = root block；编辑器编辑 root 的 children。
- 扁平的 `indent` 列表 ↔ 域模型的 `parentId` / fractional `order` 双向转换。
- `Enter` 新建块，`Tab` / `Shift+Tab` 缩进，`Backspace` 合并；中文 IME 已手动通过。
- 600ms 防抖自动保存：先写 `.maru/yjs/<id>.bin`，再投影到 `nodes/<id>.json`。
- 块被删除时不是硬删，而是写 `deletedAt` tombstone。
- `inline` 保存 TipTap inline JSON（marks / block refs / node links）；`content` 保存纯文本，供搜索。
- 切换 Editor → JSON 前会先 flush 保存。
- 8 个 Node↔doc 转换测试 + 1 个编辑器装配测试；前端总计 118 tests。

## M1 真实 Flow

```bash
bunx tauri dev
# 应用里按 Ctrl+Shift+4；或：
# http://127.0.0.1:4200/?spike=flow
```

- 用 vault 的 node summaries + `graph.json` 渲染当前节点 + 1 跳邻居。
- 父节点在左、子节点在右、关联节点在上下；点击聚焦，双击打开 Document peek。
- `新想法` 在 `⋯` 里创建一个孤立节点；`Enter` 或节点菜单「新建子节点」创建子节点并写 `expands` 边。
- 节点菜单「新建关联…」可选 `relates` / `opposes` / `answers` / `cites`；`Ctrl+Enter` 用默认 `relates` 快速创建。
- 关联最多显示 4 个（上/下各 2），超出进 `+N 关联` chip；不会再互相覆盖。
- `停泊` / `P`：一行输入生成 parked 节点 + `relates` 边；Flow 自动隐藏 parked 节点；顶部计数 + popover 可查看/恢复。
- 历史：`Alt+←/→` 前进后退；底部线索栏的「历史」可直接跳转。
- `Ctrl+K` 搜索节点并跳转；面包屑会对非 `expands` 跳转显示 `↷`；打开搜索不会关闭当前文档 peek。
- 底部线索：当前路径 breadcrumb + 同层岔路下拉 + 历史 / 沉淀入口 + 返回。
- `D` / 文档按钮打开右侧 peek，嵌入同一个 DocumentEditor；`Esc` 关闭。
- 默认入口就是真实 Flow；`?mockup=1` 打开静态视觉壳。
- 还没做：Atlas 语义缩放/LOD；搜索已能跳到块。

![Real Flow](design/screenshots/flow-real.png)

![Association overflow](design/screenshots/flow-assoc.png)

![Flow search](design/screenshots/flow-search.png)

浏览器里会显示“真实 Flow 需要 Tauri”；也可以打开 `?spike=flow&demo=1` 看 demo 布局。真实数据只在 Tauri 里工作。

## M2 真实 Atlas 第一版

```bash
bunx tauri dev
# 顶部 Flow / Atlas 切换；或：
# http://127.0.0.1:4200/?screen=atlas
# 浏览器 demo：
# http://127.0.0.1:4200/?screen=atlas&demo=1
```

- 用同一份 vault 渲染全图：按 `question` / `thought` / `source` 聚成三块水彩区域。
- Flow / Atlas 是同一个窗口里的两个视图：顶栏切换不重载页面，线索、焦点与文档 peek 保留；`?screen=atlas` 仍可作深链。
- 筛选 chip 可组合：问题（未被 `answers` 回答）、停泊、孤儿（degree = 0）、最近（7 天内 `lastTouchedAt`）。
- 单击选中节点，右下 inspector 显示类型、状态、连接数、最近时间。
- 双击节点 / inspector 的“进入 Flow”→ 回到 Flow，并按 `expands` 边重建面包屑路径（`/?focus=<id>`）。
- 打开的节点卡片宽度随聚类列数自适应；节点多时自动进入紧凑排版。
- 还没做：自由拖拽位置、相机平移/缩放、语义缩放/LOD、小地图、保存视图、Atlas 内搜索。

![Real Atlas](design/screenshots/atlas-real.png)

![Atlas filter and inspector](design/screenshots/atlas-filter.png)

## M2 SQLite FTS5 搜索

```bash
bunx tauri dev
# Flow 里按 Ctrl+K
```

- 索引在 `<vault>/.maru/index.sqlite`，打开 vault 时重建；每次 `apply_ops` 后增量更新。
- 两张 FTS5 表：`node_fts`（标题）和 `block_fts`（块内容，带 node/block id）。
- 中文用 `tokenize = 'trigram'`：3 字及以上走 FTS `MATCH`；两字查询（如“完美”）自动回退到 `LIKE`，避免 trigram 无法匹配。
- `Ctrl+K` 结果现在显示标题、块内容 snippet，并标注来自“块”。
- 结果按节点去重，标题命中优先；当前点击仍跳到节点，块级定位后置。
- 索引只跟随 Maru 自己的写入；外部手改投影文件后，重新打开 vault 才会重建；外部内容入口是导入。
- 44 个 Rust 测试，包含中文标题、块内容、两字查询回退、空结果、同步 outbox/偏移、设备迁移和 checkpoint 压缩。

![Flow FTS search](design/screenshots/flow-search.png)

## 技术栈

- **Angular 22**：standalone、signals、zoneless。
- **Tauri 2**：离线桌面壳，Rust 侧后续接文件、索引和导出。
- **Bun 1.4**：包管理器与脚本运行器；目前 `ng serve` / `ng build` / Vitest 都正常。
- **TipTap（ProseMirror）**：M0 spike 已接入；M1 接真实块外壳、持久化和 Document peek。
- **Yjs**：每个 Node 一个文本 Y.Doc，元数据在 `meta` Y.Doc（`.maru/yjs/`）；JSON 是投影；A1 文件同步（outbox + 每设备追加日志）已接入。
- **SQLite FTS5**：搜索索引位于 `.maru/index.sqlite`；中文使用 trigram，两字查询回退 LIKE。

## 快速开始

```bash
bun install
bunx tauri dev
```

只跑前端：

```bash
bun run start
# http://127.0.0.1:4200
```

构建与检查：

```bash
bun run build
bunx tauri build --debug --no-bundle
bunx ng test --watch=false
cargo test --manifest-path src-tauri/Cargo.toml
```

> 如果未来 Bun 在 Angular/Tauri 的某个原生依赖上出现兼容问题，回退 Node LTS；目前没有遇到。

## 文档

- `docs/PROJECT-OVERVIEW.md` — 产品定位、设计原则与目标形态
- `docs/roadmap.md` — 当前基线、M2 收尾切片与验收标准
- `docs/adr/` — 架构决策记录（vault 目录、单一写入口、派生引用、里程碑命名）

## 目录

```text
src/                      Angular 壳 + M0 视觉交互
src/app/app.html          Flow / Atlas / Document peek 的模板
src/app/maru-mockup.ts    M0 的 DOM 原型（@ts-nocheck，后续会被替换）
src/app/core/             M1 纯 TS 领域层（无 Angular 依赖）
src/app/services/         Angular vault service（Tauri IPC）+ demo vault
src/app/editor/           TipTap block schema、Node↔doc 转换、DocumentEditor
src/app/vault-spike/      Vault IO / 真实编辑器 spike（懒加载）
src/app/flow-real/        真实 Flow + Document peek（懒加载）
src/app/atlas-real/       真实 Atlas：聚类、筛选、inspector（懒加载）
src/app/editor-spike/     TipTap block editor spike（懒加载）
src/app/canvas-spike/     5k 节点 Canvas2D 性能 spike（懒加载）
src-tauri/src/vault.rs    vault 命令、原子写、journal、watcher、SQLite FTS 索引
src/styles.scss           墨纸 · 円 的全局设计 token 与样式
design/mockup/            独立 HTML 视觉稿（设计参考）
design/screenshots/       真实 app 的截图
design/enso-icon.svg      app 图标源文件
src-tauri/                Tauri 2 壳与 Rust 侧
docs/                     产品概览、路线图与 ADR
```

## 已锁定的设计决策

- **Node = 一棵块树的根**：根块是标题，子块是文档；把块提升为 Node 时 ID 不变，已有块引用不断。
- **v1 实时格式**：每个 Node 的文本在 Y.Doc，元数据在 `meta` Y.Doc；JSON 是搜索/导出用的投影；Markdown 做导入导出。
- **编辑器**：TipTap/ProseMirror 做内核，Maru 自写块外壳（拖拽、折叠、缩进线、块引用、提升）。
- **Yjs**：每个 Node 一个文本 Y.Doc + 一个共享 `meta` Y.Doc；JSON 是投影；A1 文件同步已接入。
- **视觉**：墨纸 · 円。暖纸、墨色、发丝线、衬线阅读字体、enso 焦点环、线索珠链、水彩聚类、页边反向链接。
- **主题**：Paper（默认，暖白）/ Ink（暖炭暗色）；不用纯白纯黑，不高饱和，可在引导或设置里切换并保存在本机。

## 里程碑

| 阶段 | 内容                                                                                 |
| ---- | ------------------------------------------------------------------------------------ |
| M0   | Tauri + Angular、视觉壳、TipTap spike、5k canvas spike、中文 IME / 打包验证          |
| M1   | Node/Block 数据层、Flow、TipTap 块编辑器 v1、journal/撤销/自动保存                   |
| M2   | Atlas（第一版已完成）+ FTS5 搜索（已完成）、自由布局、块引用/反向链接、Markdown 导出 |
| M3   | 线索蒸馏、问题视图、全局快速捕捉、导入（均已完成）                                   |
| M4   | Yjs 同步层、设置与备份、窗口外观、首次引导（已完成）、性能、更新、签名、发布         |

## M0 已知限制

- `maru-mockup.ts`、`editor-spike.ts`、`canvas-spike.ts` 是原型，不是最终架构；M1 会拆成 core / renderer / Angular 组件。
- TipTap spike 已覆盖自定义 block、ID、缩进、引用/链接、JSON 存取、200 块自测；拖拽/折叠/中文 IME 手动实测归入 M1。
- Canvas spike 已覆盖 5k/7k 的 Canvas2D 绘制、裁剪、LOD、平移缩放和 CPU 基准；WebKitGTK 手动 5s：avg 60.0 fps / p95 20ms / DPR2。
- Linux 打包已通过：AppImage 101.59 MiB、deb 3.15 MiB；AppImage 启动验证通过。Arch 原生包（PKGBUILD）留到 M4。
- Tauri vault repository 基础版已接：node JSON / graph.json / journal / watcher；还没接 app settings、冲突提示、journal snapshots 和单篇历史。
- TipTap 已接进 Vault spike 的真实编辑器和 Flow 的 Document peek；拖拽/折叠/引用 picker 还未完成。
- Flow 真实数据基础版已接：1 跳邻居、聚焦、新想法/子节点、四种关联类型、停泊、breadcrumb、同层下拉、历史、Ctrl+K 搜索跳转。
- SQLite FTS5 搜索已接：标题 + 块内容、中文 trigram、两字 LIKE 回退；索引随 `apply_ops` 增量更新，外部改动需重开 vault 或手动 reindex。
- 默认入口是真实 Flow；`?mockup=1` 保留静态视觉壳。
- 真实 Atlas 第一版已接：全图、kind 聚类、四种筛选、inspector、双击回 Flow；相机/自由布局/小地图/保存视图未完成。
- 搜索结果目前跳到节点，块级定位未完成。
- 还没有 app settings、冲突提示、journal snapshots。
- 父/子节点数量暂无上限：列内超过约 6–8 个会变拥挤，已归入“外观优化阶段”，不阻塞主线。
- 中文 IME 已在 Tauri 手动通过；字体 M0 保持系统 fallback。
- 搜索、同步、移动端都不在 M0。

## 许可证

- 代码：**AGPL-3.0-only**，见 [`LICENSE`](LICENSE)。
- 文档与截图：**CC BY 4.0**，见 [`LICENSE-DOCS`](LICENSE-DOCS)。
- 名称与 logo：见 [`TRADEMARKS.md`](TRADEMARKS.md)。
- 版权：`Copyright (C) 2026 untistled`。
- 贡献：DCO，见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。
- AGPL 允许商业使用，但衍生作品和网络服务必须按 AGPL 开源。
