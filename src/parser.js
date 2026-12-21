import { PromQLError } from "./errors.js";
import { parseDuration } from "./duration.js";
import { tokenize } from "./lexer.js";

export const AGGREGATORS = new Set([
  "sum", "avg", "min", "max", "count", "stddev", "stdvar", "group",
  "quantile", "topk", "bottomk", "count_values",
]);
const PARAM_AGGREGATORS = new Set(["quantile", "topk", "bottomk", "count_values"]);
const COMPARISON_OPS = new Set(["==", "!=", ">", "<", ">=", "<="]);

/**
 * Recursive-descent PromQL parser.
 *
 * Precedence, loosest to tightest (Prometheus order):
 *   or  <  and/unless  <  comparison  <  + -  <  * / % atan2  <  unary  <  ^
 * `^` is right-associative and binds tighter than unary minus, so -2^2 = -4
 * and 2^-2 works. Postfix range `[5m]`, subquery `[5m:1m]`, `offset` and
 * `@` modifiers attach to selectors before any operator sees them.
 */
export function parse(input) {
  const parser = new Parser(tokenize(input), input);
  const expr = parser.parseOr();
  parser.expectEof();
  return expr;
}

class Parser {
  constructor(tokens, input) {
    this.tokens = tokens;
    this.input = input;
    this.i = 0;
  }

  peek() {
    return this.tokens[this.i];
  }

  next() {
    return this.tokens[this.i++];
  }

  error(message, token = this.peek()) {
    throw new PromQLError(message, token.pos);
  }

  isPunct(value) {
    const t = this.peek();
    return t.kind === "punct" && t.value === value;
  }

  isOp(value) {
    const t = this.peek();
    return t.kind === "op" && t.value === value;
  }

  isIdent(value) {
    const t = this.peek();
    return t.kind === "ident" && (value === undefined || t.value === value);
  }

  expectPunct(value) {
    if (!this.isPunct(value)) this.error(`expected "${value}", got ${describe(this.peek())}`);
    return this.next();
  }

  expectEof() {
    if (this.peek().kind !== "eof") this.error(`unexpected ${describe(this.peek())} after expression`);
  }

  parseOr() {
    let lhs = this.parseAnd();
    while (this.isIdent("or")) {
      const tok = this.next();
      const matching = this.parseMatching(tok, { allowGroup: false });
      const rhs = this.parseAnd();
      lhs = { type: "binary", op: "or", lhs, rhs, bool: false, matching, pos: tok.pos };
    }
    return lhs;
  }

  parseAnd() {
    let lhs = this.parseComparison();
    while (this.isIdent("and") || this.isIdent("unless")) {
      const tok = this.next();
      const matching = this.parseMatching(tok, { allowGroup: false });
      const rhs = this.parseComparison();
      lhs = { type: "binary", op: tok.value, lhs, rhs, bool: false, matching, pos: tok.pos };
    }
    return lhs;
  }

  parseComparison() {
    let lhs = this.parseAddSub();
    for (;;) {
      const t = this.peek();
      if (t.kind !== "op" || !COMPARISON_OPS.has(t.value)) return lhs;
      this.next();
      let bool = false;
      if (this.isIdent("bool")) {
        this.next();
        bool = true;
      }
      const matching = this.parseMatching(t, { allowGroup: true });
      const rhs = this.parseAddSub();
      lhs = { type: "binary", op: t.value, lhs, rhs, bool, matching, pos: t.pos };
    }
  }

  parseAddSub() {
    let lhs = this.parseMulDiv();
    for (;;) {
      const t = this.peek();
      if (t.kind !== "op" || (t.value !== "+" && t.value !== "-")) return lhs;
      this.next();
      const matching = this.parseMatching(t, { allowGroup: true });
      const rhs = this.parseMulDiv();
      lhs = { type: "binary", op: t.value, lhs, rhs, bool: false, matching, pos: t.pos };
    }
  }

  parseMulDiv() {
    let lhs = this.parseUnary();
    for (;;) {
      const t = this.peek();
      const isAtan2 = t.kind === "ident" && t.value === "atan2";
      if (!isAtan2 && !(t.kind === "op" && ["*", "/", "%"].includes(t.value))) return lhs;
      this.next();
      const matching = this.parseMatching(t, { allowGroup: true });
      const rhs = this.parseUnary();
      lhs = { type: "binary", op: t.value, lhs, rhs, bool: false, matching, pos: t.pos };
    }
  }

  parseUnary() {
    const t = this.peek();
    if (t.kind === "op" && (t.value === "-" || t.value === "+")) {
      this.next();
      return { type: "unary", op: t.value, expr: this.parseUnary(), pos: t.pos };
    }
    return this.parsePower();
  }

  parsePower() {
    const base = this.parsePostfix();
    if (this.isOp("^")) {
      const tok = this.next();
      const matching = this.parseMatching(tok, { allowGroup: true });
      // Exponent goes through parseUnary: right-associative, allows 2^-2.
      const exponent = this.parseUnary();
      return { type: "binary", op: "^", lhs: base, rhs: exponent, bool: false, matching, pos: tok.pos };
    }
    return base;
  }

  /** Optional `on(...)` / `ignoring(...)` plus `group_left/right(...)`. */
  parseMatching(opToken, { allowGroup }) {
    let matching = null;
    if (this.isIdent("on") || this.isIdent("ignoring")) {
      const kind = this.next().value;
      const labels = this.parseLabelList();
      matching = { on: kind === "on" ? labels : null, ignoring: kind === "ignoring" ? labels : [], group: null, include: [] };
    }
    if (this.isIdent("group_left") || this.isIdent("group_right")) {
      if (!allowGroup) this.error(`group_left/group_right not allowed with "${opToken.value}"`);
      const group = this.next().value === "group_left" ? "left" : "right";
      const include = this.isPunct("(") ? this.parseLabelList() : [];
      matching = matching ?? { on: null, ignoring: [], group: null, include: [] };
      matching.group = group;
      matching.include = include;
    }
    return matching;
  }

  parseLabelList() {
    this.expectPunct("(");
    const labels = [];
    if (!this.isPunct(")")) {
      for (;;) {
        const t = this.peek();
        if (t.kind !== "ident") this.error("expected a label name");
        this.next();
        labels.push(t.value);
        if (!this.isPunct(",")) break;
        this.next();
        if (this.isPunct(")")) break; // trailing comma
      }
    }
    this.expectPunct(")");
    if (new Set(labels).size !== labels.length) this.error("duplicate label in list");
    return labels;
  }

  parsePostfix() {
    let expr = this.parsePrimary();
    let sawOffset = false;
    let sawAt = false;
    for (;;) {
      if (this.isPunct("[")) {
        const open = this.next();
        const rangeTok = this.peek();
        if (rangeTok.kind !== "duration") this.error("expected a duration in range selector");
        this.next();
        const range = parseDuration(rangeTok.value, rangeTok.pos);
        let step = null;
        let isSubquery = false;
        if (this.isPunct(":")) {
          isSubquery = true;
          this.next();
          if (this.peek().kind === "duration") {
            step = parseDuration(this.next().value, rangeTok.pos);
          }
        }
        this.expectPunct("]");
        if (isSubquery) {
          expr = { type: "subquery", expr, range, step, pos: open.pos };
        } else {
          if (expr.type !== "selector") {
            this.error("range selector applies to a metric selector; use a subquery [range:step] for expressions", open);
          }
          expr = { type: "range", expr, range, pos: open.pos };
        }
        continue;
      }
      if (this.isIdent("offset")) {
        const tok = this.next();
        if (sawOffset) this.error("offset may only be set once", tok);
        sawOffset = true;
        this.requireSelectorLike(expr, "offset", tok);
        let sign = 1;
        if (this.isOp("-")) {
          this.next();
          sign = -1;
        } else if (this.isOp("+")) {
          this.next();
        }
        const durTok = this.peek();
        if (durTok.kind !== "duration") this.error("expected a duration after offset");
        this.next();
        expr = { type: "offset", expr, offset: sign * parseDuration(durTok.value, durTok.pos), pos: tok.pos };
        continue;
      }
      if (this.isOp("@")) {
        const tok = this.next();
        if (sawAt) this.error("@ modifier may only be set once", tok);
        sawAt = true;
        this.requireSelectorLike(expr, "@ modifier", tok);
        let at;
        if (this.isIdent("start") || this.isIdent("end")) {
          const kind = this.next().value;
          this.expectPunct("(");
          this.expectPunct(")");
          at = { kind };
        } else {
          const numTok = this.peek();
          if (numTok.kind !== "number") this.error("expected a timestamp, start() or end() after @");
          this.next();
          at = { kind: "timestamp", value: Number(numTok.value) };
        }
        expr = { type: "at", expr, at, pos: tok.pos };
        continue;
      }
      return expr;
    }
  }

  requireSelectorLike(expr, what, tok) {
    let inner = expr;
    while (inner.type === "offset" || inner.type === "at") inner = inner.expr;
    if (!["selector", "range", "subquery"].includes(inner.type)) {
      this.error(`${what} may only follow a vector/matrix selector or subquery`, tok);
    }
  }

  parsePrimary() {
    const t = this.peek();

    if (t.kind === "number") {
      this.next();
      return { type: "number", value: Number(t.value), pos: t.pos };
    }
    if (t.kind === "string") {
      this.next();
      return { type: "string", value: t.value, pos: t.pos };
    }
    if (this.isPunct("(")) {
      this.next();
      const expr = this.parseOr();
      this.expectPunct(")");
      return expr;
    }
    if (this.isPunct("{")) {
      return this.parseSelector(null);
    }
    if (t.kind === "ident") {
      if (t.value === "Inf") {
        this.next();
        return { type: "number", value: Infinity, pos: t.pos };
      }
      if (t.value === "NaN") {
        this.next();
        return { type: "number", value: NaN, pos: t.pos };
      }
      if (AGGREGATORS.has(t.value)) return this.parseAggregate();
      const after = this.tokens[this.i + 1];
      if (after?.kind === "punct" && after.value === "(") return this.parseCall();
      this.next();
      if (this.isPunct("{")) return this.parseSelector(t.value, t.pos);
      return this.makeSelector(t.value, [], t.pos);
    }
    this.error(`unexpected ${describe(t)}`);
  }

  parseCall() {
    const nameTok = this.next();
    this.expectPunct("(");
    const args = [];
    if (!this.isPunct(")")) {
      for (;;) {
        args.push(this.parseOr());
        if (!this.isPunct(",")) break;
        this.next();
      }
    }
    this.expectPunct(")");
    return { type: "call", name: nameTok.value, args, pos: nameTok.pos };
  }

  parseAggregate() {
    const nameTok = this.next();
    const op = nameTok.value;
    let grouping = null;
    let without = false;
    const readGrouping = () => {
      if (this.isIdent("by") || this.isIdent("without")) {
        if (grouping !== null) this.error("grouping may only be set once", nameTok);
        without = this.next().value === "without";
        grouping = this.parseLabelList();
      }
    };
    readGrouping();
    this.expectPunct("(");
    let param = null;
    let expr;
    if (PARAM_AGGREGATORS.has(op)) {
      param = this.parseOr();
      if (!this.isPunct(",")) this.error(`${op} expects two arguments`);
      this.next();
      expr = this.parseOr();
    } else {
      expr = this.parseOr();
    }
    this.expectPunct(")");
    readGrouping();
    return { type: "aggregate", op, param, expr, grouping: grouping ?? [], without, pos: nameTok.pos };
  }

  parseSelector(name, pos = this.peek().pos) {
    this.expectPunct("{");
    const matchers = [];
    if (!this.isPunct("}")) {
      for (;;) {
        const labelTok = this.peek();
        if (labelTok.kind !== "ident") this.error("expected a label name in selector");
        this.next();
        const opTok = this.peek();
        if (opTok.kind !== "op" || !["=", "!=", "=~", "!~"].includes(opTok.value)) {
          this.error(`expected a matcher operator after "${labelTok.value}"`);
        }
        this.next();
        const valueTok = this.peek();
        if (valueTok.kind !== "string") this.error("expected a quoted string in label matcher");
        this.next();
        matchers.push({ name: labelTok.value, op: opTok.value, value: valueTok.value });
        if (!this.isPunct(",")) break;
        this.next();
        if (this.isPunct("}")) break;
      }
    }
    this.expectPunct("}");
    return this.makeSelector(name, matchers, pos);
  }

  makeSelector(name, matchers, pos) {
    if (name !== null && matchers.some((m) => m.name === "__name__")) {
      throw new PromQLError("metric name must not be set twice", pos);
    }
    const all = name !== null
      ? [{ name: "__name__", op: "=", value: name }, ...matchers]
      : matchers;
    // Prometheus requires at least one matcher that cannot match the empty
    // string, otherwise the selector would scan every series ever ingested.
    const selective = all.some((m) => {
      if (m.op === "=") return m.value !== "";
      if (m.op === "=~") {
        try {
          return !new RegExp(`^(?:${m.value})$`).test("");
        } catch (err) {
          throw new PromQLError(`invalid regex in matcher: ${err.message}`, pos);
        }
      }
      return false;
    });
    if (!selective) {
      throw new PromQLError("vector selector must contain at least one non-empty matcher", pos);
    }
    for (const m of all) {
      if (m.op === "=~" || m.op === "!~") {
        try {
          new RegExp(m.value);
        } catch (err) {
          throw new PromQLError(`invalid regex in matcher: ${err.message}`, pos);
        }
      }
    }
    return { type: "selector", name, matchers: all, pos };
  }
}

function describe(token) {
  if (token.kind === "eof") return "end of input";
  return `${token.kind} ${JSON.stringify(token.value)}`;
}

/** Compact S-expression rendering of an AST, for `check` output and tests. */
export function astToString(node) {
  switch (node.type) {
    case "number": return String(node.value);
    case "string": return JSON.stringify(node.value);
    case "selector": {
      const rest = node.matchers
        .filter((m) => !(node.name && m.name === "__name__"))
        .map((m) => `${m.name}${m.op}${JSON.stringify(m.value)}`)
        .join(",");
      return `${node.name ?? ""}${rest ? `{${rest}}` : node.name ? "" : `{${node.matchers.map((m) => `${m.name}${m.op}${JSON.stringify(m.value)}`).join(",")}}`}`;
    }
    case "range": return `${astToString(node.expr)}[${node.range}s]`;
    case "subquery": return `${astToString(node.expr)}[${node.range}s:${node.step ?? ""}s]`;
    case "offset": return `(${astToString(node.expr)} offset ${node.offset}s)`;
    case "at": return `(${astToString(node.expr)} @ ${node.at.kind === "timestamp" ? node.at.value : `${node.at.kind}()`})`;
    case "unary": return `(${node.op}${astToString(node.expr)})`;
    case "binary": return `(${astToString(node.lhs)} ${node.op}${node.bool ? " bool" : ""} ${astToString(node.rhs)})`;
    case "call": return `${node.name}(${node.args.map(astToString).join(", ")})`;
    case "aggregate":
      return `${node.op}${node.without ? " without" : " by"}(${node.grouping.join(",")})(${node.param ? `${astToString(node.param)}, ` : ""}${astToString(node.expr)})`;
    default: return node.type;
  }
}
