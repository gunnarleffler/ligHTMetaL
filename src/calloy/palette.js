/**
 * palette.js — the semantic color keys (spec §9.4).
 *
 * The document stores keys, never hex. The stylesheet turns a key into a color, per theme, so
 * contrast stays a property of the CSS rather than of user input.
 */

export const PALETTE = [
  { key: 'pine', hue: 165 },
  { key: 'indigo', hue: 232 },
  { key: 'plum', hue: 300 },
  { key: 'amber', hue: 42 },
  { key: 'slate', hue: 215 },
  { key: 'rose', hue: 350 },
  { key: 'moss', hue: 100 },
  { key: 'teal', hue: 190 },
  { key: 'sand', hue: 36 },
  { key: 'violet', hue: 268 },
  { key: 'uncategorized', hue: null }, // neutral, always present, cannot be deleted
];

// Internal to this module: `isPaletteKey` below is the public question to ask,
// and §8 promises only `PALETTE`.
const PALETTE_KEYS = PALETTE.map((p) => p.key);

/** The built-in neutral category every unknown `categoryId` falls back to. */
export const NEUTRAL_KEY = 'uncategorized';

export function isPaletteKey(value) {
  return typeof value === 'string' && PALETTE_KEYS.includes(value);
}
