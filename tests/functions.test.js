import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { queryInstant } from "../src/evaluator.js";
import { extrapolatedRate } from "../src/functions.js";

function counterStore() {
  const store = new Store();
  // 0 -> 600 over 300s, one sample a minute: a clean 2/s counter.
  for (let i = 0; i <= 5; i += 1) {
    store.addSample({ __name__: "requests_total", job: "api" }, 1000 + i * 60, i * 120);
  }
  return store;
}

test("rate/increase extrapolate to the window boundaries", () => {
  const store = counterStore();
  const rate = queryInstant(store, "rate(requests_total[5m])", 1300);
  assert.equal(rate.samples[0].v, 2);
  assert.equal(queryInstant(store, "increase(requests_total[5m])", 1300).samples[0].v, 600);
  assert.equal(queryInstant(store, "irate(requests_total[5m])", 1300).samples[0].v, 2);
  // One sample is never enough for a rate.
  assert.equal(queryInstant(store, "rate(requests_total[30s])", 1300).samples.length, 0);
});

test("rate corrects counter resets and caps extrapolation across gaps", () => {
  const samples = [
    { t: 0, v: 100 }, { t: 60, v: 160 }, { t: 120, v: 20 }, { t: 180, v: 80 },
  ];
  // Increase = (80-100) + 160 (reset) = 140 over the sampled 180s, window
  // exactly the samples: no extrapolation.
  assert.equal(extrapolatedRate(samples, 0, 180, true), 140);
  // A series that only covers the middle of a wide window is extrapolated by
  // half an average interval at the end, not across the whole gap; at the
  // start the counter already sits at 0, so there is nothing to extrapolate.
  const mid = [{ t: 1000, v: 0 }, { t: 1060, v: 60 }, { t: 1120, v: 120 }];
  const extrapolated = extrapolatedRate(mid, 0, 100000, true);
  assert.equal(extrapolated, 120 * ((120 + 0 + 30) / 120));
});

test("delta, changes, resets, deriv and predict_linear", () => {
  const store = new Store();
  const gauge = [10, 14, 12, 20];
  gauge.forEach((v, i) => store.addSample({ __name__: "queue", job: "api" }, i * 60, v));
  assert.equal(queryInstant(store, "delta(queue[3m])", 180).samples[0].v, 10);
  assert.equal(queryInstant(store, "idelta(queue[3m])", 180).samples[0].v, 8);
  assert.equal(queryInstant(store, "changes(queue[3m])", 180).samples[0].v, 3);
  assert.equal(queryInstant(store, "resets(queue[3m])", 180).samples[0].v, 1);

  const linear = new Store();
  for (let i = 0; i <= 4; i += 1) linear.addSample({ __name__: "disk", job: "api" }, i * 60, 100 + i * 6);
  assert.ok(Math.abs(queryInstant(linear, "deriv(disk[4m])", 240).samples[0].v - 0.1) < 1e-9);
  assert.ok(Math.abs(queryInstant(linear, "predict_linear(disk[4m], 600)", 240).samples[0].v - 184) < 1e-9);
});

test("*_over_time functions and subqueries", () => {
  const store = counterStore();
  assert.equal(queryInstant(store, "avg_over_time(requests_total[5m])", 1300).samples[0].v, 300);
  assert.equal(queryInstant(store, "max_over_time(requests_total[5m])", 1300).samples[0].v, 600);
  assert.equal(queryInstant(store, "count_over_time(requests_total[5m])", 1300).samples[0].v, 6);
  assert.equal(queryInstant(store, "last_over_time(requests_total[5m])", 1300).samples[0].v, 600);
  // Subquery: max of the 1m rate over the last 5m, evaluated every minute.
  const sub = queryInstant(store, "max_over_time(rate(requests_total[2m])[5m:1m])", 1300);
  assert.equal(sub.samples[0].v, 2);
});

test("histogram_quantile interpolates inside buckets", () => {
  const store = new Store();
  const buckets = [["0.1", 10], ["0.5", 40], ["1", 45], ["+Inf", 50]];
  for (const [le, count] of buckets) {
    store.addSample({ __name__: "latency_bucket", job: "api", le }, 1000, count);
  }
  // Median: rank 25 of 50, inside the 0.1-0.5 bucket (10..40 cumulative):
  // 0.1 + 0.4 * (15/30) = 0.3
  const median = queryInstant(store, "histogram_quantile(0.5, latency_bucket)", 1000);
  assert.ok(Math.abs(median.samples[0].v - 0.3) < 1e-9);
  assert.equal(median.samples[0].labels.le, undefined);
  // p99 lands in the +Inf bucket: Prometheus returns the highest finite bound.
  assert.equal(queryInstant(store, "histogram_quantile(0.99, latency_bucket)", 1000).samples[0].v, 1);
  assert.equal(queryInstant(store, "histogram_quantile(1.5, latency_bucket)", 1000).samples[0].v, Infinity);
});

test("absent synthesises labels from equality matchers", () => {
  const store = counterStore();
  assert.equal(queryInstant(store, "absent(requests_total)", 1000).samples.length, 0);
  const missing = queryInstant(store, 'absent(nonexistent{job="api"})', 1000);
  assert.equal(missing.samples[0].v, 1);
  assert.deepEqual(missing.samples[0].labels, { __name__: "nonexistent", job: "api" });
  const overTime = queryInstant(store, 'absent_over_time(nonexistent{job="api"}[5m])', 1000);
  assert.equal(overTime.samples.length, 1);
});

test("label_replace, label_join, sort and clamp", () => {
  const store = new Store();
  store.addSample({ __name__: "up", instance: "api-1:9090", job: "api" }, 1000, 1);
  store.addSample({ __name__: "up", instance: "web-1:9090", job: "web" }, 1000, 0);
  const replaced = queryInstant(
    store,
    'label_replace(up, "host", "$1", "instance", "([^:]+):.*")',
    1000,
  );
  assert.deepEqual(replaced.samples.map((s) => s.labels.host).sort(), ["api-1", "web-1"]);
  const joined = queryInstant(store, 'label_join(up, "id", "/", "job", "instance")', 1000);
  assert.ok(joined.samples.some((s) => s.labels.id === "api/api-1:9090"));
  const sorted = queryInstant(store, "sort(up)", 1000);
  assert.deepEqual(sorted.samples.map((s) => s.v), [0, 1]);
  const sortedDesc = queryInstant(store, "sort_desc(up)", 1000);
  assert.deepEqual(sortedDesc.samples.map((s) => s.v), [1, 0]);
  assert.throws(() => queryInstant(store, 'label_replace(up, "9bad", "x", "job", ".*")', 1000), /invalid destination/);
});

test("scalar/vector/time/timestamp and math functions", () => {
  const store = counterStore();
  assert.equal(queryInstant(store, "scalar(sum(requests_total))", 1300).v, 600);
  assert.ok(Number.isNaN(queryInstant(store, "scalar(requests_total)", 1300).v) === false);
  assert.equal(queryInstant(store, "time()", 1234).v, 1234);
  assert.equal(queryInstant(store, "vector(42)", 1000).samples[0].v, 42);
  assert.equal(queryInstant(store, "timestamp(requests_total)", 1350).samples[0].v, 1300);
  assert.equal(queryInstant(store, "ceil(vector(1.2))", 1000).samples[0].v, 2);
  assert.equal(queryInstant(store, "round(vector(-2.5))", 1000).samples[0].v, -3);
  assert.equal(queryInstant(store, "clamp(vector(15), 0, 10)", 1000).samples[0].v, 10);
  assert.ok(Number.isNaN(queryInstant(store, "clamp(vector(5), 10, 0)", 1000).samples[0].v));
  assert.throws(() => queryInstant(store, "rate(requests_total)", 1300), /must be a matrix/);
  assert.throws(() => queryInstant(store, "abs(5)", 1300), /must be a vector/);
});

test("date functions read UTC fields of sample values", () => {
  const store = counterStore();
  // 1700000000 = 2023-11-14T22:13:20Z, a Tuesday.
  assert.equal(queryInstant(store, "year(vector(1700000000))", 0).samples[0].v, 2023);
  assert.equal(queryInstant(store, "month(vector(1700000000))", 0).samples[0].v, 11);
  assert.equal(queryInstant(store, "day_of_week(vector(1700000000))", 0).samples[0].v, 2);
  assert.equal(queryInstant(store, "days_in_month(vector(1700000000))", 0).samples[0].v, 30);
  assert.equal(queryInstant(store, "hour()", 1700000000).samples[0].v, 22);
  void store;
});
