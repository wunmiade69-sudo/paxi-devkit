import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFakeCommand } from './fake-command.mjs';

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Create a complete Gradle Wrapper project layout for either host platform.
 * On Windows the product invokes `java -classpath ... GradleWrapperMain`; a
 * fake `java` on PATH forwards those arguments to the shared Node script so
 * tests never start a real Gradle daemon. A fake `gradle` also shadows any
 * preinstalled system Gradle and fails fast if a test unexpectedly falls back.
 */
export async function writeFakeGradleWrapper(projectRoot, {
  binDir = null,
  script = '',
  distributionUrl = 'distributionUrl=https\\://services.gradle.org/distributions/gradle-8.12-bin.zip',
  javaVersion = '17.0.9',
  gradleVersion = '8.12'
} = {}) {
  const wrapperDir = path.join(projectRoot, 'gradle', 'wrapper');
  await fs.mkdir(wrapperDir, { recursive: true });
  const shared = path.join(wrapperDir, 'fake-gradle-wrapper.cjs');
  await fs.writeFile(shared, `'use strict';\n${script}\n`, 'utf8');
  await fs.writeFile(path.join(wrapperDir, 'gradle-wrapper.jar'), 'fake-gradle-wrapper-jar\n');
  const propertyLine = distributionUrl.startsWith('distributionUrl=')
    ? distributionUrl
    : `distributionUrl=${distributionUrl}`;
  const properties = path.join(wrapperDir, 'gradle-wrapper.properties');
  await fs.writeFile(properties, `${propertyLine}\n`);

  const posixWrapper = path.join(projectRoot, 'gradlew');
  await fs.writeFile(posixWrapper, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(shared)} "$@"\n`, { mode: 0o755 });
  const batchWrapper = path.join(projectRoot, 'gradlew.bat');
  await fs.writeFile(batchWrapper, `@echo off\r\n"${process.execPath}" "${shared}" %*\r\nexit /b %ERRORLEVEL%\r\n`, 'utf8');

  if (binDir) {
    await writeFakeCommand(binDir, 'java', `
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('-version') || args.includes('--version')) {
  process.stderr.write('openjdk version ${javaVersion} 2024-01-16\\nOpenJDK Runtime Environment (fake)\\n');
  process.exit(0);
}
const marker = args.indexOf('org.gradle.wrapper.GradleWrapperMain');
if (marker >= 0) {
  const taskArgs = args.slice(marker + 1);
  const result = spawnSync(process.execPath, [${JSON.stringify(shared)}, ...taskArgs], { stdio: 'inherit' });
  process.exit(result.status === null ? 1 : result.status);
}
process.stderr.write('Fake java: unexpected invocation ' + args.join(' ') + '\\n');
process.exit(2);
`);
    await writeFakeCommand(binDir, 'gradle', `
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-version')) {
  process.stdout.write('Gradle ${gradleVersion}\\n');
  process.exit(0);
}
process.stderr.write('Fake system Gradle must not execute project tasks: ' + args.join(' ') + '\\n');
process.exit(3);
`);
  }

  return {
    shared,
    posixWrapper,
    batchWrapper,
    jar: path.join(wrapperDir, 'gradle-wrapper.jar'),
    properties
  };
}
