# PAXI DevKit installation and build-delay audit (2026-12-27)

This note records the installation changes made for the public repository and separates confirmed defects from measured/suspected build-delay sources. It is not a guarantee that third-party toolchains work on every host.

## Installation changes

- Added `scripts/install-unix.sh` for Linux/macOS desktop users. It verifies Node.js 20+, copies the CLI to `~/.local/share/paxi-devkit/<version>`, writes a `paxi` launcher in `~/.local/bin` using the exact Node executable, refuses to overwrite unrelated commands, and verifies the installed version.
- Kept `scripts/install-termux.sh` as the Android/Termux path and `scripts/install-windows.ps1` as the Windows path. `install-unix.sh` refuses Termux hosts and points to the Termux installer.
- Added `scripts/package-release.mjs`. It refuses a dirty Git tree, builds `paxi-devkit-v<version>.zip` from `git archive` of the exact ref, builds the npm-pack tarball, and writes `*.sha256` files.
- Added `.github/workflows/release.yml`. Pushing a `v*` tag checks that the tag matches `package.json`, runs `npm ci` and `npm run check`, packages verified checksummed assets, uploads them as workflow artifacts, and creates/updates the GitHub Release.
- Updated README installation instructions to stop presenting npm publication as available, give working clone-and-install commands first, correct the ZIP/CRC wording, and document release assets honestly.
- Updated `RELEASE_RUNBOOK.md`, `RELEASE_CHECKLIST.md` and `FIRST_GITHUB_PUSH.md` to use the real public repository and the automated tag release flow.

### Still requires repository-owner action

- `@paxi-devkit/devkit` now exists on the public npm registry (a `0.0.0-stage` placeholder and a `2.7.1` bootstrap publish made manually by the maintainer). No npm credentials are available in this environment, and the tag release workflow intentionally does not publish to npm. The manual `.github/workflows/publish.yml` (OIDC trusted publishing + provenance, `workflow_dispatch` only, Node 24 + `npm@11` because trusted publishing requires npm >= 11.5.1) is the CI publication path; the per-release procedure and re-setup reference are in section 11 of `docs/RELEASE_RUNBOOK.md`. The first dispatch on `main` at the v2.7.1 commit was correctly refused by the guard because `2.7.1` was already on the registry; publication of `2.7.2` is triggered manually from the release commit.
- The existing `v2.7.0` tag points to an older commit and has no GitHub Release assets. Do not move that tag; create a new version tag on a CI-passed `main` commit to trigger `release.yml`.
- Dependabot PRs #1–#4 may still be open even though equivalent action bumps are on `main`; close them or merge them through the repository owner account.

## Confirmed bug fixed

- `src/commands/build.mjs` called `offlineToolchainSnapshot(...)` in the Windows offline build branch without importing it. That branch would have thrown `ReferenceError` after cache checks instead of producing an offline build. It is now imported from `src/lib/offline.mjs`. The Windows offline build path still needs a real Windows/Flutter run for end-to-end evidence.
- `scripts/package-release.mjs` decided whether it was invoked directly by comparing `process.argv[1]` against `import.meta.url`. Node's ESM loader resolves `import.meta.url` to the real path while `process.argv[1]` keeps the path the caller typed, so on macOS — where the temp directory sits under the `/var` → `/private/var` symlink — the comparison never matched, `main()` was silently skipped, and the script exited 0 without producing any assets. This is what broke the macOS CI test run. The guard now compares resolved real paths (`fs.realpathSync`), with a `file:`-URL fallback, and a POSIX-only regression test invokes the script through a directory symlink to lock the behavior in.

## Measured local improvements (sample host, not a benchmark)

Local timings were taken in this Termux-like Linux development environment. They vary by device, Node build, storage and antivirus.

- Lazy-loaded CLI command imports in `src/cli.mjs`: `paxi version` dropped from roughly 0.7 s to roughly 0.15 s. This removes unrelated Doctor/security/AI module parsing from the start of every build.
- Replaced the bit-by-bit CRC-32 loop with a table-driven implementation shared by artifact verification and Windows ZIP creation. On a 10 MiB buffer, CRC calculation dropped from about 1.13 s to about 0.06 s with identical output.
- Removed SHA-256 hashing of every pre-existing build artifact before and after a build. Freshness now uses size + modification time, and the final accepted artifact is still fully CRC- and SHA-256-verified once by `inspectArtifact` (with `apksigner`/`aapt2` probes running concurrently when available).
- Toolchain discovery now runs independent probes concurrently (`java -version`, `gradle --version`, SDK directory reads, Windows `vswhere`) and avoids repeating the Windows toolchain inspection inside `buildWindows`.

## Remaining causes of small build delay

1. **Actual compiler/toolchain work** — Gradle daemon startup, Kotlin/Java compilation, resource processing, Dexing, NDK/CMake work, Flutter engine startup, Xcode signing, and cold caches normally dominate. PAXI cannot remove that time.
2. **Pre-build toolchain probes** — `java -version` and `gradle --version` start local runtimes. They now run concurrently, but a cold JVM, slow device or large Gradle installation can still add noticeable startup time. `gradle --version` is skipped in offline mode.
3. **Windows `.bat`/`.cmd` PowerShell startup** — PAXI deliberately launches `flutter.bat`, `npm.cmd` and similar scripts through PowerShell without a shell to avoid command injection. Each invocation pays PowerShell startup (typically a fraction of a second to a couple of seconds depending on the machine). Windows Gradle Wrapper already bypasses `gradlew.bat` by invoking Java directly.
4. **Post-build artifact verification** — `inspectArtifact` validates ZIP structure/CRCs over all entries, computes SHA-256, and may launch `apksigner` and `aapt2`. The CRC table and parallel probes reduce avoidable overhead, but reading and verifying a large APK/AAB still scales with artifact size and is intentionally kept for artifact integrity.
5. **Local build-history write** — `saveHistory` uses the locked atomic secure JSON store with `fsync`, preserving crash-safe history/backup behavior at the cost of a small storage-dependent delay at completion.
6. **Project/output discovery** — Android builds scan the project for `build` output roots and walk output directories before and after the build. This is filesystem metadata work; it can be slower on projects with many modules or slow storage, but it no longer hashes every existing artifact during that scan.

## CI reliability note (macOS runner capacity)

Two consecutive CI runs were marked failed only because GitHub cancelled the `Node 20 · macos-15` and `Node 24 · macos-15` matrix jobs before they ran any steps. GitHub's annotations report "The job was not acquired by Runner of type hosted even after multiple attempts" and "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times." This is hosted-runner capacity, not a code defect; the `Node 22 · macos-15` job that did acquire a runner passed, as did every Ubuntu and Windows job.

Mitigation applied: macOS is no longer part of the blocking push/pull-request matrix. A single macOS job was still cancelled after waiting ~15 minutes for a hosted arm64 runner, confirming the constraint is not about how many macOS jobs are queued. The blocking matrix is now Ubuntu and Windows across Node 20/22/24, and macOS verification moved to a separate job that only runs on manual `workflow_dispatch` and is marked `continue-on-error`, so it can never block or fail a normal push. The macOS code path was last observed green on `Node 22 · macos-15` (run for commit `4f3073f`). To restore blocking macOS coverage, re-add `macos-15` to the matrix in `.github/workflows/ci.yml` once hosted runner capacity stabilizes or a self-hosted macOS runner is available; the reason for the current arrangement is documented in that file.

## Remaining acceptance gates

The security/native scanner and live-environment gates in `docs/REMAINING_WORK_V2.7.0.md` remain unchanged. In particular, real native scanner versions, real Android debug/release APKs, macOS/Xcode IPA signing, Windows Flutter desktop compilation, physical-device checks, and live remote targets still require evidence from their respective environments. Unit tests and CI mocks do not replace that evidence.
