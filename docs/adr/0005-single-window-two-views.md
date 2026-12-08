# 0005 · Flow 与 Atlas 是同一个窗口里的两个视图

- 状态：已接受（M2 已实施）
- 影响面：`src/app/workbench/`、`app.html`、`flow-real`、`atlas-real`

## 背景

原型的 Flow 与 Atlas 是两个独立的页面加载：`<a href="?screen=atlas">` 与 `window.location.assign()`。后果是切换视图会丢掉当前线索、焦点和文档 peek，并且每次都要重新读取整个 vault。

## 决策

- 新增 `WorkbenchStore`，持有 `mode`、`focusId`、`path`、`history`、`docOpen`。
- Flow 与 Atlas 同时挂载，用 `.view-hidden`（`display: none`）切换，不用 `@if`，避免销毁编辑器实例。
- 顶栏的 Flow / Atlas 入口改为组件内切换；URL 通过 `history.replaceState` 同步，不再导航。
- `?screen=atlas`、`?focus=`、`?demo=` 等参数继续作为深链入口。
- 节点查找与度数改为在 store 里各算一次（`nodeMap`、`degreeMap`），替代原先的逐节点 `find`/全边扫描。

## 后果

- 切换视图不再重载 webview，线索与 peek 状态保留。
- 两个视图共享同一份 `VaultService.manifest`，只保留一次启动拉取（由 Flow 触发）。
- 隐藏的视图仍然挂载并参与变更检测，但计算基于 signal，成本可忽略。
- 若将来需要第三个视图（例如全局捕捉），应继续扩展 store，而不是新增页面。
