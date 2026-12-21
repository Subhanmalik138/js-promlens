import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { queryInstant, queryRange } from "../src/evaluator.js";

function seededStore() {
  const store = new Store();
  const add = (labels, t, v) => store.addSample(labels, t, v);
  for (const [job, instance, v] of [
    ["api", "a1", 100], ["api", "a2", 300], ["web", "w1", 50],
  ]) {
    add({ __name__: "http_requests", job, instance }, 1000, v);
  }
  add({ __name__: "up", job: "api", instance: "a1" }, 1000, 1);
  add({ __name__: "up", job: "api", instance: "a2" }, 1000, 0);
  add({ __name__: "up", job: "web", instance: "w1" }, 1000, 1);
  add({ __name__: "capacity", job: "api" }, 1000, 1000);
  add({ __name__: "capacity", job: "web" }, 1000, 500);
  return store;
}

const values = (result) => result.samples.map((s) => s.v).sort((a, b) => a - b);

test("scalar arithmetic, precedence and bool comparisons", () => {
  const store = seededStore();
  assert.equal(queryInstant(store, "1 + 2 * 3", 1000).v, 7);
  assert.equal(queryInstant(store, "-2^2", 1000).v, -4);
  assert.equal(queryInstant(store, "2^-2", 1000).v, 0.25);
  assert.equal(queryInstant(store, "5 > bool 3", 1000).v, 1);
  assert.throws(() => queryInstant(store, "5 > 3", 1000), /bool modifier/);
  assert.equal(queryInstant(store, "1 / 0", 1000).v, Infinity);
});

test("selector staleness, offset and @ modifier", () => {
  const store = seededStore();
  assert.equal(queryInstant(store, "up", 1100).samples.length, 3);
  assert.equal(queryInstant(store, "up", 2000).samples.length, 0); // stale
  assert.equal(queryInstant(store, "up offset 1000s", 2000).samples.length, 3);
  assert.equal(queryInstant(store, "up @ 1000", 5000).samples.length, 3);
  assert.equal(queryInstant(store, "up @ 1000 offset 60s", 5000).samples.length, 0);
});

test("aggregations group by and without", () => {
  const store = seededStore();
  const byJob = queryInstant(store, "sum by (job) (http_requests)", 1000);
  assert.deepEqual(
    byJob.samples.map((s) => [s.labels.job, s.v]),
    [["api", 400], ["web", 50]],
  );
  const avg = queryInstant(store, "avg without (instance) (http_requests)", 1000);
  assert.deepEqual(avg.samples.map((s) => [s.labels.job, s.v]), [["api", 200], ["web", 50]]);
  assert.equal(queryInstant(store, "count(up)", 1000).samples[0].v, 3);
  assert.equal(queryInstant(store, "sum(up)", 1000).samples[0].v, 2);
  const top = queryInstant(store, "topk(2, http_requests)", 1000);
  assert.deepEqual(values(top), [100, 300]);
  assert.equal(top.samples[0].labels.__name__, "http_requests"); // topk keeps labels
  const q = queryInstant(store, "quantile(0.5, http_requests)", 1000);
  assert.equal(q.samples[0].v, 100);
  const cv = queryInstant(store, 'count_values("state", up)', 1000);
  assert.deepEqual(cv.samples.map((s) => [s.labels.state, s.v]), [["0", 1], ["1", 2]]);
});

test("vector matching: default, on, ignoring and group_left", () => {
  const store = seededStore();
  // capacity has no instance label, so the default match finds nothing...
  assert.equal(queryInstant(store, "http_requests / capacity", 1000).samples.length, 0);
  // ...until matching is restricted to job, many-to-one via group_left.
  const ratio = queryInstant(store, "http_requests / on(job) group_left capacity", 1000);
  assert.deepEqual(values(ratio), [0.1, 0.1, 0.3]);
  assert.equal(ratio.samples[0].labels.__name__, undefined);
  assert.ok(ratio.samples.every((s) => s.labels.instance));
  // Many-to-many without a group modifier is an error, as in Prometheus.
  assert.throws(
    () => queryInstant(store, "http_requests / on(job) capacity", 1000),
    /many-to-many/,
  );
  const joined = queryInstant(store, "http_requests * ignoring(instance) group_left capacity", 1000);
  assert.equal(joined.samples.length, 3);
});

test("comparison filters and set operators", () => {
  const store = seededStore();
  const upOnly = queryInstant(store, "up == 1", 1000);
  assert.equal(upOnly.samples.length, 2);
  assert.equal(upOnly.samples[0].labels.__name__, "up"); // filter keeps the name
  const boolForm = queryInstant(store, "up == bool 1", 1000);
  assert.deepEqual(values(boolForm), [0, 1, 1]);
  assert.equal(boolForm.samples[0].labels.__name__, undefined);

  const apiOnly = queryInstant(store, 'http_requests and on(instance) up == 1', 1000);
  assert.deepEqual(values(apiOnly), [50, 100]);
  const down = queryInstant(store, "http_requests unless on(instance) up == 1", 1000);
  assert.deepEqual(values(down), [300]);
  const either = queryInstant(store, 'up or on(__name__) http_requests{instance="a1"}', 1000);
  assert.equal(either.samples.length, 4); // 3 up + 1 unmatched http_requests
});

test("range queries evaluate on the step grid and cap resolution", () => {
  const store = new Store();
  for (let t = 0; t <= 600; t += 60) {
    store.addSample({ __name__: "gauge", job: "api" }, t, t / 60);
  }
  const result = queryRange(store, "gauge", 0, 600, 120);
  assert.equal(result.series.length, 1);
  assert.deepEqual(result.series[0].samples.map((s) => s.v), [0, 2, 4, 6, 8, 10]);
  assert.throws(() => queryRange(store, "gauge", 0, 100000, 1), /11,000 points/);
  assert.throws(() => queryRange(store, "gauge[5m]", 0, 600, 60), /must return a vector or scalar/);
});

test("type errors are reported, not silently coerced", () => {
  const store = seededStore();
  assert.throws(() => queryInstant(store, "http_requests[5m] + 1", 1000), /range vectors/);
  assert.throws(() => queryInstant(store, "sum(5)", 1000), /expects an instant vector/);
  assert.throws(() => queryInstant(store, "nosuchfn(up)", 1000), /unknown function/);
  assert.throws(() => queryInstant(store, '"a" + 1', 1000), /not allowed on strings/);
});
