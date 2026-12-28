# PAXI DevKit V2.7.2 — npm publication and scope rename

V2.7.2 aligns the package with its final npm identity, `@paxi-devkit/devkit`, under the `paxi-devkit` npm organization. All V2.7.0/V2.7.1 functionality is unchanged: local builds and artifact verification, the PAXI Doctor diagnostics and security adapters, host installers, and the automated GitHub Release pipeline.

## Install from npm

```bash
npm install --global @paxi-devkit/devkit
paxi version
paxi doctor --json
```

The registry contains a `2.7.1` bootstrap publish created before the trusted-publishing workflow could run; `2.7.2` is the version aligned with this repository's release tooling and is published through the manual "PAXI DevKit npm publish" workflow (OIDC trusted publishing with provenance).

## Install from GitHub (alternative)

```bash
git clone https://github.com/wunmiade69-sudo/paxi-devkit.git
cd paxi-devkit
bash scripts/install-unix.sh        # Linux/macOS
bash scripts/install-termux.sh      # Android/Termux
```

Windows PowerShell: `.\scripts\install-windows.ps1` after `Set-ExecutionPolicy -Scope Process Bypass -Force`.

This release's GitHub assets are `paxi-devkit-v2.7.2.zip` (+ `.sha256`) and `paxi-devkit-devkit-2.7.2.tgz` (+ `.sha256`). Verify before extraction with `sha256sum -c paxi-devkit-v2.7.2.zip.sha256` (Linux/Termux), `shasum -a 256 -c …` (macOS), or `Get-FileHash -Algorithm SHA256` (Windows). The tarball name follows the `@paxi-devkit/devkit` package name.

## What changed since 2.7.1

- **Package renamed** to `@paxi-devkit/devkit`. Registry self-update (`paxi update --check`) and the publish workflow use the new name; npm-pack tarballs are named `paxi-devkit-devkit-<version>.tgz`.
- **npm publish workflow hardened.** It now runs on Node 24 with an explicit `npm@11` upgrade, because npm trusted publishing (OIDC) requires npm CLI >= 11.5.1 and the npm bundled with Node 22 runners (10.x) cannot publish via OIDC. Publishing uses `npm publish --access public --provenance` with `permissions: id-token: write`.
- **Publish guard improved.** It now lists the published versions from the registry and refuses only when the exact target version already exists; first publishes of a brand-new package are allowed, and unexpected registry errors fail loudly instead of being mistaken for "not published".
- **Version bumped to 2.7.2** because `2.7.1` was already taken on npm before the CI publish workflow could run (the guard correctly refused to republish it).

## Verification boundary

Automated tests cover the CLI, installers, packaging, artifact verification, build flows and the security adapters. Native scanner versions, real Android/Flutter/Xcode/Windows toolchains, physical devices and live remote targets still require verification on their respective hosts; see `docs/REMAINING_WORK_V2.7.0.md` and `docs/INSTALL_AND_BUILD_AUDIT_2026-12-27.md`.