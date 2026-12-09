# Contributing to Maru

Maru is licensed under **AGPL-3.0-only**. By contributing, you agree that your
contribution is licensed under the same terms.

## Developer Certificate of Origin

Every commit must be signed off:

```bash
git commit -s -m "fix: ..."
```

The sign-off certifies the [Developer Certificate of Origin 1.1](https://developercertificate.org/):

```text
By making a contribution to this project, I certify that:

(a) The contribution was created in whole or in part by me and I have the right
    to submit it under the open source license indicated in the file; or

(b) The contribution is based upon previous work that, to the best of my
    knowledge, is covered under an appropriate open source license and I have
    the right under that license to submit that work with modifications,
    whether created in whole or in part by me, under the same open source
    license; or

(c) The contribution was provided directly to me by some other person who
    certified (a), (b) or (c) and I have not modified it.

(d) I understand and agree that this project and the contribution are public
    and that a record of the contribution is maintained indefinitely and may be
    redistributed consistent with this project or the open source license(s)
    involved.
```

The project may introduce a Contributor License Agreement before accepting
external contributions in the future. This file will be updated first.

## Before opening a pull request

```bash
bun run format:check
bunx ng test --watch=false
bun run build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

Keep the local-first constraints: no accounts, no telemetry, no network calls
for core features, and no user content in logs.

## Documentation

Documentation and screenshots are licensed under CC BY 4.0 (see `LICENSE-DOCS`).
