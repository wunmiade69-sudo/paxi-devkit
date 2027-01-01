/**
 * PAXI AI Studio Terminal UI.
 *
 * Provides:
 *  - Alternate screen buffer (\x1b[?1049h / \x1b[?1049l)
 *  - Hidden cursor (\x1b[?25l / \x1b[?25h)
 *  - Bracketed paste (\x1b[?2004h / \x1b[?2004l)
 *  - ANSI diff renderer (no console.clear dumps)
 *  - KeyReader for arrow keys, editing keys, modifiers
 *  - SIGWINCH handling with 0x0 -> 80x24 fallback
 *  - Signal restoration on exit / SIGINT / SIGTERM / uncaughtException
 *  - NO_COLOR / TERM=dumb support
 */

import { VERSION } from '../lib/version.mjs';

const ANSI = {
  altScreenEnter: '\x1b[?1049h',
  altScreenExit: '\x1b[?1049l',
  clearScreen: '\x1b[2J',
  clearLine: '\x1b[2K',
  hideCursor: '\x1b[?25l',
  showCursor: '\x1b[?25h',
  home: '\x1b[H',
  bracketedPasteOn: '\x1b[?2004h',
  bracketedPasteOff: '\x1b[?2004l',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m'
};

const moduleColorEnabled = colorsEnabled(process.env);

function color(code) {
  return (text) => moduleColorEnabled ? `${code}${text}${ANSI.reset}` : text;
}
const stylize = {
  bold: (t) => moduleColorEnabled ? `${ANSI.bold}${t}${ANSI.reset}` : t,
  dim: (t) => moduleColorEnabled ? `${ANSI.dim}${t}${ANSI.reset}` : t,
  red: color(ANSI.red),
  green: color(ANSI.green),
  yellow: color(ANSI.yellow),
  blue: color(ANSI.blue),
  magenta: color(ANSI.magenta),
  cyan: color(ANSI.cyan),
  gray: color(ANSI.gray)
};

export function shouldUseTui({ noTui = false, input, output, env } = {}) {
  if (noTui) return false;
  if (!input?.isTTY || !output?.isTTY) return false;
  if (env && (env.NO_COLOR !== undefined && env.NO_COLOR !== '') || env.TERM === 'dumb') return false;
  return true;
}

export function colorsEnabled(env = process.env) {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.TERM === 'dumb') return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* Terminal size                                                      */
/* ------------------------------------------------------------------ */

export function terminalSize(output = process.stdout, input = process.stdin) {
  const rawCols = Number(output.columns) || Number(input.columns) || 0;
  const rawRows = Number(output.rows) || Number(input.rows) || 0;
  const columns = Number.isFinite(rawCols) && rawCols > 0 ? Math.max(20, Math.floor(rawCols)) : 80;
  const rows = Number.isFinite(rawRows) && rawRows > 0 ? Math.max(10, Math.floor(rawRows)) : 24;
  return { columns, rows };
}

/* ------------------------------------------------------------------ */
/* KeyReader                                                          */
/* ------------------------------------------------------------------ */

// Key event shapes: { type: 'key', name: 'enter'|'escape'|'tab'|'backspace'|'delete'|
//   'arrow-up'|'arrow-down'|'arrow-left'|'arrow-right'|'home'|'end'|'pageup'|'pagedown'|
//   'ctrl-c'|'ctrl-l'|'ctrl-u'|'ctrl-k'|'ctrl-w'|'ctrl-a'|'ctrl-e'|'ctrl-r'|'ctrl-d'|
//   'shift-tab'|'f1'..'f12', char?: string }
//   { type: 'paste', text: string }
//   { type: 'resize' }
//   { type: 'ctrl-d' } (arm/delete semantics handled by caller)

const ESC = '\x1b';
const CTRL_C = '\x03';
const CTRL_D = '\x04';
const CTRL_L = '\x0c';
const CTRL_U = '\x15';
const CTRL_K = '\x0b';
const CTRL_W = '\x17';
const CTRL_A = '\x01';
const CTRL_E = '\x05';
const CTRL_R = '\x12';
const BACKSPACE = '\u007f';

export class KeyReader {
  constructor(input) {
    this.input = input;
    this.buffer = '';
    this.pendingEscape = false;
    this.escapeTimer = null;
    this.onKey = null;
    this.onPaste = null;
    this.onResize = null;
    this.rawMode = false;
  }

  start() {
    if (this.rawMode) return;
    this.input.setRawMode?.(true);
    this.input.resume?.();
    this.input.on('data', (chunk) => this.feed(chunk.toString('utf8')));
    this.rawMode = true;
  }

  stop() {
    if (!this.rawMode) return;
    this.input.pause?.();
    this.input.setRawMode?.(false);
    this.rawMode = false;
    if (this.escapeTimer) { clearTimeout(this.escapeTimer); this.escapeTimer = null; }
  }

  feed(text) {
    // Bracketed paste detection
    const pasteStart = '\x1b[200~';
    const pasteEnd = '\x1b[201~';
    let remaining = text;
    while (remaining) {
      const startIdx = remaining.indexOf(pasteStart);
      if (startIdx !== -1) {
        // process anything before the paste as keys
        if (startIdx > 0) this.processKeys(remaining.slice(0, startIdx));
        const endIdx = remaining.indexOf(pasteEnd, startIdx + pasteStart.length);
        if (endIdx === -1) {
          // paste continues; buffer the rest
          this.buffer += remaining.slice(startIdx + pasteStart.length);
          return;
        }
        const pasteText = remaining.slice(startIdx + pasteStart.length, endIdx) + this.buffer;
        this.buffer = '';
        if (this.onPaste) this.onPaste({ type: 'paste', text: pasteText });
        remaining = remaining.slice(endIdx + pasteEnd.length);
        continue;
      }
      // any buffered paste text + remaining goes through key processing
      this.processKeys(this.buffer + remaining);
      this.buffer = '';
      return;
    }
  }

  processKeys(text) {
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      // If we're in an escape sequence collection
      if (this.pendingEscape) {
        this.buffer += ch;
        i += 1;
        this.tryResolveEscape();
        continue;
      }
      if (ch === ESC) {
        this.pendingEscape = true;
        this.buffer = ESC;
        i += 1;
        this.startEscapeTimer();
        continue;
      }
      // Control characters
      if (ch === CTRL_C) { this.emit({ type: 'key', name: 'ctrl-c' }); i += 1; continue; }
      if (ch === CTRL_D) { this.emit({ type: 'key', name: 'ctrl-d' }); i += 1; continue; }
      if (ch === CTRL_L) { this.emit({ type: 'key', name: 'ctrl-l' }); i += 1; continue; }
      if (ch === CTRL_U) { this.emit({ type: 'key', name: 'ctrl-u' }); i += 1; continue; }
      if (ch === CTRL_K) { this.emit({ type: 'key', name: 'ctrl-k' }); i += 1; continue; }
      if (ch === CTRL_W) { this.emit({ type: 'key', name: 'ctrl-w' }); i += 1; continue; }
      if (ch === CTRL_A) { this.emit({ type: 'key', name: 'ctrl-a' }); i += 1; continue; }
      if (ch === CTRL_E) { this.emit({ type: 'key', name: 'ctrl-e' }); i += 1; continue; }
      if (ch === CTRL_R) { this.emit({ type: 'key', name: 'ctrl-r' }); i += 1; continue; }
      // Printable / control
      if (ch === '\r' || ch === '\n') { this.emit({ type: 'key', name: 'enter' }); i += 1; continue; }
      if (ch === '\t') { this.emit({ type: 'key', name: 'tab' }); i += 1; continue; }
      if (ch === BACKSPACE || ch === '\x08') { this.emit({ type: 'key', name: 'backspace' }); i += 1; continue; }
      if (ch >= ' ') { this.emit({ type: 'key', name: 'char', char: ch }); i += 1; continue; }
      // Other control chars: ignore
      i += 1;
    }
  }

  startEscapeTimer() {
    if (this.escapeTimer) clearTimeout(this.escapeTimer);
    this.escapeTimer = setTimeout(() => {
      // Standalone Escape after 30ms
      if (this.pendingEscape && this.buffer === ESC) {
        this.pendingEscape = false;
        this.buffer = '';
        this.escapeTimer = null;
        this.emit({ type: 'key', name: 'escape' });
      }
    }, 30);
    this.escapeTimer.unref?.();
  }

  tryResolveEscape() {
    const buf = this.buffer;
    // CSI sequences: ESC [ ...
    if (buf.startsWith('\x1b[')) {
      const rest = buf.slice(2);
      // Bracketed paste start/end (standalone, not in paste mode)
      if (rest === '200~') { this.buffer = ''; this.pendingEscape = false; return; }
      if (rest === '201~') { this.buffer = ''; this.pendingEscape = false; return; }
      // Arrow keys: ESC [ A/B/C/D
      if (rest === 'A') { this.commitEscape({ type: 'key', name: 'arrow-up' }); return; }
      if (rest === 'B') { this.commitEscape({ type: 'key', name: 'arrow-down' }); return; }
      if (rest === 'C') { this.commitEscape({ type: 'key', name: 'arrow-right' }); return; }
      if (rest === 'D') { this.commitEscape({ type: 'key', name: 'arrow-left' }); return; }
      // Home/End: ESC [ 1 ~ / 4 ~  or  ESC [ H / F
      if (rest === '1~' || rest === 'H') { this.commitEscape({ type: 'key', name: 'home' }); return; }
      if (rest === '4~' || rest === 'F') { this.commitEscape({ type: 'key', name: 'end' }); return; }
      // PageUp/PageDown: ESC [ 5 ~ / 6 ~
      if (rest === '5~') { this.commitEscape({ type: 'key', name: 'pageup' }); return; }
      if (rest === '6~') { this.commitEscape({ type: 'key', name: 'pagedown' }); return; }
      // Delete: ESC [ 3 ~
      if (rest === '3~') { this.commitEscape({ type: 'key', name: 'delete' }); return; }
      // Shift+Tab: ESC [ Z
      if (rest === 'Z') { this.commitEscape({ type: 'key', name: 'shift-tab' }); return; }
      // Function keys: ESC [ 11 ~ .. 15 ~  (F1-F5), 17 ~ .. 20 ~ (F6-F9)
      const fnMatch = /^(\d+)~$/.exec(rest);
      if (fnMatch) {
        const n = Number(fnMatch[1]);
        if (n >= 11 && n <= 15) { this.commitEscape({ type: 'key', name: `f${n - 10}` }); return; }
        if (n >= 17 && n <= 20) { this.commitEscape({ type: 'key', name: `f${n - 11}` }); return; }
      }
      // ESC [ <number> ; ... could be more complex; keep buffering
      if (/^\d+([;]\d+)*$/.test(rest)) return; // still collecting
      // Unknown escape: emit escape
      this.commitEscape({ type: 'key', name: 'escape' });
      return;
    }
    // ESC O ... (application mode)
    if (buf.startsWith('\x1bO')) {
      const rest = buf.slice(2);
      const map = { A: 'arrow-up', B: 'arrow-down', C: 'arrow-right', D: 'arrow-left',
        H: 'home', F: 'end' };
      if (map[rest]) { this.commitEscape({ type: 'key', name: map[rest] }); return; }
    }
    // If buffer is getting long without matching, give up
    if (buf.length > 10) {
      this.commitEscape({ type: 'key', name: 'escape' });
    }
  }

  commitEscape(event) {
    this.pendingEscape = false;
    this.buffer = '';
    if (this.escapeTimer) { clearTimeout(this.escapeTimer); this.escapeTimer = null; }
    this.emit(event);
  }

  emit(event) {
    if (event.type === 'key' && event.name === 'resize' && this.onResize) this.onResize();
    else if (this.onKey) this.onKey(event);
  }
}

/* ------------------------------------------------------------------ */
/* Diff renderer                                                      */
/* ------------------------------------------------------------------ */

export class ScreenBuffer {
  constructor(columns, rows) {
    this.columns = columns;
    this.rows = rows;
    this.lines = Array(rows).fill('').map(() => ({ text: '', attr: {} }));
  }

  resize(columns, rows) {
    this.columns = columns;
    this.rows = rows;
    const old = this.lines;
    this.lines = Array(rows).fill('').map(() => ({ text: '', attr: {} }));
    const keep = Math.min(old.length, rows);
    for (let i = 0; i < keep; i += 1) this.lines[i] = old[i];
  }

  set(row, text, attr = {}) {
    if (row < 0 || row >= this.rows) return;
    this.lines[row] = { text: text.slice(0, this.columns), attr };
  }

  clear() {
    for (let i = 0; i < this.rows; i += 1) this.lines[i] = { text: '', attr: {} };
  }

  toAnsi(prevBuffer = null) {
    const out = [];
    out.push(ANSI.home);
    for (let row = 0; row < this.rows; row += 1) {
      const cur = this.lines[row];
      const prev = prevBuffer ? prevBuffer.lines[row] : null;
      if (prev && prev.text === cur.text && JSON.stringify(prev.attr) === JSON.stringify(cur.attr)) continue;
      // Move to row
      out.push(`\x1b[${row + 1};1H`);
      out.push(ANSI.clearLine);
      const style = [];
      if (cur.attr.bold) style.push(ANSI.bold);
      if (cur.attr.color) style.push(cur.attr.color);
      const prefix = style.length ? style.join('') : '';
      const suffix = style.length ? ANSI.reset : '';
      out.push(`${prefix}${cur.text}${suffix}`);
    }
    return out.join('');
  }
}

/* ------------------------------------------------------------------ */
/* TerminalScreen - full TUI lifecycle                                */
/* ------------------------------------------------------------------ */

export class TerminalScreen {
  constructor({ input = process.stdin, output = process.stdout, env = process.env, processRef = process } = {}) {
    this.input = input;
    this.output = output;
    this.env = env;
    this.processRef = processRef;
    this.colorEnabled = colorsEnabled(env);
    this.active = false;
    this.rawEnabled = false;
    this.size = terminalSize(output, input);
    this.reader = null;
    this.front = new ScreenBuffer(this.size.columns, this.size.rows);
    this.back = new ScreenBuffer(this.size.columns, this.size.rows);
    this.onResize = null;
    this._restoreScheduled = false;

    this._onExit = () => this.restore();
    this._onUncaught = (error) => { this.restore(); throw error; };
    this._onResize = () => this.handleResize();
    this._onKey = null;
    this._onPaste = null;
  }

  get isColorEnabled() { return this.colorEnabled; }

  handleResize() {
    const newSize = terminalSize(this.output, this.input);
    if (newSize.columns !== this.size.columns || newSize.rows !== this.size.rows) {
      this.size = newSize;
      this.front.resize(newSize.columns, newSize.rows);
      this.back.resize(newSize.columns, newSize.rows);
    }
    if (this.onResize) this.onResize(newSize);
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.rawEnabled = true;
    this.input.setRawMode?.(true);
    this.input.resume?.();
    this.writeRaw(`${ANSI.altScreenEnter}${ANSI.clearScreen}${ANSI.home}${ANSI.hideCursor}${ANSI.bracketedPasteOn}`);
    this.reader = new KeyReader(this.input);
    this.reader.onKey = (event) => {
      if (this._onKey) this._onKey(event);
    };
    this.reader.onPaste = (event) => {
      if (this._onPaste) this._onPaste(event);
    };
    this.reader.onResize = () => this.handleResize();
    this.reader.start();
    this.processRef.on('SIGINT', this._onSigInt);
    this.processRef.on('SIGTERM', this._onSigTerm);
    this.processRef.on('SIGHUP', this._onSigHup);
    this.processRef.on('uncaughtException', this._onUncaught);
    this.output.on('resize', this._onResize);
  }

  _onSigInt = () => { this.restore(); this.processRef.exit(130); };
  _onSigTerm = () => { this.restore(); this.processRef.exit(143); };
  _onSigHup = () => { this.restore(); this.processRef.exit(129); };

  stop() {
    this.restore();
  }

  restore() {
    if (!this.active && !this.rawEnabled) return;
    this.active = false;
    this.rawEnabled = false;
    try { this.reader?.stop(); } catch {}
    this.reader = null;
    this.writeRaw(`${ANSI.bracketedPasteOff}${ANSI.showCursor}${ANSI.altScreenExit}`);
    try { this.processRef.removeListener('SIGINT', this._onSigInt); } catch {}
    try { this.processRef.removeListener('SIGTERM', this._onSigTerm); } catch {}
    try { this.processRef.removeListener('SIGHUP', this._onSigHup); } catch {}
    try { this.processRef.removeListener('uncaughtException', this._onUncaught); } catch {}
    try { this.output.removeListener('resize', this._onResize); } catch {}
  }

  writeRaw(chunk) {
    this.output.write(chunk);
  }

  // Render the diff between front and back buffers, then swap.
  render() {
    if (!this.active) return;
    const diff = this.back.toAnsi(this.front);
    if (diff) this.writeRaw(diff);
    // Swap: front becomes current back
    const tmp = this.front;
    this.front = this.back;
    this.back = tmp;
    // Clear back for next frame
    this.back.clear();
  }

  // Write text into the back buffer at a given row.
  write(row, text, attr = {}) {
    this.back.set(row, text, attr);
  }

  clear() {
    this.back.clear();
  }

  // Convenience: fill the back buffer with lines.
  drawLines(lines, startRow = 0, attr = {}) {
    for (let i = 0; i < lines.length && startRow + i < this.back.rows; i += 1) {
      this.back.set(startRow + i, lines[i], attr);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Input line editor                                                  */
/* ------------------------------------------------------------------ */

export class LineEditor {
  constructor() {
    this.text = '';
    this.cursor = 0;
    this.history = [];
    this.historyIndex = -1;
    this.overwriteMode = false;
  }

  setText(text) { this.text = text; this.cursor = text.length; }

  insert(char) {
    this.text = this.text.slice(0, this.cursor) + char + this.text.slice(this.cursor);
    this.cursor += 1;
  }

  backspace() {
    if (this.cursor === 0) return;
    this.text = this.text.slice(0, this.cursor - 1) + this.text.slice(this.cursor);
    this.cursor -= 1;
  }

  delete() {
    if (this.cursor >= this.text.length) return;
    this.text = this.text.slice(0, this.cursor) + this.text.slice(this.cursor + 1);
  }

  moveLeft() { if (this.cursor > 0) this.cursor -= 1; }
  moveRight() { if (this.cursor < this.text.length) this.cursor += 1; }
  moveHome() { this.cursor = 0; }
  moveEnd() { this.cursor = this.text.length; }

  killLine() {
    this.text = this.text.slice(0, this.cursor);
  }

  killWord() {
    const before = this.text.slice(0, this.cursor);
    const trimmed = before.replace(/\s+$/, '');
    const lastSpace = trimmed.lastIndexOf(' ');
    this.text = (lastSpace === -1 ? '' : trimmed.slice(0, lastSpace + 1)) + this.text.slice(this.cursor);
    this.cursor = lastSpace === -1 ? 0 : lastSpace + 1;
  }

  killToEnd() {
    this.text = this.text.slice(0, this.cursor);
  }

  get display() {
    return { text: this.text, cursor: this.cursor };
  }

  historyPush(entry) {
    if (!entry || entry === this.history[this.history.length - 1]) return;
    this.history.push(entry);
    if (this.history.length > 500) this.history.shift();
    this.historyIndex = this.history.length;
  }

  historyPrev() {
    if (this.history.length === 0) return null;
    this.historyIndex = Math.max(0, this.historyIndex - 1);
    return this.history[this.historyIndex];
  }

  historyNext() {
    if (this.history.length === 0) return null;
    if (this.historyIndex >= this.history.length - 1) return '';
    this.historyIndex = Math.min(this.history.length - 1, this.historyIndex + 1);
    return this.history[this.historyIndex];
  }

  historyReset() { this.historyIndex = this.history.length; }
}

export { ANSI, stylize };
