import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream, realpathSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const defaultRoot = path.resolve(path.dirname(scriptPath), '..');

async function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', () => resolve(hash.digest('hex')));
  });
}

async function writeChecksum(file) {
  const digest = await sha256File(file);
  const checksumFile = `${file}.sha256`;
  await fs.writeFile(checksumFile, `${digest}  ${path.basename(file)}\n`, { encoding: 'utf8', mode: 0o644 });
  return checksumFile;
}

function runGit(root, args, options = {}) {
  const result = spawnSync('git', args, { cwd: root, encoding: options.encoding ?? 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim();
    throw new Error(`git ${args[0]} failed (exit ${result.status})${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

/**
 * Build release assets from a clean Git working tree using the exact committed ref.
 * The source ZIP comes from `git archive`; the npm tarball is produced with `npm pack`.
 */
export async function packageRelease({ root = defaultRoot, outputDir = null, ref = 'HEAD', npmPack = true } = {}) {
  const repositoryRoot = path.resolve(root);
  const packageInfo = JSON.parse(await fs.readFile(path.join(repositoryRoot, 'package.json'), 'utf8'));
  const { name, version } = packageInfo;
  if (!name || !version || !/^[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$/.test(version)) {
    throw new Error('package.json must contain a valid package name and semantic version.');
  }

  const status = runGit(repositoryRoot, ['status', '--porcelain']);
  if (status.stdout.trim()) {
    throw new Error('Refusing to package a dirty working tree. Commit or remove changes first; release assets must come from the exact tagged commit.');
  }

  const outDir = path.resolve(outputDir || path.join(repositoryRoot, 'dist'));
  await fs.mkdir(outDir, { recursive: true });
  const zipName = `paxi-devkit-v${version}.zip`;
  const zipPath = path.join(outDir, zipName);
  const zipTemp = `${zipPath}.${process.pid}.tmp`;
  const zipHandle = await fs.open(zipTemp, 'wx', 0o600);
  try {
    const archived = spawnSync('git', ['archive', '--format=zip', `--prefix=paxi-devkit-v${version}/`, ref], {
      cwd: repositoryRoot,
      stdio: ['ignore', zipHandle.fd, 'inherit']
    });
    if (archived.error) throw archived.error;
    if (archived.status !== 0) throw new Error(`git archive failed (exit ${archived.status}).`);
  } finally {
    await zipHandle.close();
  }
  await fs.rename(zipTemp, zipPath);
  const zipStat = await fs.stat(zipPath);
  if (!zipStat.isFile() || zipStat.size <= 0) throw new Error(`Release ZIP is empty: ${zipPath}`);
  const zipChecksum = await writeChecksum(zipPath);
  const assets = [{ file: zipPath, checksum: zipChecksum }];

  if (npmPack) {
    const npmArgs = ['pack', '--ignore-scripts', '--pack-destination', outDir];
    const npmCommand = process.env.npm_execpath?.endsWith('.js') ? process.execPath : (process.platform === 'win32' ? 'npm.cmd' : 'npm');
    const npmArguments = process.env.npm_execpath?.endsWith('.js') ? [process.env.npm_execpath, ...npmArgs] : npmArgs;
    const packed = spawnSync(npmCommand, npmArguments, {
      cwd: repositoryRoot,
      encoding: 'utf8',
      shell: process.platform === 'win32' && !process.env.npm_execpath?.endsWith('.js')
    });
    if (packed.error) throw packed.error;
    if (packed.status !== 0) {
      const detail = `${packed.stderr || ''}${packed.stdout || ''}`.trim();
      throw new Error(`npm pack failed (exit ${packed.status})${detail ? `: ${detail}` : ''}`);
    }
    const producedName = packed.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!producedName) throw new Error('npm pack did not report the generated tarball name.');
    const tarballPath = path.join(outDir, path.basename(producedName));
    const tarballStat = await fs.stat(tarballPath).catch(() => null);
    if (!tarballStat?.isFile() || tarballStat.size <= 0) throw new Error(`npm tarball is missing or empty: ${tarballPath}`);
    assets.push({ file: tarballPath, checksum: await writeChecksum(tarballPath) });
  }

  return { name, version, ref, outputDir: outDir, assets };
}

async function main(args) {
  let outputDir = null;
  let ref = 'HEAD';
  let npmPack = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/package-release.mjs [--output <dir>] [--ref <git-ref>] [--no-npm]');
      return;
    }
    if ((arg === '--output' || arg === '--out') && args[index + 1]) outputDir = args[++index];
    else if (arg === '--ref' && args[index + 1]) ref = args[++index];
    else if (arg === '--no-npm') npmPack = false;
    else throw new Error(`Unknown option: ${arg}`);
  }
  const release = await packageRelease({ outputDir, ref, npmPack });
  console.log(`PAXI DevKit ${release.version} release assets written to ${release.outputDir}`);
  for (const asset of release.assets) {
    console.log(`  ${path.basename(asset.file)} (${await fs.stat(asset.file).then((info) => info.size)} bytes)`);
    console.log(`  ${path.basename(asset.checksum)}`);
  }
}

// Detect direct invocation reliably even when the script is reached through a
// symlink. Node's ESM loader resolves import.meta.url to the real path, while
// process.argv[1] keeps the path the caller typed. On macOS the temp directory
// (/var/folders/...) is a symlink to /private/var, so a raw comparison would
// never match and main() would be silently skipped. Compare real paths instead.
function invokedDirectly() {
  const argvEntry = process.argv[1];
  if (!argvEntry) return false;
  try {
    return realpathSync(path.resolve(argvEntry)) === realpathSync(scriptPath);
  } catch {
    // Fall back to a plain file-URL comparison if a path cannot be resolved.
    return pathToFileURL(path.resolve(argvEntry)).href === pathToFileURL(scriptPath).href;
  }
}

if (invokedDirectly()) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Release packaging error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
