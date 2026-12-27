import fs from 'node:fs/promises';
import path from 'node:path';

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function envKey(env, name) {
  if (Object.hasOwn(env, name)) return name;
  return Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase()) || null;
}

export function setEnvValue(env, name, value) {
  const keys = Object.keys(env).filter((key) => key.toLowerCase() === name.toLowerCase());
  const canonical = keys[0] || name;
  for (const key of keys) delete env[key];
  if (value !== undefined) env[canonical] = value;
  return env;
}

/**
 * Return a plain environment object with `PATH`/`Path` updated without creating
 * duplicate differently-cased keys on Windows.
 */
export function envWithPathPrefix(binDir, overrides = {}) {
  const env = { ...process.env };
  const pathKey = envKey(env, 'PATH') || 'PATH';
  const basePath = env[pathKey] || '';
  for (const [name, value] of Object.entries(overrides)) {
    if (name.toLowerCase() === 'path') continue;
    setEnvValue(env, name, value);
  }
  setEnvValue(env, pathKey, `${binDir}${path.delimiter}${basePath}`);
  return env;
}

/** Mutate process.env PATH for in-process tests and return a restore callback. */
export function activatePathPrefix(binDir) {
  const pathKey = envKey(process.env, 'PATH') || (process.platform === 'win32' ? 'Path' : 'PATH');
  const previousPath = process.env[pathKey];
  setEnvValue(process.env, pathKey, `${binDir}${path.delimiter}${previousPath || ''}`);
  return () => {
    for (const key of Object.keys(process.env)) {
      if (key.toLowerCase() === 'path') delete process.env[key];
    }
    if (previousPath !== undefined) process.env[pathKey] = previousPath;
  };
}

/**
 * Write an executable fake command that runs a CommonJS script with Node.
 * POSIX hosts get a shell wrapper; Windows gets a `.cmd` wrapper because the
 * product resolves `.cmd`/`.bat` files through PowerShell without a shell.
 */
export async function writeFakeCommand(binDir, name, scriptSource) {
  await fs.mkdir(binDir, { recursive: true });
  const cjsPath = path.join(binDir, `${name}.cjs`);
  await fs.writeFile(cjsPath, `'use strict';\n${scriptSource}\n`, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, `${name}.cmd`);
    const content = `@echo off\r\n"${process.execPath}" "${cjsPath}" %*\r\nexit /b %ERRORLEVEL%\r\n`;
    await fs.writeFile(cmdPath, content, 'utf8');
    return cmdPath;
  }
  const wrapperPath = path.join(binDir, name);
  const content = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(cjsPath)} "$@"\n`;
  await fs.writeFile(wrapperPath, content, { mode: 0o755 });
  return wrapperPath;
}
