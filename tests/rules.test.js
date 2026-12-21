import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { RuleEngine, parseRules } from "../src/rules.js";
import { queryInstant } from "../src/evaluator.js";

const RULES = {
  groups: [
    {
      name: "example",
      rules: [
        { record: "job:up:sum", expr: "sum by (job) (up)" },
        {
          alert: "TargetDown",
          expr: "up == 0",
          for: "2m",
          labels: { severity: "page" },
          annotations: { summary: "{{ $labels.job }}/{{ $labels.instance }} is down ({{ $value }})" },
        },
      ],
    },
  ],
};

function storeWithUp(value, t) {
  const store = new Store();
  store.addSample({ __name__: "up", job: "api", instance: "a1" }, t, value);
  return store;
}

test("recording rules write results back into the store", () => {
  const store = storeWithUp(1, 1000);
  const engine = new RuleEngine(store, parseRules(RULES));
  const { recorded, errors } = engine.evaluate(1000);
  assert.deepEqual(errors, []);
  assert.deepEqual(recorded, [{ name: "job:up:sum", samples: 1 }]);
  const result = queryInstant(store, "job:up:sum", 1000);
  assert.equal(result.samples[0].v, 1);
  assert.equal(result.samples[0].labels.job, "api");
});

test("alerts go pending -> firing after `for`, then resolved", () => {
  const store = storeWithUp(0, 1000);
  const engine = new RuleEngine(store, parseRules(RULES));

  let { alerts } = engine.evaluate(1000);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].state, "pending");
  assert.equal(alerts[0].labels.alertname, "TargetDown");
  assert.equal(alerts[0].labels.severity, "page");
  assert.equal(alerts[0].annotations.summary, "api/a1 is down (0)");

  store.addSample({ __name__: "up", job: "api", instance: "a1" }, 1060, 0);
  ({ alerts } = engine.evaluate(1060));
  assert.equal(alerts[0].state, "pending"); // 60s < 2m for

  store.addSample({ __name__: "up", job: "api", instance: "a1" }, 1120, 0);
  ({ alerts } = engine.evaluate(1120));
  assert.equal(alerts[0].state, "firing");
  assert.equal(alerts[0].firingSince, 1120);

  store.addSample({ __name__: "up", job: "api", instance: "a1" }, 1180, 1);
  ({ alerts } = engine.evaluate(1180));
  assert.equal(alerts[0].state, "resolved");
  assert.equal(alerts[0].resolvedAt, 1180);
});

test("pending alerts that clear early are dropped, not resolved", () => {
  const store = storeWithUp(0, 1000);
  const engine = new RuleEngine(store, parseRules(RULES));
  engine.evaluate(1000);
  store.addSample({ __name__: "up", job: "api", instance: "a1" }, 1030, 1);
  const { alerts } = engine.evaluate(1030);
  assert.equal(alerts.length, 0);
});

test("rule documents are validated at load time", () => {
  assert.throws(() => parseRules({}), /"groups" array/);
  assert.throws(
    () => parseRules({ groups: [{ name: "g", rules: [{ alert: "A", record: "r", expr: "up" }] }] }),
    /exactly one of/,
  );
  assert.throws(
    () => parseRules({ groups: [{ name: "g", rules: [{ alert: "A", expr: "sum(" }] }] }),
    /unexpected/,
  );
  assert.throws(
    () => parseRules({ groups: [{ name: "g", rules: [{ alert: "9bad", expr: "up" }] }] }),
    /invalid rule name/,
  );
});
