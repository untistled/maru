# 发布与更新

这份文档只描述发布流程，不包含证书、私钥或更新服务器凭据。

## 0.1.0 Beta（当前）

- 包名：`io.github.untistled.maru`；版本：`0.1.0`。
- Windows 10/11 x64：未签名 NSIS，附 SHA-256；接受 SmartScreen 提示。
- Linux：由维护者在 Arch 上构建 AppImage / pacman，自行发布。
- macOS：不发布。
- 更新：手动从 GitHub Releases 下载，不带自动更新。
- 多设备同步暂未开放。
- 代码签名、macOS 公证、Tauri updater 都是后续版本。

## 版本号

发布前同时更新：

- `src-tauri/tauri.conf.json` 的 `version`
- `src-tauri/Cargo.toml` 的 `package.version`
- `package.json` 的 `version`（仅用于仓库内标记，Tauri 以 `tauri.conf.json` 为准）

三者保持一致，例如 `0.1.0` → `0.1.1`。

## 构建入口

```bash
bun install --frozen-lockfile
bun run build
bunx tauri build
```

各平台只构建需要的包：

```bash
# Windows 11
bunx tauri build --bundles nsis

# macOS
bunx tauri build --bundles dmg

# Linux（Arch 维护者）
bunx tauri build --bundles appimage,pacman
```

`pacman` 产物是包含 `PKGBUILD` / `.SRCINFO` 的 `.tar.gz`，可在 Arch 上 `makepkg` 安装或发布到 AUR；需要二进制包时再在 Arch 上生成 `.pkg.tar.zst`。

平台配置：

- `src-tauri/tauri.windows.conf.json`：NSIS、当前用户安装、简体中文 / English、禁止降级。
- `src-tauri/tauri.linux.conf.json`：AppImage + pacman。
- macOS 使用基础配置，产出 `.app` / `.dmg`；0.1.0 Beta 不发布。

构建产物在 `src-tauri/target/release/bundle/`。

## Windows 安装包

- 安装范围：当前用户，不需要管理员权限。
- 默认安装语言跟随系统，内置简体中文和 English。
- `allowDowngrades: false`：新版本可以覆盖旧版本，旧版本不能覆盖新版本。
- 用户 Vault 是用户自己选择的普通文件夹，升级和卸载不会删除 Vault。

安装后冒烟检查：

1. 从开始菜单启动 Maru。
2. 打开 `Documents/maru/example`。
3. 检查 Flow / Atlas、搜索、停泊、文档 peek 和同步设置。
4. 关闭再启动，窗口大小和位置恢复。
5. 卸载后确认 Vault 文件夹仍在。

## 代码签名（后续版本）

### Windows

在 `src-tauri/tauri.windows.conf.json` 的 `bundle.windows` 中配置证书指纹：

```json
{
  "certificateThumbprint": "…",
  "digestAlgorithm": "sha256",
  "timestampUrl": "http://timestamp.digicert.com"
}
```

CI 中先把 PFX 导入证书存储，再把指纹传给构建。不要把 PFX 或密码提交到仓库。

也可以使用 `bundle.windows.signCommand` 接入 Azure Trusted Signing 或其他签名服务。

### macOS

需要 Apple Developer ID 证书和公证：

```bash
export APPLE_CERTIFICATE="base64-p12"
export APPLE_CERTIFICATE_PASSWORD="…"
export APPLE_SIGNING_IDENTITY="Developer ID Application: …"
export APPLE_ID="…"
export APPLE_PASSWORD="app-specific-password"
export APPLE_TEAM_ID="…"
bunx tauri build --bundles dmg
```

### Linux

AppImage / pacman 默认不签名。需要校验时额外发布 SHA-256 校验和，或用 GPG 签名发布产物。

## 自动更新（后续版本）

当前仓库还没有配置更新服务器，因此先保留手动下载安装。接入 Tauri updater 需要以下几步。

### 1. 生成更新签名密钥

```bash
bunx tauri signer generate -w ~/.tauri/maru.key
```

- 公钥写进 `tauri.conf.json` 的 `plugins.updater.pubkey`。
- 私钥和密码只放在 CI secret（`TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）。
- 私钥丢失后，已安装客户端无法验证新版本，只能让用户手动重装。

### 2. 安装插件

```bash
bun add @tauri-apps/plugin-updater
cargo add tauri-plugin-updater --manifest-path src-tauri/Cargo.toml
```

在 `src-tauri/src/lib.rs` 注册：

```rust
.plugin(tauri_plugin_updater::Builder::new().build())
```

在 `src-tauri/capabilities/default.json` 增加：

```json
"updater:default"
```

### 3. 配置更新源

```json
{
  "bundle": {
    "createUpdaterArtifacts": true
  },
  "plugins": {
    "updater": {
      "pubkey": "…",
      "endpoints": ["https://github.com/OWNER/REPO/releases/latest/download/latest.json"]
    }
  }
}
```

更新包里必须包含 `latest.json`，格式大致为：

```json
{
  "version": "0.1.1",
  "notes": "…",
  "pub_date": "2026-12-09T00:00:00Z",
  "platforms": {
    "windows-x86_64": { "signature": "…", "url": "…" },
    "darwin-aarch64": { "signature": "…", "url": "…" },
    "linux-x86_64": { "signature": "…", "url": "…" }
  }
}
```

### 4. 发布

1. 提升版本号并提交。
2. 设置 `TAURI_SIGNING_PRIVATE_KEY` 和密码。
3. 构建各平台安装包，生成 `.sig`。
4. 上传安装包、`.sig` 和 `latest.json` 到同一发布页。
5. 在一台旧版本机器上检查“发现更新 → 下载 → 安装 → 重启 → 版本号变化”。

首次接入更新前，建议先做一次“发布 N → 安装 N → 发布 N+1 → 升级”的完整演练。

## 回滚

- 保留上一个版本的安装包和 `.sig`。
- Windows 默认禁止降级；回滚时先卸载当前版本，再安装旧版本。
- 如果确定需要允许降级，才把 `bundle.windows.allowDowngrades` 改为 `true`。
- 更新失败时不要让用户删除 Vault；Vault 与安装目录分离。

## 发布前检查

- [ ] `bun run format:check`
- [ ] `bunx ng test --watch=false`
- [ ] `cargo fmt --manifest-path src-tauri/Cargo.toml --check`
- [ ] `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
- [ ] `cargo test --manifest-path src-tauri/Cargo.toml`
- [ ] `bun run build`
- [ ] 当前平台安装包构建成功并能启动
- [ ] 用旧 Vault 验证打开、编辑、搜索、停泊、Atlas
- [ ] 用两台设备验证同步目录（见同步验收）
- [ ] 记录版本、构建时间、签名证书指纹（如有）
