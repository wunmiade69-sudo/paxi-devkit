import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isAllowedDarwinRootSymlink } from '../src/lib/symlink-safety.mjs';
import { reviewPatch } from '../src/doctor/patch-workflow.mjs';

test('only root-owned macOS /etc, /tmp and /var aliases are allowed to be traversed', () => {
  assert.equal(isAllowedDarwinRootSymlink('/var', '/private/var', 'darwin'), true);
  assert.equal(isAllowedDarwinRootSymlink('/tmp', '/private/tmp', 'darwin'), true);
  assert.equal(isAllowedDarwinRootSymlink('/etc', '/private/etc', 'darwin'), true);
  assert.equal(isAllowedDarwinRootSymlink('/var', 'private/var', 'darwin'), true);
  assert.equal(isAllowedDarwinRootSymlink('/tmp', 'private/tmp', 'darwin'), true);
  assert.equal(isAllowedDarwinRootSymlink('/etc', 'private/etc', 'darwin'), true);
  assert.equal(isAllowedDarwinRootSymlink('/var', '/tmp', 'darwin'), false);
  assert.equal(isAllowedDarwinRootSymlink('/var', '/private/var', 'linux'), false);
  assert.equal(isAllowedDarwinRootSymlink('/Users', '/private/Users', 'darwin'), false);
  assert.equal(isAllowedDarwinRootSymlink('/private/var', '/private/var', 'darwin'), false);
});

test('patch review accepts a symlinked project path that resolves to the Git root', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'paxi-patch-alias-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'repo');
  const alias = path.join(temp, 'alias');
  await fs.mkdir(repo);
  await fs.symlink(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await fs.writeFile(path.join(repo, 'hello.txt'), 'before\n');
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('add', 'hello.txt');
  git('commit', '-q', '-m', 'initial');
  const patchFile = path.join(temp, 'change.patch');
  await fs.writeFile(patchFile, 'diff --git a/hello.txt b/hello.txt\n--- a/hello.txt\n+++ b/hello.txt\n@@ -1 +1 @@\n-before\n+after\n');
  const report = await reviewPatch({ projectPath: alias, patchFile });
  assert.equal(report.patchChecksPassed, true);
  assert.equal(report.approvalGranted, false);
});
