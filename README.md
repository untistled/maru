# Maru

> 一个安静、离线、以图为导航的思考工具。

Maru 帮你把零散的念头连成一条可以回看的线索。它不要求先建目录、先分类：从一个问题开始，沿着父节点、子节点和关联继续想；暂时不追的岔路先停泊，之后再回来。

- **本地优先**：Vault 是你自己文件夹里的普通数据，不经过云端。
- **离线可用**：没有账号、没有 AI、没有遥测。
- **两个视图**：Flow 用来保持心流，Atlas 用来回看和整理。

| Flow                                      | Atlas                                       |
| ----------------------------------------- | ------------------------------------------- |
| ![Flow](design/screenshots/flow-real.png) | ![Atlas](design/screenshots/atlas-real.png) |

| 文档 peek                                    | 墨色主题                                |
| -------------------------------------------- | --------------------------------------- |
| ![Document](design/screenshots/document.png) | ![Ink](design/screenshots/flow-ink.png) |

## 为什么是 Maru

大多数笔记工具先让你建文件夹、打标签、选模板。Maru 反过来：先让联想发生，结构事后再长出来。

- **Flow**：只显示当前节点和它的直接邻居，减少“全图”带来的分心。
- **停泊**：想到但暂时不追的念头，先放在停泊区，不打断当前线索。
- **文档 peek**：在 Flow 里直接展开当前节点的文档，不离开当前语境。
- **Atlas**：需要回看、搜索和整理时，再切到全景。

“待办”在 Maru 里不是任务列表，而是 **停泊**：一个暂时不追的念头，可以随时恢复。

## 两个视图

### Flow

当前节点在中间，父节点在左，子节点在右，关联节点在上下。

- 点击邻居节点继续沿着线索走。
- 双击节点，或按 `D`，打开右侧文档 peek。
- 父/子节点很多时，各自在固定行高的列里滚动，不会把卡片压扁。
- 节点右上角的 `⋯`（或右键）打开节点菜单：打开文档、导出 Markdown、新建子节点、新建关联、停泊、复制块引用、在 Flow 中定位、删除。
- 底部“线索”栏显示路径、同层岔路、历史和沉淀。
- 停泊的节点不会出现在 Flow 里，但会出现在顶部停泊计数和 Atlas 中。

### Atlas

Atlas 显示整个 Vault。节点按类型聚在一起，适合回看、搜索和整理。

- 缩放、平移、适合窗口。
- 按问题、停泊、孤儿、最近筛选。
- 保存常用视图。
- 密集的聚类显示 `+N`，点开查看完整列表。
- 单击节点选中，双击回到 Flow；右键或 `⋯` 打开节点菜单。

## 安装

### Windows 10/11（Beta）

1. 打开 [GitHub Releases](https://github.com/untistled/maru/releases)。
2. 下载 `Maru_0.1.0_x64-setup.exe` 和 `SHA256SUMS`。
3. 安装包是当前用户安装，不需要管理员权限。
4. 核对 SHA-256；安装包尚未签名，SmartScreen 可能提示“未知发布者”。

### Linux（Beta）

Linux 版本由维护者在 Arch 上构建，发布在同一个 GitHub Releases 页面：

- **AppImage**：直接运行；如果系统没有 FUSE：

  ```bash
  ./Maru_0.1.0_amd64.AppImage --appimage-extract-and-run
  ```

- **pacman**：使用 Release 里的 `PKGBUILD` / `.SRCINFO`，在 Arch 上 `makepkg -si`，或等待 AUR 收录。

### macOS

0.1.0 Beta **不发布 macOS**。等签名和公证准备好后再提供。

### 从源码构建

需要 Bun、Rust 和 Tauri 的系统依赖：

```bash
bun install
bunx tauri dev      # 开发模式
bunx tauri build    # 当前平台安装包
```

Linux 构建细节和依赖见 [`docs/release.md`](docs/release.md)。

## 第一次打开

1. 选择 **打开 Vault** 或 **创建 Vault**；Vault 就是一个普通文件夹。
2. 第一次使用可以点 **使用引导**，里面有视图、快捷键、Vault 与备份、主题。
3. 引导里可以选 **试用示例 Vault**：选择一个空文件夹，Maru 会生成一组示例节点。
4. 主题可以选 **纸** 或 **墨**，之后在设置里随时切换。
5. 引导可以在欢迎页或设置的“外观与引导”里重新打开。

## 常用操作

### 创建

- `Enter`：在当前节点下新建子节点。
- `Ctrl + Enter`：用默认 `relates` 新建关联。
- 节点菜单 → **新建子节点** / **新建关联…**：可以选关联、反对、回答、引用。
- 顶部 `⋯` → **新想法**：创建一个暂时不连接的节点。

### 停泊

- 按 `P`，或点顶部的 **停泊**：输入一句念头，生成一个停泊节点。
- 停泊节点不会出现在 Flow；在顶部停泊区可以查看和恢复。
- 节点菜单里也可以停泊/恢复。

### 文档

- 双击节点或按 `D` 打开右侧文档 peek。
- 编辑器支持块、缩进和 `((块引))`。
- 可以把光标所在的块提升为节点；块 ID 不变，已有引用继续有效。
- 文档里的块引用会出现在反向链接里。

### 搜索与历史

- `Ctrl + K`：在 Flow 和 Atlas 中搜索节点与块。
- `Alt + ←/→`：沿线索前进/后退。
- 底部“线索”栏：历史、沉淀、同层岔路、返回。

### 导入导出

- 顶部 `⋯` → **导入 Markdown / JSON**。
- 节点菜单 → **导出 Markdown**。

## 快捷键

| 操作          | 快捷键                                           |
| ------------- | ------------------------------------------------ |
| 新建子节点    | `Enter`                                          |
| 新建关联      | `Ctrl + Enter`                                   |
| 停泊          | `P`                                              |
| 打开/关闭文档 | `D`                                              |
| 搜索          | `Ctrl + K`                                       |
| 快速捕捉      | `Ctrl + Shift + N`                               |
| 线索前进/后退 | `Alt + ←` / `Alt + →`                            |
| 撤销/重做     | `Ctrl + Z` / `Ctrl + Shift + Z`（或 `Ctrl + Y`） |
| 节点菜单      | `Shift + F10` 或菜单键                           |
| 关闭浮层      | `Esc`                                            |

编辑器里 `Enter` 新建块，`Tab` / `Shift + Tab` 调整缩进，`Backspace` 合并块。

## 数据、备份与隐私

### Vault 里有什么

Vault 是一个普通文件夹：

```text
my-vault/
  nodes/*.json     # 每个节点和文档
  graph.json       # 稳定的图结构
  .maru/           # 索引、日志、快照、同步状态
```

`.maru/` 由 Maru 管理，不需要手动编辑。想备份时，直接复制整个 Vault 文件夹即可。

### 备份与恢复

- 每天第一次打开 Vault 会自动生成一份快照。
- 设置 → 备份：可以立即备份、恢复某一天的快照。
- 删除是 tombstone，可以撤销；设置里的“清理已删除节点”会清理 7 天前的墓碑。

### 日志

- 设置 → 诊断 → **打开日志文件夹**。
- 日志只在本机，最多 5 MB × 5 份，不会上传。
- 报问题时请附上 Maru 版本、系统版本、复现步骤和相关日志。

### 同步

0.1.0 Beta **暂未开放多设备同步**。代码保留，后续版本重新接入。

在同步恢复之前：

- 不要把同一个 Vault 同时放进 Dropbox / iCloud / Syncthing 里给多台设备使用。
- 需要跨设备时，用复制整个 Vault 文件夹或手动备份的方式。
- 同步日志是明文的；未来接入同步时，云盘提供商可以看到文件内容。

### 隐私

- 没有账号、云服务、AI 或遥测。
- 只有你主动打开的外部链接会离开本机。
- 日志和 Vault 都在你自己的磁盘上。

## 已知限制（0.1.0 Beta）

- Windows 安装包未签名，可能出现 SmartScreen 提示。
- 没有自动更新；请手动从 GitHub Releases 下载新版本。
- 不发布 macOS。
- 多设备同步暂未开放。
- 附件只有底层传输，没有附件界面。
- 屏幕阅读器人工走查仍在进行；自动无障碍检查和键盘路径已通过。
- 10,000 节点的全量重建索引约 40 秒；这是维护动作，不在启动路径。
- 没有移动端。

## 参与

- 问题与建议：[GitHub Issues](https://github.com/untistled/maru/issues)
- 发布说明：[`docs/release-notes`](docs/release-notes)
- 贡献指南：[`CONTRIBUTING.md`](CONTRIBUTING.md)（DCO）
- 性能基线：[`docs/performance.md`](docs/performance.md)
- 无障碍清单：[`docs/accessibility.md`](docs/accessibility.md)
- 同步验收（后续）：[`docs/sync-acceptance.md`](docs/sync-acceptance.md)

## 许可证

- 代码：**AGPL-3.0-only**，见 [`LICENSE`](LICENSE)。
- 文档与截图：**CC BY 4.0**，见 [`LICENSE-DOCS`](LICENSE-DOCS)。
- 名称与 logo：见 [`TRADEMARKS.md`](TRADEMARKS.md)。
- 版权：`Copyright (C) 2026 untistled`。

AGPL 允许商业使用，但衍生作品和网络服务必须按 AGPL 开源。Maru 不额外提供商业许可。
