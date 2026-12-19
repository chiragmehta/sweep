/** Named terminal keys mapped to ANSI / control escape sequences. */
export const TERMINAL_KEYS = {
  Enter: "\r",
  Tab: "\t",
  Escape: "\x1b",
  Backspace: "\x7f",
  Up: "\x1b[A",
  Down: "\x1b[B",
  Right: "\x1b[C",
  Left: "\x1b[D",
  Home: "\x1b[H",
  End: "\x1b[F",
  PageUp: "\x1b[5~",
  PageDown: "\x1b[6~",
  "Ctrl+C": "\x03",
  "Ctrl+D": "\x04",
  "Ctrl+Z": "\x1a",
  Space: " ",
} as const;

export type TerminalKey = keyof typeof TERMINAL_KEYS;

const LOWERCASE_KEYS = new Map<string, string>(
  Object.entries(TERMINAL_KEYS).map(([name, seq]) => [name.toLowerCase(), seq]),
);

/** Resolve a named terminal key to its escape sequence. */
export function resolveKey(key: string): string {
  const exact = Object.hasOwn(TERMINAL_KEYS, key) ? TERMINAL_KEYS[key as TerminalKey] : undefined;
  if (exact !== undefined) {
    return exact;
  }
  const normalized = LOWERCASE_KEYS.get(key.trim().toLowerCase());
  if (normalized !== undefined) {
    return normalized;
  }
  throw new Error(`Unknown terminal key "${key}"`);
}
