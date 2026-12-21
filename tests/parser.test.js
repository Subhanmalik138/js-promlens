import { test } from "node:test";
import assert from "node:assert/strict";
import { parse, astToString } from "../src/parser.js";
import { tokenize } from "../src/lexer.js";

test("lexer distinguishes durations from numbers and identifiers", () => {
  const kinds = tokenize("rate(x[1h30m]) + 5 * m").map((t) => `${t.kind}:${t.value}`);
  assert.ok(kinds.includes("duration:1h30m"));
  assert.ok(kinds.includes("number:5"));
  assert.ok(kinds.includes("ident:m"));
  assert.throws(() => tokenize("x $ y"), /unexpected character/);
  assert.throws(() => tokenize('"unterminated'), /unterminated string/);
});

test("operator precedence and associativity match PromQL", () => {
  assert.equal(astToString(parse("1 + 2 * 3")), "(1 + (2 * 3))");
  assert.equal(astToString(parse("a or b and c")), "(a or (b and c))");
  assert.equal(astToString(parse("-2^2")), "(-(2 ^ 2))");
  assert.equal(astToString(parse("2^3^2")), "(2 ^ (3 ^ 2))");
  assert.equal(astToString(parse("a > bool 5")), "(a > bool 5)");
  assert.equal(astToString(parse("a unless b")), "(a unless b)");
});

test("selectors, matchers and modifiers parse", () => {
  const sel = parse('http_requests_total{job=~"api|web",code!="500"}[5m] offset 1h');
  assert.equal(sel.type, "offset");
  assert.equal(sel.offset, 3600);
  assert.equal(sel.expr.type, "range");
  assert.equal(sel.expr.range, 300);
  assert.equal(sel.expr.expr.matchers.length, 3); // __name__ + job + code

  const at = parse("up @ 1700000000");
  assert.deepEqual(at.at, { kind: "timestamp", value: 1700000000 });
  assert.deepEqual(parse("up @ start()").at, { kind: "start" });

  const sub = parse("sum(rate(x[5m]))[10m:1m]");
  assert.equal(sub.type, "subquery");
  assert.equal(sub.range, 600);
  assert.equal(sub.step, 60);

  const bare = parse('{__name__="up",job="api"}');
  assert.equal(bare.name, null);
  assert.equal(bare.matchers.length, 2);
});

test("aggregation syntax works in both grouping positions", () => {
  const a = parse("sum by (job) (rate(x[5m]))");
  assert.deepEqual(a.grouping, ["job"]);
  assert.equal(a.without, false);
  const b = parse("avg(x) without (instance)");
  assert.deepEqual(b.grouping, ["instance"]);
  assert.equal(b.without, true);
  const q = parse("quantile(0.9, x)");
  assert.equal(q.param.value, 0.9);
  assert.throws(() => parse("quantile(x)"), /expects two arguments/);
  assert.throws(() => parse("sum by (a) (x) by (b)"), /grouping may only be set once/);
});

test("vector matching clauses parse", () => {
  const m = parse("a / on(job) group_left(code) b");
  assert.deepEqual(m.matching.on, ["job"]);
  assert.equal(m.matching.group, "left");
  assert.deepEqual(m.matching.include, ["code"]);
  const i = parse("a and ignoring(instance) b");
  assert.deepEqual(i.matching.ignoring, ["instance"]);
  assert.throws(() => parse("a and group_left b"), /not allowed/);
});

test("parser rejects malformed expressions with positions", () => {
  assert.throws(() => parse(""), /unexpected/);
  assert.throws(() => parse("sum("), /unexpected/);
  assert.throws(() => parse("x[5]"), /expected a duration/);
  assert.throws(() => parse("x{job=api}"), /quoted string/);
  assert.throws(() => parse('x{__name__="y"}'), /must not be set twice/);
  assert.throws(() => parse('{job=~".*"}'), /non-empty matcher/);
  assert.throws(() => parse('{job!="api"}'), /non-empty matcher/);
  assert.throws(() => parse('x{job=~"("}'), /invalid regex/);
  assert.throws(() => parse("x offset 5m offset 5m"), /offset may only be set once/);
  assert.throws(() => parse("(a + b) offset 5m"), /may only follow/);
  assert.throws(() => parse("a b"), /after expression/);
});
