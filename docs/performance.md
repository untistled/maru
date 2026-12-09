# 性能基线

这是发布前的可重复基线，不追求绝对数字，只用来发现数量级回归。

## 运行方式

```bash
# 默认 5,000 个节点
cargo test --release --manifest-path src-tauri/Cargo.toml benchmarks_a_large_vault -- --ignored --nocapture

# 指定规模
MARU_BENCH_NODES=10000 cargo test --release --manifest-path src-tauri/Cargo.toml benchmarks_a_large_vault -- --ignored --nocapture
```

基准在临时目录里创建真实 Vault，包含节点文件、块、`expands` 边、一条块引用、journal 和 SQLite 索引；结束后删除。

## 基线：5,000 节点

环境：Windows 11、release 构建、本地 SSD。

| 项目                                                          |   结果 |
| ------------------------------------------------------------- | -----: |
| 批量写入 5,000 节点（100 个一批，含 journal / graph / index） | 47.6 s |
| 打开清单 `manifest_at`                                        | 598 ms |
| `list_nodes_at`                                               | 531 ms |
| `list_node_ids_at`                                            | 6.5 ms |
| 全量重建索引 `rebuild_index_at`                               |  8.1 s |
| 标题搜索（20 条）                                             | 5.8 ms |
| 块内容搜索（20 条）                                           | 5.2 ms |
| 反向链接                                                      | 3.4 ms |
| 单节点编辑（projection 写回）                                 |  23 ms |

## 基线：10,000 节点

环境同上。

| 项目                               |    结果 |
| ---------------------------------- | ------: |
| 批量写入 10,000 节点（100 个一批） | 122.8 s |
| 打开清单 `manifest_at`             |  1.12 s |
| `list_nodes_at`                    |  1.03 s |
| `list_node_ids_at`                 | 12.7 ms |
| 全量重建索引 `rebuild_index_at`    |  39.5 s |
| 标题搜索（20 条）                  |  9.4 ms |
| 块内容搜索（20 条）                |  9.5 ms |
| 反向链接                           |  4.4 ms |
| 单节点编辑（projection 写回）      | 31.7 ms |

## 解读

- 启动路径（清单 + 摘要）5,000 节点约 0.6 s，10,000 节点约 1.1 s，仍是亚秒级到一秒级。
- 搜索随规模增长很慢；10,000 节点仍在 10 ms 左右，FTS5 trigram 索引工作正常。
- 单节点编辑 10,000 节点约 32 ms，低于一次输入的感知阈值。
- 全量重建索引是维护动作，不是启动路径；39.5 s 对 10,000 节点可以接受，但不应在普通同步/启动时触发。
- 批量写入 47.6 s / 122.8 s 是“一次性导入几千个节点”的极端场景，不代表日常使用。
- `list_nodes_at` 是启动清单的主要成本（读全部节点文件）；`list_node_ids_at` 只读文件名，10,000 节点仅 13 ms。

## UI 侧

- Flow 只渲染当前节点的一跳邻居，节点数与全库规模无关。
- Atlas 的 grid 卡片按类型最多 9 张 + 1 张 `+N` 溢出卡；只有用户手动定位过的 free 卡片会逐张渲染。
- Angular 生产包（含引导）：初始 raw 约 807 kB，估算传输约 211 kB；Flow、Atlas、编辑器 spike 等按需 chunk。
- `prefers-reduced-motion: reduce` 下关闭过渡、动画和 enso 绘制。

## 回归门槛

在 10,000 节点规模下，如果出现以下情况就值得排查：

- `manifest_at` 超过 1.5 s；
- 单节点编辑超过 100 ms；
- 搜索超过 50 ms；
- 全量重建索引超过 60 s；
- Atlas 初始渲染出现明显掉帧或 DOM 节点数随全库线性增长。

## 待补

- 两台真实设备同步后的 outbox 批量写入与 checkpoint 压缩回归。
- NVDA / VoiceOver 真机走查，见 [`docs/accessibility.md`](accessibility.md)。
