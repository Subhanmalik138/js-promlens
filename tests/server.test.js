import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Store } from "../src/store.js";
import { seedDemo } from "../src/demo.js";
import { createServer } from "../src/server.js";
import { RuleEngine, parseRules } from "../src/rules.js";

let server;
let base;
let store;

before(async () => {
  store = new Store();
  seedDemo(store);
  const ruleEngine = new RuleEngine(store, parseRules({
    groups: [{ name: "g", rules: [{ alert: "TargetDown", expr: "up == 0" }] }],
  }));
  ruleEngine.evaluate(1700000600);
  server = createServer({ store, ruleEngine });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function getJson(path) {
  const res = await fetch(base + path);
  return { status: res.status, body: await res.json() };
}

test("instant query API returns the Prometheus envelope", async () => {
  const { status, body } = await getJson(
    `/api/v1/query?query=${encodeURIComponent("sum by (job) (rate(http_requests_total[5m]))")}&time=1700000600`,
  );
  assert.equal(status, 200);
  assert.equal(body.status, "success");
  assert.equal(body.data.resultType, "vector");
  const api = body.data.result.find((r) => r.metric.job === "api");
  assert.equal(api.value[1], "10.5");
});

test("range query, series, labels and label values", async () => {
  const range = await getJson(
    `/api/v1/query_range?query=up&start=1700000000&end=1700000600&step=5m`,
  );
  assert.equal(range.body.data.resultType, "matrix");
  assert.equal(range.body.data.result.length, 3);
  assert.equal(range.body.data.result[0].values.length, 3);

  const series = await getJson(`/api/v1/series?match[]=${encodeURIComponent('up{job="api"}')}`);
  assert.equal(series.body.data.length, 2);

  const labels = await getJson("/api/v1/labels");
  assert.ok(labels.body.data.includes("job"));
  const values = await getJson("/api/v1/label/job/values");
  assert.deepEqual(values.body.data, ["api", "web"]);
});

test("import ingests exposition; alerts and rules are exposed", async () => {
  const res = await fetch(`${base}/api/v1/import`, {
    method: "POST",
    body: 'temperature_celsius{room="lab"} 21.5 1700000600000\n',
  });
  const body = await res.json();
  assert.equal(body.data.samplesAdded, 1);
  const query = await getJson("/api/v1/query?query=temperature_celsius&time=1700000600");
  assert.equal(query.body.data.result[0].value[1], "21.5");

  const alerts = await getJson("/api/v1/alerts");
  assert.equal(alerts.body.data.alerts.length, 1);
  assert.equal(alerts.body.data.alerts[0].state, "firing");
  const rules = await getJson("/api/v1/rules");
  assert.equal(rules.body.data.groups[0].rules[0].name, "TargetDown");
});

test("errors use the Prometheus error envelope", async () => {
  const bad = await getJson(`/api/v1/query?query=${encodeURIComponent("sum(")}`);
  assert.equal(bad.status, 400);
  assert.equal(bad.body.status, "error");
  assert.equal(bad.body.errorType, "bad_data");

  const missing = await getJson("/api/v1/query");
  assert.equal(missing.status, 400);
  assert.match(missing.body.error, /missing required parameter/);

  const notFound = await getJson("/api/v1/nope");
  assert.equal(notFound.status, 404);

  const healthy = await fetch(`${base}/-/healthy`);
  assert.match(await healthy.text(), /Healthy/);
  const metrics = await fetch(`${base}/metrics`);
  assert.match(await metrics.text(), /promlens_series \d+/);
});

test("CLI demo, query and check commands run end to end", () => {
  const demo = execFileSync("node", ["src/cli.js", "demo"], { encoding: "utf8" });
  assert.match(demo, /sum by \(job\) \(rate\(http_requests_total\[5m\]\)\)/);
  assert.match(demo, /\{job="api"\} 10\.5/);

  const check = execFileSync("node", ["src/cli.js", "check", "--expr", "sum by (job) (up)"], { encoding: "utf8" });
  assert.match(check, /sum by\(job\)\(up\)/);

  const query = execFileSync(
    "node",
    ["src/cli.js", "query", "--data", "examples/metrics.prom", "--expr", "up == 0", "--at", "1700000600"],
    { encoding: "utf8" },
  );
  assert.match(query, /web-1/);

  assert.throws(
    () => execFileSync("node", ["src/cli.js", "query", "--expr", "sum("], { encoding: "utf8", stdio: "pipe" }),
    (err) => err.status === 1,
  );
  assert.throws(
    () => execFileSync("node", ["src/cli.js", "bogus"], { encoding: "utf8", stdio: "pipe" }),
    (err) => err.status === 2,
  );
});
