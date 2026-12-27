import fs from 'node:fs/promises';

// macOS exposes /etc, /tmp and /var as root-owned symlinks into /private.
// They are part of the operating system layout rather than attacker-controlled
// project links, so full-path traversal checks must allow them. Every other
// symlink remains rejected, and callers still verify the final path component.
const DARWIN_ROOT_ALIASES = new Map([
  ['/etc', '/private/etc'],
  ['/tmp', '/private/tmp'],
  ['/var', '/private/var']
]);

export function isAllowedDarwinRootSymlink(absolutePath, linkTarget, platform = process.platform) {
  if (platform !== 'darwin') return false;
  const expected = DARWIN_ROOT_ALIASES.get(absolutePath);
  if (!expected) return false;
  // macOS ships these links with a relative target ("private/var"), while
  // some images use the absolute "/private/var" form. Accept both spellings.
  return linkTarget === expected || linkTarget === expected.slice(1);
}

export async function isPlatformSystemSymlink(absolutePath, info, platform = process.platform) {
  if (platform !== 'darwin' || !info?.isSymbolicLink() || !DARWIN_ROOT_ALIASES.has(absolutePath)) return false;
  const target = await fs.readlink(absolutePath).catch(() => null);
  return isAllowedDarwinRootSymlink(absolutePath, target, platform);
}
