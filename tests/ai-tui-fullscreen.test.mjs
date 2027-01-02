import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'paxi-tui-fullscreen-'));
process.env.XDG_CONFIG_HOME = path.join(temp, 'config');
process.env.XDG_DATA_HOME = path.join(temp, 'data');

const { TerminalScreen, KeyReader, stylize } = await import('../src/ai/tui.mjs');
const { StudioRepl } = await import('../src/ai/repl.mjs');

function makeHarness({ columns = 80, rows = 24, env = {} } = {}) {
  const mergedEnv = { NO_COLOR: '', TERM: 'xterm-256color', ...env };
  const input = new EventEmitter();
  input.isTTY = true;
  input.setRawMode = () => {};
  input.resume = () => {};
  input.pause = () => {};

  const output = new EventEmitter();
  output.isTTY = true;
  output.columns = columns;
  output.rows = rows;
  output.chunks = [];
  output.write = (chunk) => { output.chunks.push(String(chunk)); return true; };

  const proc = new EventEmitter();
  proc.exit = () => {};

  const screen = new TerminalScreen({ input, output, env: mergedEnv, processRef: proc });
  const repl = new StudioRepl({ screen, env: mergedEnv, processRef: proc });
  return { input, output, proc, screen, repl };
}

function frameLines(screen) {
  return Array.from({ length: screen.size.rows }, (_, row) => screen.back.line(row));
}

function frameText(screen) {
  return frameLines(screen).join('\n');
}

async function typeKey(repl, name, extra = {}) {
  await repl.handleKey({ type: 'key', name, ...extra });
}

test('stylize.color supports ANSI strings, named colors, numeric codes and ignores invalid input', () => {
  const originalNoColor = process.env.NO_COLOR;
  const originalTerm = process.env.TERM;
  try {
    delete process.env.NO_COLOR;
    process.env.TERM = 'xterm-256color';

    const ansi = stylize.color('\x1b[31m')('x');
    assert.equal(ansi, '\x1b[31mx\x1b[0m');
    assert.equal(stylize.color('blue')('x'), '\x1b[34mx\x1b[0m');
    assert.equal(stylize.color(32)('x'), '\x1b[32mx\x1b[0m');
    assert.equal(stylize.color('#ff0000')('x'), '\x1b[38;2;255;0;0mx\x1b[0m');
    assert.equal(stylize.color(undefined)('x'), 'x');
    assert.equal(stylize.color('not-a-color')('x'), 'x');
    assert.equal(stylize.color({})('x'), 'x');

    process.env.NO_COLOR = '1';
    assert.equal(stylize.bold('x'), 'x');
    assert.equal(stylize.color('red')('x'), 'x');
    delete process.env.NO_COLOR;

    process.env.TERM = 'dumb';
    assert.equal(stylize.dim('x'), 'x');
    assert.equal(stylize.color(31)('x'), 'x');
  } finally {
    if (originalNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = originalNoColor;
    if (originalTerm === undefined) delete process.env.TERM;
    else process.env.TERM = originalTerm;
  }
});

test('typing / opens palette and deleting / hides it immediately with no residue', async () => {
  const { screen, repl } = makeHarness();
  repl.render();
  assert.ok(frameText(screen).includes('Type / for commands'));

  await typeKey(repl, 'char', { char: '/' });
  repl.render();
  let text = frameText(screen);
  assert.ok(text.includes('Commands'));
  assert.ok(text.includes('/connect'));
  assert.ok(text.includes('/help'));

  await typeKey(repl, 'char', { char: 'c' });
  await typeKey(repl, 'char', { char: 'o' });
  await typeKey(repl, 'char', { char: 'n' });
  await typeKey(repl, 'char', { char: 'n' });
  repl.render();
  text = frameText(screen);
  assert.ok(text.includes('/connect'));
  assert.ok(!text.includes('/session'));

  for (let i = 0; i < 5; i += 1) await typeKey(repl, 'backspace');
  assert.equal(repl.inputText, '');
  repl.render();
  text = frameText(screen);
  assert.ok(!text.includes('Commands'));
  assert.ok(!text.includes('/connect'));
  assert.ok(text.includes('Type / for commands'));
});

test('command output opens a page that replaces the main pane and Esc returns cleanly', async () => {
  const { screen, repl } = makeHarness();
  repl.addPaneLine('LEGACY_TRANSCRIPT_MARKER', 'info');
  repl.render();
  assert.ok(frameText(screen).includes('LEGACY_TRANSCRIPT_MARKER'));

  await repl.submitLine('/connect status');
  repl.render();
  assert.equal(repl.currentView().type, 'page');
  let text = frameText(screen);
  assert.ok(text.includes('/connect status'));
  assert.ok(text.includes('AI provider connections'));
  assert.ok(!text.includes('LEGACY_TRANSCRIPT_MARKER'));

  await typeKey(repl, 'escape');
  repl.render();
  assert.equal(repl.currentView().type, 'prompt');
  text = frameText(screen);
  assert.ok(text.includes('LEGACY_TRANSCRIPT_MARKER'));
  assert.ok(!text.includes('AI provider connections'));
  assert.ok(!text.includes('/connect status'));
});

test('welcome screen shows only branding, status and Type / for commands', () => {
  const { screen, repl } = makeHarness({ columns: 80, rows: 24 });
  repl.render();
  const text = frameText(screen);
  assert.ok(text.includes('Goke'));
  assert.ok(text.includes('Type / for commands'));
  assert.ok(!text.includes('Browse US and China'));
  assert.ok(!text.includes('/connect'));
  assert.ok(!text.includes('PAXI AI providers'));
  assert.ok(!text.includes('OpenAI'));
});

test('header renders on one line without overlap or concatenation at any width', () => {
  for (const columns of [80, 50, 30, 20]) {
    const { screen, repl } = makeHarness({ columns, rows: 24 });
    repl.cachedSettings = {
      defaultModel: 'a-very-long-model-id-that-would-overflow',
      activeAgent: 'builder-agent',
      variant: 'preview',
    };
    repl.render();
    const row0 = screen.back.line(0);
    assert.equal(row0.length, columns, `row width for ${columns} columns`);
    assert.ok(row0.startsWith('Goke'), `left brand starts row for ${columns}`);
    assert.ok(!/v\d+\.\d+\.\d+Build/.test(row0), `no concatenated header for ${columns}`);
    if (columns >= 50) assert.ok(row0.includes('Build'));
  }
});

test('/help opens inside its own bounded scrollable overlay and never dumps to transcript', async () => {
  const { screen, repl } = makeHarness({ columns: 34, rows: 10 });
  await repl.submitLine('/help');
  repl.render();
  assert.equal(repl.currentView().type, 'help');
  assert.equal(repl.pane.length, 0);
  let text = frameText(screen);
  assert.ok(text.includes('Help'));
  assert.ok(text.includes('/connect'));
  assert.ok(!text.includes('PAXI AI Studio commands:'));

  const initialSelected = repl.currentView().selected;
  await typeKey(repl, 'arrow-down');
  await typeKey(repl, 'pagedown');
  repl.render();
  assert.ok(repl.currentView().selected > initialSelected);

  await typeKey(repl, 'char', { char: 'c' });
  await typeKey(repl, 'char', { char: 'o' });
  await typeKey(repl, 'char', { char: 'n' });
  repl.render();
  text = frameText(screen);
  assert.ok(text.includes('/connect'));
  assert.ok(!text.includes('/session'));

  await typeKey(repl, 'escape');
  repl.render();
  assert.equal(repl.currentView().type, 'prompt');
  assert.ok(frameText(screen).includes('Type / for commands'));
});

test('render stays bounded and exception-free across normal, narrow and degenerate sizes', async () => {
  const sizes = [[80, 24], [40, 20], [20, 10], [5, 3], [1, 1], [0, 0]];
  for (const [columns, rows] of sizes) {
    const { screen, repl } = makeHarness({ columns, rows });
    assert.doesNotThrow(() => repl.render());
    await typeKey(repl, 'char', { char: '/' });
    assert.doesNotThrow(() => repl.render());
    repl.openHelp('');
    assert.doesNotThrow(() => repl.render());
    repl.modal = {
      type: 'select',
      title: 'Select',
      description: 'Choose one',
      descriptionLines: [],
      items: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }],
      selected: 0,
      resolve: () => {},
    };
    assert.doesNotThrow(() => repl.render());
    repl.modal = null;
    for (const row of frameLines(screen)) assert.equal(row.length, screen.size.columns);
  }
  const zero = makeHarness({ columns: 0, rows: 0 });
  assert.equal(zero.screen.size.columns, 80);
  assert.equal(zero.screen.size.rows, 24);
});

test('modal confirm returns typed text and prompt returns the current value', async () => {
  const { repl } = makeHarness();
  const confirmPromise = repl.runConfirm('Type yes to continue: ');
  for (const char of 'yes') await typeKey(repl, 'char', { char });
  await typeKey(repl, 'enter');
  assert.equal(await confirmPromise, 'yes');

  const promptPromise = repl.runPrompt({ title: 'Name', initialValue: 'abc' });
  assert.equal(repl.modal.value, 'abc');
  await typeKey(repl, 'enter');
  assert.equal(await promptPromise, 'abc');
});

test('TerminalScreen enters alternate screen, uses diff redraw and restores terminal', async () => {
  const { input, output, proc } = makeHarness();
  const screen = new TerminalScreen({ input, output, env: { NO_COLOR: '', TERM: 'xterm-256color' }, processRef: proc });
  screen.start();
  const enter = output.chunks.join('');
  assert.ok(enter.includes('\x1b[?1049h'));
  assert.ok(enter.includes('\x1b[?25l'));
  output.chunks.length = 0;

  screen.write(0, 'FIRST FRAME');
  screen.render();
  const first = output.chunks.join('');
  assert.ok(first.includes('FIRST FRAME'));
  output.chunks.length = 0;

  screen.render();
  assert.equal(output.chunks.join(''), '', 'unchanged frame should emit no redraw');

  screen.write(0, 'SECOND FRAME');
  screen.render();
  const second = output.chunks.join('');
  assert.ok(second.includes('SECOND FRAME'));
  assert.ok(!second.includes('FIRST FRAME'));

  screen.restore();
  const exit = output.chunks.join('');
  assert.ok(exit.includes('\x1b[?1049l'));
  assert.ok(exit.includes('\x1b[?25h'));
  assert.ok(exit.includes('\x1b[?2004l'));
});

test('StudioRepl.run restores terminal after Ctrl+C exit', async () => {
  const { input, output, repl } = makeHarness();
  const runPromise = repl.run();
  input.emit('data', Buffer.from('\x03'));
  const code = await runPromise;
  assert.equal(code, 0);
  const all = output.chunks.join('');
  assert.ok(all.includes('\x1b[?1049h'));
  assert.ok(all.includes('\x1b[?1049l'));
  assert.ok(all.includes('\x1b[?25h'));
});

test('active modal replaces the pane and Esc cancels back to prompt', async () => {
  const { screen, repl } = makeHarness();
  repl.addPaneLine('TRANSCRIPT_SHOULD_HIDE', 'info');
  repl.render();
  assert.ok(frameText(screen).includes('TRANSCRIPT_SHOULD_HIDE'));

  const selection = repl.runSelect({
    title: 'Pick provider',
    items: [{ id: 'openai', label: 'OpenAI' }, { id: 'local', label: 'Local' }],
  });
  repl.render();
  let text = frameText(screen);
  assert.ok(text.includes('Pick provider'));
  assert.ok(text.includes('OpenAI'));
  assert.ok(!text.includes('TRANSCRIPT_SHOULD_HIDE'));

  // Modal keys are scoped to the modal; Esc resolves null and restores prompt.
  await typeKey(repl, 'arrow-down');
  await typeKey(repl, 'escape');
  assert.equal(await selection, null);
  repl.render();
  text = frameText(screen);
  assert.ok(text.includes('TRANSCRIPT_SHOULD_HIDE'));
  assert.ok(!text.includes('Pick provider'));
  assert.equal(repl.currentView().type, 'prompt');

  const second = repl.runSelect({ title: 'Pick again', items: [{ id: 'a', label: 'Alpha' }] });
  await typeKey(repl, 'enter');
  assert.equal(await second, 'a');
});

test('resize updates buffer dimensions and schedules a redraw', async () => {
  const { output, screen, repl } = makeHarness({ columns: 80, rows: 24 });
  screen.start();
  repl.render();
  let scheduled = 0;
  const original = repl.requestRender.bind(repl);
  repl.requestRender = () => { scheduled += 1; return original(); };
  output.columns = 52;
  output.rows = 16;
  output.emit('resize');
  assert.equal(screen.size.columns, 52);
  assert.equal(screen.size.rows, 16);
  assert.equal(screen.back.columns, 52);
  assert.equal(screen.back.rows, 16);
  assert.ok(scheduled >= 1);
  repl.render();
  for (const row of frameLines(screen)) assert.equal(row.length, 52);
  if (repl.renderTimer) clearTimeout(repl.renderTimer);
  screen.restore();
  assert.ok(output.chunks.join('').includes('\x1b[?1049l'));
});

test('KeyReader parses arrows, split sequences, lone Esc and chunked paste', async () => {
  const keys = [];
  const pastes = [];
  const reader = new KeyReader(null);
  reader.onKey = (event) => keys.push(event);
  reader.onPaste = (event) => pastes.push(event);

  reader.feed('\x1b[A\x1b[1;5F\x1b[5~\x1bOQ');
  assert.deepEqual(keys.map((e) => e.name), ['arrow-up', 'ctrl-end', 'pageup', 'f2']);
  keys.length = 0;

  // A CSI sequence split across reads still resolves as one key.
  reader.feed('\x1b[');
  reader.feed('B');
  assert.deepEqual(keys.map((e) => e.name), ['arrow-down']);
  keys.length = 0;

  // A lone Esc resolves via the escape timer instead of being lost.
  reader.feed('\x1b');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(keys.map((e) => e.name), ['escape']);
  keys.length = 0;

  reader.feed('/abc\x1b[200~hel');
  reader.feed('lo world\x1b[201~');
  assert.deepEqual(pastes, [{ type: 'paste', text: 'hello world' }]);
  assert.deepEqual(keys.map((e) => e.char).join(''), '/abc');
  assert.equal(reader.buffer, '');
  reader.stop();
});

test.after(async () => { await fs.rm(temp, { recursive: true, force: true }); });
