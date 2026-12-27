# PAXI DevKit production launch checklist

Use this checklist before making a release public.

## Source and metadata

- [ ] `package.json` version, `CHANGELOG.md`, `RELEASE_NOTES.md`, and documentation agree.
- [ ] `npm pack --dry-run` contains only intended files.
- [ ] `npm ci`, `npm run check`, and `npm test` pass.
- [ ] The supported Node.js baseline is documented.
- [ ] The MIT license is present and the author/credits are accurate.
- [ ] No stale version names or old repository URLs remain in active installation instructions.
- [ ] README installation steps match the public repository and host installers (`install-unix.sh`, `install-termux.sh`, `install-windows.ps1`).

## Security and privacy

- [ ] No API keys, SSH private keys, Android keystores, signing passwords, `.env` files, tokens, or personal data are staged.
- [ ] `git diff --cached --check` passes.
- [ ] The root `SECURITY.md` explains private vulnerability reporting and supported versions.
- [ ] Secret scanning is enabled in GitHub where available.
- [ ] GitHub Actions permissions are least-privilege and workflows do not print secrets.
- [ ] Release archives and checksums are generated from the exact tagged commit (tag workflow `.github/workflows/release.yml` uses `scripts/package-release.mjs` and refuses a dirty tree).
- [ ] AI provider data boundaries and remote-image approval behavior are documented.

## GitHub repository

- [ ] Repository name and owner are correct.
- [ ] Public visibility is intentional.
- [ ] Issues and Actions are enabled.
- [ ] `main` is the default branch.
- [ ] Pull requests require passing CI before merge.
- [ ] Release tags matching `v*` are protected after initial setup.
- [ ] Dependabot alerts and security updates are enabled where available.
- [ ] Issue templates and the pull-request template are present.

## CI evidence

- [ ] Ubuntu CI passes.
- [ ] macOS CI passes.
- [ ] Windows CI passes.
- [ ] Browser matrix passes for the configured browser engines.
- [ ] Database matrix passes when container services are available.
- [ ] Any remaining skip is explicitly host-bound and documented.

## Installer smoke tests

- [ ] Install from the public release archive or clean clone, not a dirty working directory.
- [ ] Verify the SHA-256 checksum before extraction.
- [ ] Linux/macOS: `bash scripts/install-unix.sh` succeeds and the launcher version passes. (CI tests the installer on POSIX hosts; run it on a real macOS host before announcing macOS-specific launcher changes.)
- [ ] Termux: keep the source under `$HOME/projects`, not shared storage, and confirm `bash scripts/install-termux.sh` succeeds.
- [ ] Windows: confirm `.\scripts\install-windows.ps1` succeeds on a real Windows shell.
- [ ] `paxi version`, `paxi detect . --json`, and `paxi doctor --json` work.
- [ ] Android builds are tested only after the device-specific Flutter/Android toolchain is installed.
- [ ] ADB installation is tested with an authorized device before claiming device-install support.

## Release and rollback

- [ ] Annotated tag points to the CI-approved commit.
- [ ] GitHub Release notes identify known platform boundaries.
- [ ] ZIP, npm-pack tarball and their checksum assets download successfully from a clean session.
- [ ] A rollback/correction plan exists before announcement.
- [ ] npm publication is either intentionally deferred or completed through an approved trusted-publishing process.
