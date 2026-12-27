import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptSource = path.join(repoRoot, 'scripts', 'package-release.mjs');

async function makeRepository(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'paxi-release-package-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  await fs.mkdir(path.join(temp, 'scripts'), { recursive: true });
  await fs.writeFile(path.join(temp, 'package.json'), JSON.stringify({
    name: '@paxi-devkit/devkit',
    version: '1.2.3',
    files: ['README.md', 'scripts']
  }, null, 2));
  await fs.writeFile(path.join(temp, 'README.md'), '# PAXI release fixture\n');
  await fs.copyFile(scriptSource, path.join(temp, 'scripts', 'package-release.mjs'));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: temp, encoding: 'utf8' });
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  };
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('add', '.');
  git('commit', '-m', 'release fixture');
  return temp;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('release packaging creates a git-archive ZIP, npm tarball and verifiable checksum files', async (t) => {
  const repo = await makeRepository(t);
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts', 'package-release.mjs'), '--output', 'dist'], {
    cwd: repo, encoding: 'utf8'
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const dist = path.join(repo, 'dist');
  const zipPath = path.join(dist, 'paxi-devkit-v1.2.3.zip');
  const zipChecksum = path.join(dist, 'paxi-devkit-v1.2.3.zip.sha256');
  const zipBytes = await fs.readFile(zipPath);
  assert.equal(zipBytes.subarray(0, 4).toString('hex'), '504b0304');
  assert.equal(await fs.readFile(zipChecksum, 'utf8'), `${sha256(zipBytes)}  paxi-devkit-v1.2.3.zip\n`);

  const tarballPath = path.join(dist, 'paxi-devkit-devkit-1.2.3.tgz');
  const tarballBytes = await fs.readFile(tarballPath);
  assert.ok(tarballBytes.length > 0);
  const tarballChecksum = path.join(dist, 'paxi-devkit-devkit-1.2.3.tgz.sha256');
  assert.equal(await fs.readFile(tarballChecksum, 'utf8'), `${sha256(tarballBytes)}  paxi-devkit-devkit-1.2.3.tgz\n`);
});

test('release packaging refuses uncommitted changes so assets match the tagged commit', async (t) => {
  const repo = await makeRepository(t);
  await fs.appendFile(path.join(repo, 'README.md'), 'uncommitted change\n');
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts', 'package-release.mjs'), '--no-npm'], {
    cwd: repo, encoding: 'utf8'
  });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /dirty working tree/);
});

// Regression guard for the macOS failure: Node's ESM loader resolves
// import.meta.url to the real path while process.argv[1] keeps the path the
// caller typed. macOS temp dirs live under the /var -> /private/var symlink, so
// a raw comparison would skip main() and silently exit 0. Invoke the script
// through a directory symlink to reproduce that condition on any POSIX host.
test('release packaging runs when invoked through a symlinked path', {
  skip: process.platform === 'win32' ? 'Symlink regression test covers POSIX hosts; Windows lacks the /var symlink condition.' : false
}, async (t) => {
  const repo = await makeRepository(t);
  const linkParent = await fs.mkdtemp(path.join(os.tmpdir(), 'paxi-release-symlink-'));
  t.after(() => fs.rm(linkParent, { recursive: true, force: true }));
  const linkPath = path.join(linkParent, 'repo-link');
  await fs.symlink(repo, linkPath, 'dir');
  const result = spawnSync(process.execPath, [path.join(linkPath, 'scripts', 'package-release.mjs'), '--output', path.join(repo, 'dist'), '--no-npm'], {
    cwd: repo, encoding: 'utf8'
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /release assets written to/, 'main() must run when the script is reached through a symlink');
  const zipBytes = await fs.readFile(path.join(repo, 'dist', 'paxi-devkit-v1.2.3.zip'));
  assert.equal(zipBytes.subarray(0, 4).toString('hex'), '504b0304');
});
