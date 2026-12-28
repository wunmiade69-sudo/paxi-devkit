# PAXI DevKit v2.7.0 public release runbook

This runbook covers releasing from the public repository <https://github.com/wunmiade69-sudo/paxi-devkit>. The owner is `wunmiade69-sudo` and the repository is `paxi-devkit`; if you work from a fork, replace those values consistently. Commands run from Termux or a normal shell with Git, Node.js 20+ and SSH configured. Replace `YOUR_GITHUB_EMAIL` and `YOUR NAME` with your Git identity when needed.

> The existing `v2.7.0` tag points to an older commit and has no published Release. Do not move or force-push an existing public tag. For new installation, CI and bug fixes, bump the package version and create a new tag (for example `v2.7.1`) after CI passes on the release commit.

## Release model

PAXI is a Node.js CLI. GitHub is the source-of-truth distribution until an npm package is deliberately published. A public GitHub release should contain the source tree, CI workflows, documentation, the MIT license, and a checksummed release archive. Do not publish API keys, Android signing material, personal configuration, build outputs, or private test data.

The release is public only after you confirm all of the following:

- The GitHub repository owner and repository name are correct.
- The repository visibility is intentionally **Public**.
- The staged file list contains no secrets or private files.
- GitHub Actions succeeds on the supported matrix.
- The release tag and attached archive refer to the same commit.

## 1. Prepare Termux

Install the base packages and keep the working tree in Termux private storage. Do not build or run `npm link` from shared Android storage.

```bash
pkg update -y
pkg install -y git nodejs-lts unzip openssh coreutils
termux-setup-storage
mkdir -p "$HOME/projects"
node --version
npm --version
git --version
```

PAXI requires Node.js 20 or newer. If Termux provides an older Node.js version, update the Termux packages before continuing.

## 2. Put the release source in Termux

### Option A: from a downloaded release ZIP

Download the release ZIP and its checksum from the GitHub Releases page into Android Downloads. Then verify it before extraction:

```bash
cd "$HOME/storage/downloads"
sha256sum -c paxi-devkit-v<version>.zip.sha256
unzip -q paxi-devkit-v<version>.zip -d "$HOME/projects"
cd "$HOME/projects/paxi-devkit-v<version>"
```

The checksum file must contain the SHA-256 of the exact ZIP asset. Do not skip checksum verification when distributing a release archive.

### Option B: clone the public GitHub repository

Use SSH after configuring a GitHub SSH key:

```bash
cd "$HOME/projects"
git clone git@github.com:wunmiade69-sudo/paxi-devkit.git paxi-devkit
cd paxi-devkit
```

For a public repository, HTTPS cloning is also possible (no GitHub SSH key needed):

```bash
git clone https://github.com/wunmiade69-sudo/paxi-devkit.git "$HOME/projects/paxi-devkit"
cd "$HOME/projects/paxi-devkit"
```

## 3. Validate before installation

Run the checks from the project root. Do not install or publish if any required check fails.

```bash
npm ci
npm run check
npm test
node bin/paxi.mjs version
node bin/paxi.mjs detect . --json
node bin/paxi.mjs env --json
```

The full test suite may skip host-specific integrations. A skipped Windows Flutter test is expected on Termux; it must pass on the Windows GitHub Actions runner before claiming Windows Flutter support.

## 4. Install the PAXI launcher

On Android/Termux, run the repository installer from Termux private storage:

```bash
bash scripts/install-termux.sh
paxi version
paxi doctor --json
paxi env --json
```

The installer creates a launcher at `$PREFIX/bin/paxi`, uses the exact Node executable in the current Termux environment, and keeps release copies separated. It does not install Flutter, the Android SDK, signing keys, or cloud build services.

On Linux/macOS desktop, use the separate user-level installer (no npm registry needed):

```bash
bash scripts/install-unix.sh
paxi version
paxi doctor --json
```

On Windows, run `.\scripts\install-windows.ps1` from PowerShell. For smoke tests after installation, open a fresh shell so the PATH and launcher updates are visible.

If `paxi` is not found after installation, start a new Termux session or check:

```bash
echo "$PREFIX/bin"
command -v paxi
ls -l "$PREFIX/bin/paxi"
```

## 5. Optional Android/Termux toolchain

For Android builds, install and verify the separate local toolchain:

```bash
bash scripts/termux-bootstrap.sh
java --version
gradle --version
adb version
paxi doctor --json
```

Install a compatible ARM64 Flutter-for-Termux distribution separately if Flutter builds are required. Follow its current upstream release instructions and verify its own checksums. Then run:

```bash
flutter --version
dart --version
flutter doctor -v
```

PAXI does not silently download large SDKs or send source code to a remote builder.

## 6. Public GitHub repository settings

The public repository already exists at `https://github.com/wunmiade69-sudo/paxi-devkit`. Verify the following repository settings (or apply them to a fork/new repository) before tagging a release:

- Visibility: **Public**, only after reviewing the staged content.
- Features: Issues enabled; Discussions optional.
- Actions: enabled for the repository.
- Branch: `main`.
- Tag protection/ruleset: protect `v*` tags after the first release.
- Branch protection: require CI before merging pull requests.
- Security: enable Dependabot alerts and secret scanning where available.

## 7. Configure SSH from Termux

Create a dedicated key if Termux does not already have one:

```bash
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
ssh-keygen -t ed25519 -C "YOUR_GITHUB_EMAIL" -f "$HOME/.ssh/id_ed25519_github"
cat "$HOME/.ssh/id_ed25519_github.pub"
```

Add only the `.pub` contents to GitHub under **Settings → SSH and GPG keys**. Never upload or paste the private key.

Then test the connection:

```bash
eval "$(ssh-agent -s)"
ssh-add "$HOME/.ssh/id_ed25519_github"
ssh -T git@github.com
```

## 8. Initialize, review, and push

From the clean release source directory:

```bash
git init -b main
git config user.name "YOUR NAME"
git config user.email "YOUR_GITHUB_EMAIL"
git remote add origin git@github.com:wunmiade69-sudo/paxi-devkit.git
git add .
git diff --cached --check
git status --short
```

Review the complete staged list. Stop if you see `.env`, private keys, keystores, passwords, tokens, personal data, `node_modules`, build directories, or local logs.

After review:

```bash
git commit -m "PAXI DevKit v2.7.0 release"
git push -u origin main
```

Do not put a GitHub token or password in the remote URL. Do not use `git push --force` for the first release.

## 9. Verify GitHub Actions

Open the repository's **Actions** tab and wait for the required workflows to finish:

- Cross-platform Node matrix on Ubuntu, macOS, and Windows.
- Browser matrix for Chromium, Firefox, and WebKit.
- Database disposable-lab matrix when the required container services are available.

Fix CI failures before tagging. A local Termux pass cannot replace Windows, macOS, browser-engine, or disposable-database CI evidence.

## 10. Create and verify the release tag

Only tag a commit that passed CI. Bump `package.json`, `CHANGELOG.md` and `RELEASE_NOTES.md` first so the tag matches the package version. Do not move the existing `v2.7.0` tag.

```bash
git fetch origin
git checkout main
git pull --ff-only origin main
VERSION=2.7.1 # replace with the release version
git tag -a "v$VERSION" -m "PAXI DevKit v$VERSION"
git push origin "v$VERSION"
```

Pushing a `v*` tag automatically runs `.github/workflows/release.yml`. The workflow:

1. Verifies that the tag (`v<version>`) matches `package.json`.
2. Runs `npm ci` and `npm run check`.
3. Runs `node scripts/package-release.mjs --output dist` from the exact tagged commit.
4. Verifies checksums and uploads the assets to a GitHub Release.

Expected release assets:

- `paxi-devkit-v<version>.zip`
- `paxi-devkit-v<version>.zip.sha256`
- `paxi-devkit-devkit-<version>.tgz` (npm pack tarball for `@paxi-devkit/devkit`, not published to npm)
- `paxi-devkit-devkit-<version>.tgz.sha256`

To build the same assets manually from a clean checkout, run:

```bash
node scripts/package-release.mjs --output dist
cd dist
sha256sum -c ./*.sha256
```

After downloading the public asset again, verify:

```bash
sha256sum -c paxi-devkit-v<version>.zip.sha256
```

If the workflow fails before publishing, fix the issue on `main`, bump/correct the version, and push a new tag; do not silently replace a published archive. The workflow updates an existing Release only with `--clobber` when rerun for the same tag.

## 11. npm publication (trusted publishing)

The package is published under the `@paxi-devkit/devkit` name (the `paxi-devkit` npm organization). The registry currently contains the `0.0.0-stage` placeholder and the `2.7.1` bootstrap publish; `2.7.2` is the first version intended to be published through CI. The tag release workflow intentionally does **not** publish to npm; npm publication uses the manual `.github/workflows/publish.yml` workflow with OIDC trusted publishing and provenance.

One-time setup (already done for this repository; keep for re-setup reference):

1. The `paxi-devkit` npm organization exists and the maintainer account can publish `@paxi-devkit/devkit`. The npm account has two-factor authentication enabled.
2. The first version was published manually from a clean checkout (npm only allows trusted publishers on packages that already exist):

   ```bash
   npm pack --dry-run
   npm login
   npm publish --access public
   npm view @paxi-devkit/devkit version
   ```

3. The trusted publisher is configured on npmjs.com (package → Settings → Trusted publishing → GitHub Actions), or via npm 11.15+:

   ```bash
   npm trust github @paxi-devkit/devkit --file publish.yml --repo wunmiade69-sudo/paxi-devkit --allow-publish
   ```

   Website fields: Organization or user `wunmiade69-sudo`, Repository `paxi-devkit`, Workflow filename `publish.yml`, Environment blank. Configurations created after September 2026 default to staged publishing only; the direct `npm publish` allowed action must be enabled (or `npm stage publish` approvals adopted) per the npm trusted-publishing docs.
4. npm trusted publishing requires npm CLI >= 11.5.1. The publish workflow therefore runs Node 24 and upgrades to `npm@11` before publishing; do not downgrade it to the npm bundled with Node 22 runners (10.x), which cannot publish via OIDC.

Per-release procedure:

1. Bump `package.json` (and regenerate `package-lock.json`), update `CHANGELOG.md` and `RELEASE_NOTES.md`, and merge to `main` with CI green.
2. Push the `v<version>` tag; `.github/workflows/release.yml` publishes the GitHub Release assets (`paxi-devkit-v<version>.zip`, the `paxi-devkit-devkit-<version>.tgz` npm-pack tarball, and both `.sha256` files).
3. In GitHub Actions, run the "PAXI DevKit npm publish" workflow (workflow_dispatch) on `main` at the release commit. It lists the published registry versions, refuses only when the exact target version already exists, and publishes with `npm publish --access public --provenance`.
4. Verify with `npm view @paxi-devkit/devkit version` and `npm view @paxi-devkit/devkit dist-tags`.

Never place an npm token in Git, shell history, README files, or a command-line argument. With trusted publishing configured, no long-lived token is stored anywhere.

## 12. Post-launch checks

From a clean Termux session, test the public release rather than the local working tree:

```bash
cd "$HOME/projects"
rm -rf paxi-public-smoke
mkdir paxi-public-smoke
cd paxi-public-smoke
sha256sum -c "$HOME/storage/downloads/paxi-devkit-v<version>.zip.sha256"
unzip -q "$HOME/storage/downloads/paxi-devkit-v<version>.zip"
cd "paxi-devkit-v<version>"
npm ci
bash scripts/install-termux.sh
paxi version
paxi detect . --json
paxi doctor --json
```

Also smoke-test the desktop installer on a clean Linux/macOS host or container when release changes touch installation:

```bash
bash scripts/install-unix.sh
paxi version
paxi detect . --json
```

Record the tag, commit SHA, archive SHA-256, Node version, Termux version, and the final test result in the release notes or internal release record.

## Rollback

If a release is defective:

1. Mark the GitHub Release as a draft or add a visible warning.
2. Do not silently replace an already-published archive.
3. Publish a corrected patch version and checksum.
4. If npm was published, deprecate the defective version using the approved package-owner process.
5. Keep the Git tag history auditable; do not force-move a public release tag.
