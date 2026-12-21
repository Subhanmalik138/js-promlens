import { PromQLError } from "./errors.js";

export const KEYWORDS = new Set([
  "and", "or", "unless", "on", "ignoring", "group_left", "group_right",
  "offset", "bool", "by", "without", "atan2",
]);

const TWO_CHAR_OPS = ["==", "!=", ">=", "<=", "=~", "!~"];
const ONE_CHAR_OPS = new Set(["+", "-", "*", "/", "%", "^", "=", ">", "<", "@"]);

/**
 * Tokenize a PromQL expression.
 *
 * Token kinds: number, string, ident, duration, op, punct, eof.
 * Durations are lexed as one token ("1h30m") so the parser never has to
 * reassemble them, but only when they appear where a duration can start:
 * a bare number followed by a unit letter. `5m` inside `[5m]` is a duration,
 * while `5 * m` keeps `m` as an identifier because of the space and operator.
 */
export function tokenize(input) {
  const tokens = [];
  let i = 0;
  const push = (kind, value, pos) => tokens.push({ kind, value, pos });

  while (i < input.length) {
    const c = input[i];
    const pos = i;
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i += 1;
      continue;
    }
    if (c === "#") {
      while (i < input.length && input[i] !== "\n") i += 1;
      continue;
    }
    if ("()[]{},:".includes(c)) {
      push("punct", c, pos);
      i += 1;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (TWO_CHAR_OPS.includes(two)) {
      push("op", two, pos);
      i += 2;
      continue;
    }
    if (ONE_CHAR_OPS.has(c)) {
      push("op", c, pos);
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const [value, next] = lexString(input, i);
      push("string", value, pos);
      i = next;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(input[i + 1] ?? ""))) {
      const rest = input.slice(i);
      // Duration: digits+unit groups with no spaces, e.g. 90s, 1h30m, 500ms.
      const dur = /^(?:\d+(?:ms|s|m|h|d|w|y))+(?![0-9a-zA-Z_])/.exec(rest);
      if (dur && !/^\d+(?:\.\d+)?[eE]/.test(rest)) {
        push("duration", dur[0], pos);
        i += dur[0].length;
        continue;
      }
      const num = /^(?:0[xX][0-9a-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(rest);
      if (!num) throw new PromQLError(`invalid number`, pos);
      push("number", num[0], pos);
      i += num[0].length;
      continue;
    }
    if (/[a-zA-Z_:]/.test(c)) {
      const ident = /^[a-zA-Z_:][a-zA-Z0-9_:]*/.exec(input.slice(i))[0];
      push("ident", ident, pos);
      i += ident.length;
      continue;
    }
    throw new PromQLError(`unexpected character ${JSON.stringify(c)}`, pos);
  }
  push("eof", "", input.length);
  return tokens;
}

function lexString(input, start) {
  const quote = input[start];
  let i = start + 1;
  let out = "";
  if (quote === "`") {
    const end = input.indexOf("`", i);
    if (end === -1) throw new PromQLError("unterminated string", start);
    return [input.slice(i, end), end + 1];
  }
  while (i < input.length) {
    const c = input[i];
    if (c === quote) return [out, i + 1];
    if (c === "\n") throw new PromQLError("unterminated string", start);
    if (c === "\\") {
      const esc = input[i + 1];
      const simple = { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"', "'": "'", a: "\x07", b: "\b", f: "\f", v: "\v" };
      if (esc in simple) {
        out += simple[esc];
        i += 2;
      } else if (esc === "x") {
        const hex = input.slice(i + 2, i + 4);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new PromQLError("invalid \\x escape", i);
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else if (esc === "u") {
        const hex = input.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new PromQLError("invalid \\u escape", i);
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
      } else {
        throw new PromQLError(`invalid escape "\\${esc ?? ""}"`, i);
      }
      continue;
    }
    out += c;
    i += 1;
  }
  throw new PromQLError("unterminated string", start);
}
