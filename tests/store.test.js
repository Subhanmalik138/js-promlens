import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, compileMatcher } from "../src/store.js";
import { ingestExposition, parseExposition, renderExposition } from "../src/exposition.js";
import { parseDuration } from "../src/duration.js";

test("duration parsing follows Prometheus unit rules", () => {
  assert.equal(parseDuration("90s"), 90);
  assert.equal(parseDuration("1h30m"), 5400);
  assert.equal(parseDuration("2w3d"), 2 * 604800 + 3 * 86400);
  assert.equal(parseDuration("500ms"), 0.5);
  assert.throws(() => parseDuration("30m1h"), /decreasing order/);
  assert.throws(() => parseDuration("1h1h"), /decreasing order/);
  assert.throws(() => parseDuration("5x"), /invalid duration/);
  assert.throws(() => parseDuration(""), /invalid duration/);
});

test("store keeps samples sorted and rejects conflicting duplicates", () => {
  const store = new Store();
  const labels = { __name__: "up", job: "api" };
  store.addSample(labels, 100, 1);
  store.addSample(labels, 40, 0);
  store.addSample(labels, 100, 1); // identical re-scrape is a no-op
  assert.deepEqual(store.series.values().next().value.samples.map((s) => s.t), [40, 100]);
  assert.throws(() => store.addSample(labels, 100, 2), /duplicate sample/);
  assert.throws(() => store.addSample({ __name__: "9bad" }, 0, 1), /invalid metric name/);
});

test("instant lookup honours the 5m staleness lookback", () => {
  const store = new Store();
  store.addSample({ __name__: "up", job: "api" }, 1000, 1);
  const m = [compileMatcher({ name: "__name__", op: "=", value: "up" })];
  assert.equal(store.instant(m, 1299).length, 1);
  assert.equal(store.instant(m, 1300).length, 0); // exactly at the edge: stale
  assert.equal(store.instant(m, 999).length, 0);
});

test("regex matchers are fully anchored", () => {
  const m = compileMatcher({ name: "job", op: "=~", value: "api|web" });
  assert.equal(m.test("api"), true);
  assert.equal(m.test("apiary"), false);
  const neg = compileMatcher({ name: "job", op: "!~", value: "api" });
  assert.equal(neg.test("web"), true);
  assert.throws(() => compileMatcher({ name: "job", op: "=~", value: "(" }), /invalid regex/);
});

test("exposition parser handles HELP/TYPE, escapes, Inf/NaN and ms timestamps", () => {
  const text = [
    "# HELP http_requests_total Total requests.",
    "# TYPE http_requests_total counter",
    'http_requests_total{job="api",path="/a\\"b\\nc"} 1027 1700000000000',
    "temperature_celsius{room=\"lab\"} -4.5",
    "ratio +Inf",
    "broken NaN",
  ].join("\n");
  const { samples, help, types } = parseExposition(text, { defaultTimestamp: 42 });
  assert.equal(help.get("http_requests_total"), "Total requests.");
  assert.equal(types.get("http_requests_total"), "counter");
  assert.equal(samples[0].t, 1700000000);
  assert.equal(samples[0].labels.path, '/a"b\nc');
  assert.equal(samples[1].t, 42);
  assert.equal(samples[2].v, Infinity);
  assert.ok(Number.isNaN(samples[3].v));
});

test("exposition parser rejects broken scrapes with line numbers", () => {
  assert.throws(() => parseExposition("# TYPE x bogus\nx 1"), /line 1: unknown TYPE/);
  assert.throws(() => parseExposition("x 1\n# HELP x late"), /after its samples/);
  assert.throws(() => parseExposition("# HELP x a\n# HELP x b\nx 1"), /duplicate HELP/);
  assert.throws(() => parseExposition('x{a="1",a="2"} 1'), /duplicate label/);
  assert.throws(() => parseExposition("x notanumber"), /invalid sample value/);
  assert.throws(() => parseExposition("x 1 12.5"), /integer milliseconds/);
});

test("exposition round-trips through the store", () => {
  const store = new Store();
  const added = ingestExposition(
    store,
    '# HELP up Whether the target is up.\n# TYPE up gauge\nup{job="api"} 1 1700000000000\n',
  );
  assert.equal(added, 1);
  const rendered = renderExposition(store);
  assert.match(rendered, /# TYPE up gauge/);
  assert.match(rendered, /up\{job="api"\} 1 1700000000000/);
  assert.deepEqual(store.labelValues("job"), ["api"]);
  assert.deepEqual(store.stats(), { series: 1, samples: 1, metrics: 1 });
});
