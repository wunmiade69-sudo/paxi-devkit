import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageInfo = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const version = packageInfo.version;
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const posixOnly = { skip: process.platform === 'win32' ? 'Unix installer test runs on POSIX hosts.' : false };

test('Unix installer copies the CLI into a private versioned directory and writes a portable launcher', posixOnly, async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'paxi-unix-install-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));

  const home = path.join(temp, "private-home-'quoted");
  const fakeBin = path.join(temp, 'fake-bin');
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(fakeBin, { recursive: true });
  const fakeNode = path.join(fakeBin, 'node');
  await fs.writeFile(fakeNode, `#!/bin/sh\nexec ${quote(process.execPath)} "$@"\n`);
  await fs.chmod(fakeNode, 0o755);

  const env = {
    ...process.env,
    HOME: home,
    PATH: `${fakeBin}:${process.env.PATH}`,
    // Exercise bash 3.2 quoting semantics (macOS default shell) on every host.
    BASH_COMPAT: '3.2'
  };
  delete env.PAXI_INSTALL_ROOT;
  delete env.PAXI_BIN_DIR;
  delete env.PREFIX;

  const output = execFileSync('bash', [path.join(root, 'scripts/install-unix.sh')], { env, encoding: 'utf8' });
  const installed = path.join(home, '.local', 'share', 'paxi-devkit', version);
  const installedCli = path.join(installed, 'bin', 'paxi.mjs');
  const launcher = path.join(home, '.local', 'bin', 'paxi');
  assert.equal((await fs.stat(installedCli)).isFile(), true);
  assert.equal(((await fs.stat(installedCli)).mode & 0o111) !== 0, true);
  const launcherText = await fs.readFile(launcher, 'utf8');
  assert.ok(launcherText.startsWith('#!/bin/sh\n'));
  assert.ok(launcherText.includes('PAXI_UNIX_LAUNCHER'));
  assert.ok(launcherText.includes(quote(installedCli)), 'installed entry path must be safely shell-quoted');
  assert.ok(output.includes(`PAXI DevKit ${version} installed successfully`));
  assert.ok(output.includes(`Installed at: ${installed}`));
  assert.ok(output.includes('is not currently on PATH'));
  assert.equal(execFileSync('sh', [launcher, 'version'], { env, encoding: 'utf8' }).trim(), version);
});

test('Unix installer refuses to overwrite an unrelated existing command', posixOnly, async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'paxi-unix-existing-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));

  const home = path.join(temp, 'home');
  const fakeBin = path.join(temp, 'bin');
  const globalBin = path.join(home, '.local', 'bin');
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(fakeBin, { recursive: true });
  await fs.mkdir(globalBin, { recursive: true });
  const launcher = path.join(globalBin, 'paxi');
  await fs.writeFile(launcher, '#!/bin/sh\necho user command\n');
  const fakeNode = path.join(fakeBin, 'node');
  await fs.writeFile(fakeNode, `#!/bin/sh\nexec ${quote(process.execPath)} "$@"\n`);
  await fs.chmod(fakeNode, 0o755);
  const env = { ...process.env, HOME: home, PATH: `${fakeBin}:${process.env.PATH}` };
  delete env.PREFIX;

  const result = spawnSync('bash', [path.join(root, 'scripts/install-unix.sh')], { env, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /Refusing to overwrite an existing non-PAXI command/);
  assert.equal(await fs.readFile(launcher, 'utf8'), '#!/bin/sh\necho user command\n');
});

test('Unix installer rejects Termux hosts and delegates to the Android installer', posixOnly, async () => {
  const result = spawnSync('bash', [path.join(root, 'scripts/install-unix.sh')], {
    env: { ...process.env, PREFIX: '/data/data/com.termux/files/usr' },
    encoding: 'utf8'
  });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /scripts\/install-termux\.sh/);
});

test('Unix installer rejects an old Node.js runtime before copying files', posixOnly, async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'paxi-unix-old-node-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const home = path.join(temp, 'home');
  const fakeBin = path.join(temp, 'bin');
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(fakeBin, { recursive: true });
  const fakeNode = path.join(fakeBin, 'node');
  await fs.writeFile(fakeNode, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo v18.20.0; exit 0; fi\nif [ "$1" = "-p" ]; then echo 18; exit 0; fi\nexit 1\n');
  await fs.chmod(fakeNode, 0o755);
  const env = { ...process.env, HOME: home, PATH: `${fakeBin}:${process.env.PATH}` };
  delete env.PREFIX;
  const result = spawnSync('bash', [path.join(root, 'scripts/install-unix.sh')], { env, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /Node\.js 20 or newer is required/);
  await assert.rejects(() => fs.stat(path.join(home, '.local', 'share', 'paxi-devkit')));
});
