'use strict';

// NO_COLOR (https://no-color.org), evaluated once so every helper below can
// return '' when disabled instead of every call site branching on it.
const COLOR_ON = !(process.env.NO_COLOR && process.env.NO_COLOR !== '');

function fg(r, g, b) {
  return COLOR_ON ? `\x1b[38;2;${r};${g};${b}m` : '';
}

const RESET = COLOR_ON ? '\x1b[0m' : '';
const BOLD  = COLOR_ON ? '\x1b[1m' : '';
const DIM   = COLOR_ON ? '\x1b[2m' : '';

function colorsEnabled() { return COLOR_ON; }

// OSC (hyperlink) sequences are also stripped, not just SGR, since an
// unstripped OSC 8 link would corrupt width math.
const SGR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function stripAnsi(str) {
  return String(str == null ? '' : str).replace(OSC_RE, '').replace(SGR_RE, '');
}

// Strips what must never reach a terminal from foreign strings: control characters (ESC among
// them), so untrusted text cannot smuggle an escape sequence, and the characters that make text
// misleading without being control sequences. A bidirectional override (U+202E) reorders the
// text that FOLLOWS it on bidi-capable terminals, which here is the model name, the usage bars
// and the countdown. Zero-width and tag characters are invisible, so a name can be blank on
// screen or carry hidden text. ZWJ (U+200D), ZWNJ (U+200C) and the variation selectors are kept:
// emoji sequences and Persian text need them. Built from code points so that no invisible or
// bidirectional character appears literally in this source file.
const STRIPPED_RANGES = [
  [0x00, 0x1f], [0x7f, 0x9f], // C0 controls, DEL, C1 controls
  [0x061c, 0x061c], // Arabic letter mark
  [0x180e, 0x180e], // Mongolian vowel separator
  [0x200b, 0x200b], // zero-width space
  [0x200e, 0x200f], // left-to-right and right-to-left marks
  [0x2028, 0x2029], // line and paragraph separators
  [0x202a, 0x202e], // bidirectional embeddings and overrides
  [0x2060, 0x206f], // word joiner, invisible operators, bidirectional isolates, deprecated formats
  [0xfeff, 0xfeff], // byte order mark / zero-width no-break space
  [0xe0000, 0xe007f], // tag characters: invisible, and able to carry hidden text
];
const CONTROL_RE = (() => {
  const esc = (cp) => String.fromCharCode(92) + 'u{' + cp.toString(16) + '}';
  const body = STRIPPED_RANGES.map(([a, b]) => (a === b ? esc(a) : esc(a) + '-' + esc(b))).join('');
  return new RegExp('[' + body + ']', 'gu');
})();
function sanitize(str) {
  return String(str == null ? '' : str).replace(CONTROL_RE, '');
}

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

// Haiku with no effort data (Haiku 4.5, which has no effort parameter) keeps
// the flat blue it has always had. It is also the top of the Haiku 5.5 ramp.
const HAIKU_COLOR = [125, 184, 232];
// Neutral grey outside the wheel's hue sweep — for an unrecognized family,
// not a guessed color.
const UNKNOWN_COLOR = [160, 160, 160];

const MODEL_GRADIENTS = {
  // Deep blue at `low`, rising to HAIKU_COLOR at `max`. Stays in the blue
  // region so it flows into Sonnet low's cyan, and the darkest stop is no
  // dimmer on a dark terminal than Opus max.
  haiku: {
    low:    [61, 100, 232],
    medium: [77, 121, 232],
    high:   [93, 142, 232],
    xhigh:  [109, 163, 232],
    max:    [125, 184, 232],
  },
  sonnet: {
    low:    [92, 232, 208],
    medium: [74, 201, 140],
    high:   [122, 204, 61],
    xhigh:  [196, 204, 61],
    max:    [232, 178, 61],
  },
  opus: {
    low:    [232, 150, 61],
    medium: [232, 118, 61],
    high:   [232, 90, 61],
    xhigh:  [232, 67, 61],
    max:    [216, 32, 61],
  },
  fable: {
    low:    [232, 140, 200],
    medium: [232, 92, 179],
    high:   [196, 61, 232],
    xhigh:  [179, 0, 216],
    max:    [128, 0, 192],
  },
};

// Exported for tests; not used at render time.
const WHEEL = [
  ...EFFORT_ORDER.map((l) => MODEL_GRADIENTS.haiku[l]),
  ...EFFORT_ORDER.map((l) => MODEL_GRADIENTS.sonnet[l]),
  ...EFFORT_ORDER.map((l) => MODEL_GRADIENTS.opus[l]),
  ...EFFORT_ORDER.map((l) => MODEL_GRADIENTS.fable[l]),
];

// display_name format isn't guaranteed, so both id and displayName are checked.
function normalizeModelFamily(modelId, displayName) {
  const hay = `${modelId || ''} ${displayName || ''}`.toLowerCase();
  if (hay.includes('haiku')) return 'haiku';
  if (hay.includes('sonnet')) return 'sonnet';
  if (hay.includes('opus')) return 'opus';
  if (hay.includes('fable') || hay.includes('mythos')) return 'fable';
  return null;
}

// Never defaults — absent effort (e.g. Haiku) or a numeric token budget
// (subagent payload) must fall through to null, not a guessed level.
function normalizeEffortLevel(level) {
  if (level == null) return null;
  const lvl = String(level).toLowerCase().trim();
  return EFFORT_ORDER.includes(lvl) ? lvl : null;
}

// Defensive: steps down to the nearest defined level if a model lacks one
// (e.g. no `xhigh`). May never fire in practice.
function resolveGradientColor(family, level) {
  const table = MODEL_GRADIENTS[family];
  if (!table) return null;
  if (table[level]) return table[level];
  const idx = EFFORT_ORDER.indexOf(level);
  for (let i = idx - 1; i >= 0; i--) {
    if (table[EFFORT_ORDER[i]]) return table[EFFORT_ORDER[i]];
  }
  return table.high || null;
}

function colorForModelEffort(modelId, displayName, level) {
  const family = normalizeModelFamily(modelId, displayName);
  if (!family) return fg(...UNKNOWN_COLOR);

  const lvl = normalizeEffortLevel(level);
  // Haiku without effort data keeps its flat blue rather than guessing a level.
  if (family === 'haiku' && !lvl) return fg(...HAIKU_COLOR);

  // No recognized effort level: fall back to `high`. This is the usual case for
  // subagent rows, which rarely carry an effort level.
  const rgb = resolveGradientColor(family, lvl || 'high') || UNKNOWN_COLOR;
  return fg(...rgb);
}

function dangerStyle(pct) {
  if (!Number.isFinite(pct)) return null; // NaN would otherwise fall through to the 95+ branch
  if (pct < 50) return { color: fg(96, 200, 120),  bold: false, warn: false };
  if (pct < 70) return { color: fg(245, 196, 61),  bold: false, warn: false };
  if (pct < 85) return { color: fg(239, 159, 39),  bold: false, warn: false };
  if (pct < 95) return { color: fg(232, 67, 61),   bold: true,  warn: false };
  return          { color: fg(163, 45, 45),   bold: true,  warn: true  };
}

module.exports = {
  fg, RESET, BOLD, DIM, colorsEnabled, stripAnsi, sanitize,
  EFFORT_ORDER, WHEEL,
  colorForModelEffort, dangerStyle,
  normalizeModelFamily, normalizeEffortLevel,
};
