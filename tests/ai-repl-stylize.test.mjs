import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

// Test that stylize.color exists (fixes TypeError: stylize.color is not a function)
test('stylize.color is a function', async () => {
  const { stylize } = await import('../src/ai/tui.mjs');
  assert.equal(typeof stylize.color, 'function', 'stylize.color should be a function');
});

// Test StudioRepl.render does not throw with normal terminal dimensions
test('StudioRepl.render does not throw with normal terminal dimensions', async () => {
  const { StudioRepl } = await import('../src/ai/repl.mjs');
  const { TerminalScreen } = await import('../src/ai/tui.mjs');

  const input = new EventEmitter();
  input.isTTY = true;
  input.setRawMode = () => {};
  input.resume = () => {};
  input.pause = () => {};

  const output = new EventEmitter();
  output.isTTY = true;
  output.columns = 100;
  output.rows = 40;
  output.write = () => true;

  const proc = new EventEmitter();
  proc.exit = () => {};

  const screen = new TerminalScreen({ input, output, env: {}, processRef: proc });
  const repl = new StudioRepl({ screen, env: {}, processRef: proc });

  // Should not throw
  assert.doesNotThrow(() => repl.render());
  screen.restore();
});

// Test StudioRepl.render does not throw with narrow terminal dimensions (40 cols)
test('StudioRepl.render does not throw with narrow terminal dimensions (40 cols)', async () => {
  const { StudioRepl } = await import('../src/ai/repl.mjs');
  const { TerminalScreen } = await import('../src/ai/tui.mjs');

  const input = new EventEmitter();
  input.isTTY = true;
  input.setRawMode = () => {};
  input.resume = () => {};
  input.pause = () => {};

  const output = new EventEmitter();
  output.isTTY = true;
  output.columns = 40;
  output.rows = 20;
  output.write = () => true;

  const proc = new EventEmitter();
  proc.exit = () => {};

  const screen = new TerminalScreen({ input, output, env: {}, processRef: proc });
  const repl = new StudioRepl({ screen, env: {}, processRef: proc });

  // Should not throw
  assert.doesNotThrow(() => repl.render());
  screen.restore();
});

// Test StudioRepl.render does not throw with 0x0 terminal dimensions
test('StudioRepl.render does not throw with 0x0 terminal dimensions', async () => {
  const { StudioRepl } = await import('../src/ai/repl.mjs');
  const { TerminalScreen } = await import('../src/ai/tui.mjs');

  const input = new EventEmitter();
  input.isTTY = true;
  input.setRawMode = () => {};
  input.resume = () => {};
  input.pause = () => {};

  const output = new EventEmitter();
  output.isTTY = true;
  output.columns = 0;
  output.rows = 0;
  output.write = () => true;

  const proc = new EventEmitter();
  proc.exit = () => {};

  const screen = new TerminalScreen({ input, output, env: {}, processRef: proc });
  const repl = new StudioRepl({ screen, env: {}, processRef: proc });

  // Should not throw
  assert.doesNotThrow(() => repl.render());
  screen.restore();
});

// Test StudioRepl.render does not throw with 1x1 terminal dimensions
test('StudioRepl.render does not throw with 1x1 terminal dimensions', async () => {
  const { StudioRepl } = await import('../src/ai/repl.mjs');
  const { TerminalScreen } = await import('../src/ai/tui.mjs');

  const input = new EventEmitter();
  input.isTTY = true;
  input.setRawMode = () => {};
  input.resume = () => {};
  input.pause = () => {};

  const output = new EventEmitter();
  output.isTTY = true;
  output.columns = 1;
  output.rows = 1;
  output.write = () => true;

  const proc = new EventEmitter();
  proc.exit = () => {};

  const screen = new TerminalScreen({ input, output, env: {}, processRef: proc });
  const repl = new StudioRepl({ screen, env: {}, processRef: proc });

  // Should not throw
  assert.doesNotThrow(() => repl.render());
  screen.restore();
});
