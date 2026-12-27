# PAXI DevKit V2.7.1 — public installation, release automation and build performance

V2.7.1 is an installation, release-tooling and performance release on top of V2.7.0. All V2.7.0 security capabilities (Gitleaks, Semgrep, Trivy, Slither adapters, APK manifest/signature review, website header checks and paired-account API authorization tests) are unchanged. `@paxi-devkit/devkit` is still **not published on the npm registry**; install from this repository or from the checksummed assets attached to this release.

## Install

```bash
git clone https://github.com/wunmiade69-sudo/paxi-devkit.git
cd paxi-devkit
```

- **Linux/macOS:** `bash scripts/install-unix.sh` then `paxi version` and `paxi doctor --json`.
- **Android/Termux:** `bash scripts/install-termux.sh` from the cloned repository (keep the source under `$HOME/projects`, not shared storage).
- **Windows PowerShell:** `.\scripts\install-windows.ps1` after `Set-ExecutionPolicy -Scope Process Bypass -Force`.

Alternatively, download `paxi-devkit-v2.7.1.zip` from this release, verify it with `sha256sum -c paxi-devkit-v2.7.1.zip.sha256` (Linux/Termux), `shasum -a 256 -c …` (macOS) or `Get-FileHash -Algorithm SHA256` (Windows), extract, and run the matching installer. The attached `paxi-devkit-2.7.1.tgz` is an `npm pack` tarball for offline inspection (`npm install --global ./paxi-devkit-2.7.1.tgz`); it is not published to the registry.

## What changed

- **Public installers and docs.** New user-level Unix installer (Node.js 20+ check, versioned install directory, safe launcher, refuses unrelated commands). README installation rewritten around the public repository; release assets and checksums documented.
- **Automated releases.** Pushing a `v<version>` tag now runs a workflow that builds the source ZIP (from the exact tagged commit), the npm-pack tarball and SHA-256 checksums, verifies them, and attaches them to a GitHub Release. Packaging refuses a dirty working tree.
- **Bug fixes.**
  - Windows offline builds no longer hit a `ReferenceError` from a missing `offlineToolchainSnapshot` import.
  - Release packaging now works when invoked through symlinked paths (the macOS `/var` → `/private/var` condition that silently skipped packaging in CI).
- **Performance** (measured on the sample host, not a universal benchmark):
  - Lazy CLI command loading: `paxi version` went from roughly 0.7 s to roughly 0.15 s.
  - Table-driven CRC-32: about 1.13 s → 0.06 s for a 10 MiB buffer, identical output.
  - Build freshness checks use size/metadata baselines instead of hashing every existing artifact; the accepted artifact is still fully CRC/SHA-256 verified, with `apksigner`/`aapt2` and toolchain probes run concurrently.
- **CI reliability.** macOS moved off the blocking push/PR matrix to an on-demand, non-blocking job because GitHub-hosted macOS arm64 runners are capacity-constrained and cancel queued jobs. Ubuntu and Windows keep the full Node 20/22/24 matrix; the macOS path was last verified green on `Node 22 · macos-15`.

## Verification boundary

Automated tests cover the CLI, installers, packaging, artifact verification, build flows and the security adapters. Native scanner versions, real Android/Flutter/Xcode/Windows toolchains, physical devices and live remote targets still require verification on their respective hosts; see `docs/REMAINING_WORK_V2.7.0.md` and `docs/INSTALL_AND_BUILD_AUDIT_2026-12-27.md`.