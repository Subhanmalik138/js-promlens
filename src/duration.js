import { PromQLError } from "./errors.js";

// Prometheus duration units, longest first so "ms" wins over "m".
export const DURATION_UNITS = [
  ["ms", 0.001],
  ["s", 1],
  ["m", 60],
  ["h", 3600],
  ["d", 86400],
  ["w", 604800],
  ["y", 31536000],
];

const UNIT_SECONDS = Object.fromEntries(DURATION_UNITS);
const UNIT_RANK = Object.fromEntries(DURATION_UNITS.map(([u], i) => [u, i]));

/**
 * Parse a Prometheus duration such as "90s", "1h30m" or "2w3d" into seconds.
 * Units must appear in decreasing order and may not repeat, matching
 * Prometheus: "30m1h" and "1h1h" are both rejected.
 */
export function parseDuration(text, pos = null) {
  if (typeof text !== "string" || text.length === 0) {
    throw new PromQLError(`invalid duration ${JSON.stringify(text)}`, pos);
  }
  let rest = text;
  let total = 0;
  let lastRank = Infinity;
  let parts = 0;
  while (rest.length > 0) {
    const m = /^(\d+)(ms|s|m|h|d|w|y)/.exec(rest);
    if (!m) throw new PromQLError(`invalid duration "${text}"`, pos);
    const [, amount, unit] = m;
    const rank = UNIT_RANK[unit];
    if (rank >= lastRank) {
      throw new PromQLError(
        `duration "${text}": units must be in decreasing order and not repeat`,
        pos,
      );
    }
    lastRank = rank;
    total += Number(amount) * UNIT_SECONDS[unit];
    rest = rest.slice(m[0].length);
    parts += 1;
  }
  if (parts === 0) throw new PromQLError(`invalid duration "${text}"`, pos);
  return total;
}

export function isDurationStart(text) {
  return /^\d+(ms|s|m|h|d|w|y)/.test(text);
}
