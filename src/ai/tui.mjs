/**
 * PAXI AI Studio Terminal UI.
 *
 * Full-screen, alternate-buffer TUI primitives:
 *  - Alternate screen lifecycle (enter/leave, hide/show cursor, raw mode)
 *  - Central cell-based ScreenBuffer (rows x columns)
 *  - Diff renderer emitting minimal ANSI cursor-move + cell deltas
 *  - KeyReader for arrows, editing keys, modifiers, bracketed paste
 *  - SIGWINCH / resize handling with 0x0 -> 80x24 fallback
 *  - Signal restoration on exit / SIGINT / SIGTERM / SIGHUP
 *  - NO_COLOR / TERM=dumb aware, dynamically evaluated color helpers
 *  - Bounded layout helpers (truncation with ellipsis, never wrapping)
 */

import { StringDecoder } from 'node:string_decoder';
import { VERSION } from '../lib/version.mjs';

const ANSI = {
  altScreenEnter: '\x1b[?1049h',
  altScreenExit: '\x1b[?1049l',
  clearScreen: '\x1b[2J',
  clearLine: '\x1b[2K',
  hideCursor: '\x1b[?25l',
  showCursor: '\x1b[?25h',
  home: '\x1b[H',
  wrapOff: '\x1b[?7l',
  wrapOn: '\x1b[?7h',
  bracketedPasteOn: '\x1b[?2004h',
  bracketedPasteOff: '\x1b[?2004l',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
  // Box drawing (light)
  boxH: '\u2500',
  boxV: '\u2502',
  boxTL: '\u250c',
  boxTR: '\u2510',
  boxBL: '\u2514',
  boxBR: '\u2518',
};

const SGR_COLORS = {
  black: 30, red: 31, green: 32, yellow: 33, blue: 34,
  magenta: 35, cyan: 36, white: 37, gray: 90, grey: 90,
  brightblack: 90, brightred: 91, brightgreen: 92, brightyellow: 93,
  brightblue: 94, brightmagenta: 95, brightcyan: 96, brightwhite: 97,
};

const SGR_RE = /^\x1b\[[0-9;]*m$/;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/* ------------------------------------------------------------------ */
/* Color / terminal detection                                         */
/* ------------------------------------------------------------------ */

export function colorsEnabled(env = process.env) {
  if (!env) return true;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (String(env.TERM || '').toLowerCase() === 'dumb') return false;
  return true;
}

export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '');
}

export function visibleWidth(text) {
  return [...stripAnsi(text)].length;
}

function normalizeColorCode(code) {
  if (code === undefined || code === null || code === '') return null;
  if (typeof code === 'number') {
    if (!Number.isFinite(code)) return null;
    const n = Math.trunc(code);
    if (n < 0 || n > 107) return null;
    return `\x1b[${n}m`;
  }
  if (typeof code !== 'string') return null;
  const value = code.trim();
  if (!value) return null;
  if (SGR_RE.test(value)) return value;
  const named = SGR_COLORS[value.toLowerCase()];
  if (named !== undefined) return `\x1b[${named}m`;
  if (/^\d{1,3}$/.test(value)) {
    const n = Number(value);
    if (n >= 0 && n <= 107) return `\x1b[${n}m`;
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `\x1b[38;2;${r};${g};${b}m`;
  }
  return null;
}

/** Create a color helper: code may be an ANSI SGR string, named color, numeric code or #hex. */
export function color(code) {
  const ansi = normalizeColorCode(code);
  return (text) => {
    const str = String(text ?? '');
    if (!ansi || !colorsEnabled(process.env)) return str;
    return `${ansi}${str}${ANSI.reset}`;
  };
}

function styleFn(ansi) {
  return (text) => {
    const str = String(text ?? '');
    return colorsEnabled(process.env) ? `${ansi}${str}${ANSI.reset}` : str;
  };
}

const stylize = {
  bold: styleFn(ANSI.bold),
  dim: styleFn(ANSI.dim),
  italic: styleFn(ANSI.italic),
  red: color(ANSI.red),
  green: color(ANSI.green),
  yellow: color(ANSI.yellow),
  blue: color(ANSI.blue),
  magenta: color(ANSI.magenta),
  cyan: color(ANSI.cyan),
  gray: color(ANSI.gray),
  white: color(ANSI.white),
  color,
};

export function shouldUseTui({ noTui = false, input, output, env } = {}) {
  if (noTui) return false;
  if (!input?.isTTY || !output?.isTTY) return false;
  if (env && env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env && String(env.TERM || '').toLowerCase() === 'dumb') return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* Terminal size / bounded layout helpers                             */
/* ------------------------------------------------------------------ */

export function terminalSize(output = process.stdout, input = process.stdin) {
  const rawCols = Number(output?.columns) || Number(input?.columns) || 0;
  const rawRows = Number(output?.rows) || Number(input?.rows) || 0;
  const columns = Number.isFinite(rawCols) && rawCols > 0 ? Math.max(1, Math.floor(rawCols)) : 80;
  const rows = Number.isFinite(rawRows) && rawRows > 0 ? Math.max(1, Math.floor(rawRows)) : 24;
  return { columns, rows };
}

/** Inner content width after safe side padding (never overflows). */
export function contentWidth(columns) {
  return Math.max(1, Math.floor(columns) - 4);
}

/** Truncate text to fit within maxCols, appending an ellipsis. ANSI-safe (strips escapes). */
export function fitText(text, maxCols) {
  const max = Math.max(0, Math.floor(Number(maxCols) || 0));
  if (max <= 0) return '';
  const chars = [...stripAnsi(text)];
  if (chars.length <= max) return stripAnsi(text);
  if (max === 1) return '…';
  return chars.slice(0, max - 1).join('') + '…';
}

/** Pad text to exactly width columns. */
export function padText(text, width, align = 'left') {
  const str = stripAnsi(text);
  const target = Math.max(0, Math.floor(width));
  const len = [...str].length;
  if (len >= target) return str;
  const pad = target - len;
  if (align === 'right') return ' '.repeat(pad) + str;
  if (align === 'center') {
    const left = Math.floor(pad / 2);
    const right = pad - left;
    return ' '.repeat(left) + str + ' '.repeat(right);
  }
  return str + ' '.repeat(pad);
}

/* ------------------------------------------------------------------ */
/* KeyReader                                                          */
/* ------------------------------------------------------------------ */

const ESC = '\x1b';
const CTRL_C = '\x03';
const CTRL_D = '\x04';
const CTRL_L = '\x0c';
const CTRL_O = '\x0f';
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
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.pasteBuffer = null;
    this.pendingEscape = false;
    this.escapeTimer = null;
    this.onKey = null;
    this.onPaste = null;
    this.onResize = null;
    this.onEnd = null;
    this.rawMode = false;
    this._ended = false;
    this._onData = (chunk) => this.feed(typeof chunk === 'string' ? chunk : this.decoder.write(chunk));
    this._onEnd = () => {
      if (this._ended) return;
      this._ended = true;
      if (this.onEnd) this.onEnd();
    };
  }

  start() {
    if (this.rawMode) return;
    this.rawMode = true;
    this._ended = false;
    this.input.setRawMode?.(true);
    this.input.resume?.();
    this.input.on('data', this._onData);
    this.input.on('end', this._onEnd);
  }

  stop() {
    if (!this.rawMode) return;
    this.rawMode = false;
    this.input.removeListener?.('data', this._onData);
    this.input.removeListener?.('end', this._onEnd);
    this.input.pause?.();
    this.input.setRawMode?.(false);
    if (this.escapeTimer) { clearTimeout(this.escapeTimer); this.escapeTimer = null; }
    this.pendingEscape = false;
    this.buffer = '';
    this.pasteBuffer = null;
  }

  feed(text) {
    if (!text) return;
    if (this.pasteBuffer !== null) {
      this.pasteBuffer += text;
      const endIdx = this.pasteBuffer.indexOf('\x1b[201~');
      if (endIdx === -1) return;
      const content = this.pasteBuffer.slice(0, endIdx);
      const rest = this.pasteBuffer.slice(endIdx + 6);
      this.pasteBuffer = null;
      if (content && this.onPaste) this.onPaste({ type: 'paste', text: content });
      if (rest) this.processKeys(rest);
      return;
    }
    this.processKeys(text);
  }

  processKeys(text) {
    if (!text) return;
    this.buffer += text;
    this._drain(false);
  }

  _clearEscapeState() {
    if (this.escapeTimer) { clearTimeout(this.escapeTimer); this.escapeTimer = null; }
    this.pendingEscape = false;
    this.buffer = '';
  }

  _drain(flush) {
    const s = this.buffer;
    this.buffer = '';
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === ESC) {
        if (s.startsWith('\x1b[200~', i)) {
          this._clearEscapeState();
          const after = i + 6;
          const endIdx = s.indexOf('\x1b[201~', after);
          if (endIdx === -1) {
            this.pasteBuffer = s.slice(after);
            return;
          }
          const content = s.slice(after, endIdx);
          if (content && this.onPaste) this.onPaste({ type: 'paste', text: content });
          i = endIdx + 6;
          continue;
        }
        const rest = s.slice(i);
        if (rest.length === 1) {
          if (flush) {
            this._clearEscapeState();
            this.emit({ type: 'key', name: 'escape' });
            i += 1;
            continue;
          }
          this.pendingEscape = true;
          this.buffer = rest;
          this.startEscapeTimer();
          return;
        }
        if (rest.startsWith('\x1b[')) {
          let j = i + 2;
          let complete = false;
          let invalid = false;
          while (j < s.length) {
            const code = s.charCodeAt(j);
            if (code >= 0x40 && code <= 0x7e) { complete = true; break; }
            if (code < 0x20 || code > 0x3f) { invalid = true; break; }
            j += 1;
          }
          if (invalid) {
            this._clearEscapeState();
            this.emit({ type: 'key', name: 'escape' });
            i += 1;
            continue;
          }
          if (!complete) {
            if (flush) {
              this._clearEscapeState();
              this.emit({ type: 'key', name: 'escape' });
              i += 1;
              continue;
            }
            this.pendingEscape = true;
            this.buffer = rest;
            this.startEscapeTimer();
            return;
          }
          const seq = s.slice(i, j + 1);
          this._clearEscapeState();
          const mapped = this._mapCsi(seq);
          if (mapped) this.emit(mapped);
          i = j + 1;
          continue;
        }
        if (rest.startsWith('\x1bO')) {
          if (rest.length < 3) {
            if (flush) {
              this._clearEscapeState();
              this.emit({ type: 'key', name: 'escape' });
              i += 1;
              continue;
            }
            this.pendingEscape = true;
            this.buffer = rest;
            this.startEscapeTimer();
            return;
          }
          const code = rest[2];
          const map = { A: 'arrow-up', B: 'arrow-down', C: 'arrow-right', D: 'arrow-left', H: 'home', F: 'end', P: 'f1', Q: 'f2', R: 'f3', S: 'f4' };
          this._clearEscapeState();
          if (map[code]) this.emit({ type: 'key', name: map[code] });
          i += 3;
          continue;
        }
        this._clearEscapeState();
        this.emit({ type: 'key', name: 'escape' });
        i += 1;
        continue;
      }
      const cp = s.codePointAt(i);
      const glyph = cp !== undefined ? String.fromCodePoint(cp) : ch;
      if (glyph === CTRL_C) { this.emit({ type: 'key', name: 'ctrl-c' }); i += 1; continue; }
      if (glyph === CTRL_D) { this.emit({ type: 'key', name: 'ctrl-d' }); i += 1; continue; }
      if (glyph === CTRL_L) { this.emit({ type: 'key', name: 'ctrl-l' }); i += 1; continue; }
      if (glyph === CTRL_O) { this.emit({ type: 'key', name: 'ctrl-o' }); i += 1; continue; }
      if (glyph === CTRL_U) { this.emit({ type: 'key', name: 'ctrl-u' }); i += 1; continue; }
      if (glyph === CTRL_K) { this.emit({ type: 'key', name: 'ctrl-k' }); i += 1; continue; }
      if (glyph === CTRL_W) { this.emit({ type: 'key', name: 'ctrl-w' }); i += 1; continue; }
      if (glyph === CTRL_A) { this.emit({ type: 'key', name: 'ctrl-a' }); i += 1; continue; }
      if (glyph === CTRL_E) { this.emit({ type: 'key', name: 'ctrl-e' }); i += 1; continue; }
      if (glyph === CTRL_R) { this.emit({ type: 'key', name: 'ctrl-r' }); i += 1; continue; }
      if (glyph === '\r' || glyph === '\n') { this.emit({ type: 'key', name: 'enter' }); i += 1; continue; }
      if (glyph === '\t') { this.emit({ type: 'key', name: 'tab' }); i += 1; continue; }
      if (glyph === BACKSPACE || glyph === '\x08') { this.emit({ type: 'key', name: 'backspace' }); i += 1; continue; }
      if (glyph >= ' ') { this.emit({ type: 'key', name: 'char', char: glyph }); i += glyph.length; continue; }
      i += glyph.length;
    }
    this._clearEscapeState();
  }

  _mapCsi(seq) {
    const body = seq.slice(2, -1);
    const final = seq[seq.length - 1];
    const simple = {
      A: 'arrow-up', B: 'arrow-down', C: 'arrow-right', D: 'arrow-left',
      H: 'home', F: 'end', Z: 'shift-tab', P: 'f1', Q: 'f2', R: 'f3', S: 'f4',
    };
    if (simple[final]) {
      if (body === '1;5' && final === 'H') return { type: 'key', name: 'ctrl-home' };
      if (body === '1;5' && final === 'F') return { type: 'key', name: 'ctrl-end' };
      if (body === '') return { type: 'key', name: simple[final] };
      return null;
    }
    if (final !== '~') return null;
    const parts = body.split(';');
    const num = Number(parts[0]);
    if (parts[1] === '5') {
      if (num === 1 || num === 7) return { type: 'key', name: 'ctrl-home' };
      if (num === 4 || num === 8) return { type: 'key', name: 'ctrl-end' };
    }
    if (num === 1 || num === 7) return { type: 'key', name: 'home' };
    if (num === 4 || num === 8) return { type: 'key', name: 'end' };
    if (num === 5) return { type: 'key', name: 'pageup' };
    if (num === 6) return { type: 'key', name: 'pagedown' };
    if (num === 3) return { type: 'key', name: 'delete' };
    if (num >= 11 && num <= 15) return { type: 'key', name: `f${num - 10}` };
    if (num >= 17 && num <= 20) return { type: 'key', name: `f${num - 11}` };
    return null;
  }

  startEscapeTimer() {
    if (this.escapeTimer) clearTimeout(this.escapeTimer);
    this.escapeTimer = setTimeout(() => {
      this.escapeTimer = null;
      if (!this.pendingEscape) return;
      this.pendingEscape = false;
      this.buffer = '';
      this.emit({ type: 'key', name: 'escape' });
    }, 30);
  }

  commitEscape(event) {
    this._clearEscapeState();
    this.emit(event);
  }

  emit(event) {
    if (event.type === 'key' && event.name === 'resize' && this.onResize) this.onResize();
    else if (this.onKey) this.onKey(event);
  }
}

/* ------------------------------------------------------------------ */
/* Cell-based screen buffer + diff renderer                           */
/* ------------------------------------------------------------------ */

function normalizeStyle(style) {
  if (!style) return null;
  const out = {};
  if (style.bold) out.bold = true;
  if (style.dim) out.dim = true;
  if (style.italic) out.italic = true;
  if (style.underline) out.underline = true;
  if (style.inverse) out.inverse = true;
  if (style.fg) out.fg = style.fg;
  if (style.bg) out.bg = style.bg;
  return Object.keys(out).length ? out : null;
}

function styleKey(style) {
  if (!style) return '';
  return `${style.bold ? 'b' : ''}${style.dim ? 'd' : ''}${style.italic ? 'i' : ''}${style.underline ? 'u' : ''}${style.inverse ? 'v' : ''}|${style.fg || ''}|${style.bg || ''}`;
}

function colorParam(value, background = false) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'number') return null;
  const str = String(value || '').trim();
  if (!str) return null;
  const named = SGR_COLORS[str.toLowerCase()];
  if (named !== undefined) return String(named + (background ? 10 : 0));
  if (/^\d{1,3}$/.test(str)) {
    const n = Number(str);
    return String(background ? n + 10 : n);
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(str);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `${background ? 48 : 38};2;${r};${g};${b}`;
  }
  if (SGR_RE.test(str)) {
    const inner = str.slice(2, -1);
    return inner || null;
  }
  return null;
}

function styleToSgr(style) {
  if (!style) return '';
  const params = [];
  if (style.bold) params.push('1');
  if (style.dim) params.push('2');
  if (style.italic) params.push('3');
  if (style.underline) params.push('4');
  if (style.inverse) params.push('7');
  const fg = colorParam(style.fg, false);
  if (fg) params.push(fg);
  const bg = colorParam(style.bg, true);
  if (bg) params.push(bg);
  return params.length ? `\x1b[${params.join(';')}m` : '';
}

function blankCell() {
  return { ch: ' ', style: null, key: '' };
}

export class ScreenBuffer {
  constructor(columns, rows, { colorEnabled = true } = {}) {
    this.columns = Math.max(0, Math.floor(columns) || 0);
    this.rows = Math.max(0, Math.floor(rows) || 0);
    this.colorEnabled = colorEnabled !== false;
    this.cells = [];
    this._allocate();
  }

  _allocate() {
    this.cells = Array.from({ length: this.rows }, () => {
      const row = new Array(this.columns);
      for (let c = 0; c < this.columns; c += 1) row[c] = blankCell();
      return row;
    });
  }

  resize(columns, rows) {
    const nextCols = Math.max(0, Math.floor(columns) || 0);
    const nextRows = Math.max(0, Math.floor(rows) || 0);
    if (nextCols === this.columns && nextRows === this.rows) return;
    const old = this.cells;
    const oldCols = this.columns;
    const oldRows = this.rows;
    this.columns = nextCols;
    this.rows = nextRows;
    this._allocate();
    const keepRows = Math.min(oldRows, nextRows);
    const keepCols = Math.min(oldCols, nextCols);
    for (let r = 0; r < keepRows; r += 1) {
      for (let c = 0; c < keepCols; c += 1) this.cells[r][c] = old[r][c];
    }
  }

  clear() {
    for (let r = 0; r < this.rows; r += 1) {
      for (let c = 0; c < this.columns; c += 1) this.cells[r][c] = blankCell();
    }
  }

  _style(attr) {
    const style = this.colorEnabled ? normalizeStyle(attr) : null;
    return { style, key: styleKey(style) };
  }

  set(row, text, attr = {}) {
    if (row < 0 || row >= this.rows) return;
    const { style, key } = this._style(attr);
    const chars = [...fitText(text, this.columns)];
    for (let c = 0; c < this.columns; c += 1) {
      const ch = chars[c] ?? ' ';
      this.cells[row][c] = { ch, style, key };
    }
  }

  put(row, col, text, style = null, maxWidth = null) {
    if (row < 0 || row >= this.rows) return 0;
    const { style: norm, key } = this._style(style);
    const start = Math.max(0, Math.floor(col) || 0);
    if (start >= this.columns) return 0;
    const available = this.columns - start;
    const limit = maxWidth !== null
      ? Math.max(0, Math.min(available, Math.floor(Number(maxWidth)) || 0))
      : available;
    if (limit <= 0) return 0;
    let chars = [...stripAnsi(text)];
    if (chars.length > limit) chars = [...fitText(chars.join(''), limit)];
    let c = start;
    let written = 0;
    for (const ch of chars) {
      if (c >= this.columns || written >= limit) break;
      const safe = (ch === '\n' || ch === '\r' || ch === '\t') ? ' ' : ch;
      this.cells[row][c] = { ch: safe, style: norm, key };
      c += 1;
      written += 1;
    }
    return written;
  }

  fill(row, col, ch, width, style = null) {
    if (row < 0 || row >= this.rows) return;
    const { style: norm, key } = this._style(style);
    const glyph = [...String(ch ?? ' ')][0] || ' ';
    const start = Math.max(0, Math.floor(col) || 0);
    const end = Math.min(this.columns, start + Math.max(0, Math.floor(width) || 0));
    for (let c = start; c < end; c += 1) this.cells[row][c] = { ch: glyph, style: norm, key };
  }

  line(row) {
    if (row < 0 || row >= this.rows) return '';
    return this.cells[row].map((cell) => cell.ch).join('');
  }

  toAnsi(prevBuffer = null) {
    const prev = prevBuffer;
    const sameDims = prev && prev.columns === this.columns && prev.rows === this.rows;
    const out = [];
    let activeKey = '';
    const changedAt = (cur, p) => (p
      ? (cur.ch !== p.ch || cur.key !== p.key)
      : (cur.ch !== ' ' || cur.key !== ''));
    for (let r = 0; r < this.rows; r += 1) {
      const curRow = this.cells[r];
      const prevRow = sameDims ? prev.cells[r] : null;
      let first = -1;
      let last = -1;
      for (let c = 0; c < this.columns; c += 1) {
        const changed = changedAt(curRow[c], prevRow ? prevRow[c] : null);
        if (changed) {
          if (first === -1) first = c;
          last = c;
        }
      }
      if (first === -1) continue;
      out.push(`\x1b[${r + 1};${first + 1}H`);
      for (let c = first; c <= last; c += 1) {
        const cell = curRow[c];
        if (cell.key !== activeKey) {
          if (activeKey !== '') out.push(ANSI.reset);
          if (cell.key !== '') out.push(styleToSgr(cell.style) || ANSI.reset);
          activeKey = cell.key;
        }
        out.push(cell.ch);
      }
    }
    if (activeKey !== '') out.push(ANSI.reset);
    return out.join('');
  }
}

/* ------------------------------------------------------------------ */
/* Box drawing helpers                                                */
/* ------------------------------------------------------------------ */

export function boxRow(columns, { left = ANSI.boxV, right = ANSI.boxV, fill = ' ', style = {} } = {}) {
  void style;
  const width = Math.max(0, Math.floor(columns) || 0);
  if (width <= 0) return '';
  if (width === 1) return left;
  const inner = [...String(fill ?? ' ')].slice(0, 1).join('').repeat(Math.max(0, width - 2));
  return `${left}${inner}${right}`;
}

export function boxBorder(columns, kind = 'top') {
  const width = Math.max(0, Math.floor(columns) || 0);
  if (width <= 0) return '';
  if (width === 1) return kind === 'bottom' ? ANSI.boxBL : ANSI.boxTL;
  const double = kind === 'double';
  const bottom = kind === 'bottom';
  const h = double ? '\u2550' : ANSI.boxH;
  const left = double ? '\u2554' : (bottom ? ANSI.boxBL : ANSI.boxTL);
  const right = double ? '\u2557' : (bottom ? ANSI.boxBR : ANSI.boxTR);
  return `${left}${h.repeat(width - 2)}${right}`;
}

export function boxContent(lines, columns, { pad = 1, contentColor = null } = {}) {
  const innerW = Math.max(1, columns - 2 - pad * 2);
  const padStr = ' '.repeat(pad);
  const out = [];
  out.push(stylize.dim(boxBorder(columns)));
  for (const line of lines) {
    const wrapped = wrapText(line, innerW);
    for (const wl of wrapped) {
      out.push(`${stylize.dim(ANSI.boxV)}${padStr}${stylize.color(contentColor || '')(fitText(wl, innerW))}${' '.repeat(Math.max(0, innerW - wl.length))}${padStr}${stylize.dim(ANSI.boxV)}`);
    }
  }
  out.push(stylize.dim(boxBorder(columns, 'bottom')));
  return out;
}

export function wrapText(text, width) {
  const max = Math.max(0, Math.floor(width) || 0);
  if (max <= 0) return [String(text ?? '')];
  const words = String(text ?? '').split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const trial = cur ? `${cur} ${w}` : w;
    if (trial.length <= max) cur = trial;
    else {
      if (cur) lines.push(cur);
      cur = w.length <= max ? w : w.slice(0, max);
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

/* ------------------------------------------------------------------ */
/* TerminalScreen - alternate-screen lifecycle + diff presentation     */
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
    this.front = new ScreenBuffer(this.size.columns, this.size.rows, { colorEnabled: this.colorEnabled });
    this.back = new ScreenBuffer(this.size.columns, this.size.rows, { colorEnabled: this.colorEnabled });
    this.onResize = null;
    this._needsFullRedraw = true;
    this._cursorHidden = true;
    this._cursorVisible = false;
    this._lastCursorRow = -1;
    this._lastCursorCol = -1;
    this._onKey = null;
    this._onPaste = null;
    this._onEnd = null;

    this._onExit = () => this.restore();
    this._onUncaught = (error) => { this.restore(); throw error; };
    this._onResize = () => this.handleResize();
    this._onSigInt = () => { this.restore(); this.processRef.exit?.(130); };
    this._onSigTerm = () => { this.restore(); this.processRef.exit?.(143); };
    this._onSigHup = () => { this.restore(); this.processRef.exit?.(129); };
  }

  get isColorEnabled() { return this.colorEnabled; }

  refreshSize() {
    const next = terminalSize(this.output, this.input);
    if (next.columns !== this.size.columns || next.rows !== this.size.rows) {
      this.size = next;
      this.front.resize(next.columns, next.rows);
      this.back.resize(next.columns, next.rows);
      this._needsFullRedraw = true;
    }
    return this.size;
  }

  handleResize() {
    const next = this.refreshSize();
    if (this.onResize) this.onResize(next);
  }

  start() {
    if (this.active) return;
    this.refreshSize();
    this.active = true;
    this.rawEnabled = true;
    this._needsFullRedraw = true;
    this.input.setRawMode?.(true);
    this.input.resume?.();
    this.writeRaw(`${ANSI.altScreenEnter}${ANSI.wrapOff}${ANSI.clearScreen}${ANSI.home}${ANSI.hideCursor}${ANSI.bracketedPasteOn}`);
    this._cursorHidden = true;
    this._cursorVisible = false;
    this._lastCursorRow = -1;
    this._lastCursorCol = -1;

    this.reader = new KeyReader(this.input);
    this.reader.onKey = (event) => { if (this._onKey) this._onKey(event); };
    this.reader.onPaste = (event) => { if (this._onPaste) this._onPaste(event); };
    this.reader.onResize = () => this.handleResize();
    this.reader.onEnd = () => { if (this._onEnd) this._onEnd(); };
    this.reader.start();

    this.processRef.on?.('SIGINT', this._onSigInt);
    this.processRef.on?.('SIGTERM', this._onSigTerm);
    this.processRef.on?.('SIGHUP', this._onSigHup);
    this.processRef.on?.('SIGWINCH', this._onResize);
    this.processRef.on?.('uncaughtException', this._onUncaught);
    this.processRef.on?.('exit', this._onExit);
    this.output.on?.('resize', this._onResize);
  }

  stop() {
    this.restore();
  }

  restore() {
    if (!this.active && !this.rawEnabled && !this.reader) return;
    this.active = false;
    this.rawEnabled = false;
    try { this.reader?.stop(); } catch {}
    this.reader = null;
    try {
      this.writeRaw(`${ANSI.bracketedPasteOff}${ANSI.wrapOn}${ANSI.showCursor}${ANSI.altScreenExit}`);
    } catch {}
    this._cursorHidden = false;
    this._cursorVisible = true;
    try { this.processRef.removeListener?.('SIGINT', this._onSigInt); } catch {}
    try { this.processRef.removeListener?.('SIGTERM', this._onSigTerm); } catch {}
    try { this.processRef.removeListener?.('SIGHUP', this._onSigHup); } catch {}
    try { this.processRef.removeListener?.('SIGWINCH', this._onResize); } catch {}
    try { this.processRef.removeListener?.('uncaughtException', this._onUncaught); } catch {}
    try { this.processRef.removeListener?.('exit', this._onExit); } catch {}
    try { this.output.removeListener?.('resize', this._onResize); } catch {}
  }

  writeRaw(chunk) {
    this.output.write(chunk);
  }

  render(cursor = null) {
    this.present(cursor);
  }

  present(cursor = null) {
    if (!this.active) return;
    let out = '';
    if (this._needsFullRedraw) {
      out += `${ANSI.clearScreen}${ANSI.home}`;
      this.front.clear();
      this._needsFullRedraw = false;
    }
    const diff = this.back.toAnsi(this.front);
    if (diff) out += diff;

    const hasCursor = cursor && cursor.visible !== false
      && Number.isInteger(cursor.row) && Number.isInteger(cursor.col)
      && this.size.rows > 0 && this.size.columns > 0;
    if (hasCursor) {
      if (!this._cursorVisible) { out += ANSI.showCursor; this._cursorVisible = true; this._cursorHidden = false; }
      const cr = Math.max(0, Math.min(this.size.rows - 1, cursor.row));
      const cc = Math.max(0, Math.min(this.size.columns - 1, cursor.col));
      if (cr !== this._lastCursorRow || cc !== this._lastCursorCol) {
        out += `\x1b[${cr + 1};${cc + 1}H`;
        this._lastCursorRow = cr;
        this._lastCursorCol = cc;
      }
    } else if (!this._cursorHidden) {
      out += ANSI.hideCursor;
      this._cursorHidden = true;
      this._cursorVisible = false;
    }

    if (out) this.writeRaw(out);
    const presented = this.back;
    const snapshot = this.front;
    this.front = presented;
    this.back = snapshot;
    // Keep the edit surface equal to the last presented frame so unchanged
    // cells are diffed away on the next present. Cell objects are replaced
    // (never mutated), so shallow row copies are sufficient.
    for (let r = 0; r < this.back.rows; r += 1) {
      this.back.cells[r] = this.front.cells[r].slice();
    }
  }

  write(row, text, attr = {}) {
    this.back.set(row, text, attr);
  }

  put(row, col, text, style = null, maxWidth = null) {
    return this.back.put(row, col, text, style, maxWidth);
  }

  fill(row, col, ch, width, style = null) {
    this.back.fill(row, col, ch, width, style);
  }

  clear() {
    this.back.clear();
  }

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
  }

  setText(text) { this.text = text; this.cursor = text.length; }

  insert(char) {
    this.text = this.text.slice(0, this.cursor) + char + this.text.slice(this.cursor);
    this.cursor += char.length;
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

  killLine() { this.text = this.text.slice(0, this.cursor); }

  killWord() {
    const before = this.text.slice(0, this.cursor);
    const trimmed = before.replace(/\s+$/, '');
    const lastSpace = trimmed.lastIndexOf(' ');
    this.text = (lastSpace === -1 ? '' : trimmed.slice(0, lastSpace + 1)) + this.text.slice(this.cursor);
    this.cursor = lastSpace === -1 ? 0 : lastSpace + 1;
  }

  killToEnd() { this.text = this.text.slice(0, this.cursor); }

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
