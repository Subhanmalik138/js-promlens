import { PromQLError } from "./errors.js";
import { parseDuration } from "./duration.js";
import { parse } from "./parser.js";
import { queryInstant } from "./evaluator.js";
import { LABEL_NAME_RE, METRIC_NAME_RE, formatLabels, labelKey } from "./store.js";

/**
 * Recording and alerting rules, Prometheus-style.
 *
 * Rules are supplied as JSON (the shape mirrors the YAML rule file):
 *   { "groups": [{ "name": "example", "rules": [
 *       { "record": "job:http_requests:rate5m", "expr": "sum by (job) (rate(...))" },
 *       { "alert": "HighErrorRate", "expr": "... > 0.1", "for": "10m",
 *         "labels": { "severity": "page" },
 *         "annotations": { "summary": "{{ $labels.job }} error rate {{ $value }}" } }
 *   ]}] }
 *
 * Alert lifecycle: an alert whose expression starts returning a sample is
 * `pending`; once it has been continuously present for its `for` duration it
 * becomes `firing`; when the sample disappears a firing alert becomes
 * `resolved` (kept for 15 minutes so UIs can show it) and a pending alert is
 * dropped. Recording rules write their result back into the store.
 */
export function parseRules(input) {
  const doc = typeof input === "string" ? JSON.parse(input) : input;
  if (!doc || !Array.isArray(doc.groups)) {
    throw new PromQLError('rules document must be an object with a "groups" array');
  }
  return doc.groups.map((group, gi) => {
    if (!group.name) throw new PromQLError(`rule group ${gi} is missing a name`);
    if (!Array.isArray(group.rules)) throw new PromQLError(`rule group "${group.name}" has no rules array`);
    return {
      name: group.name,
      interval: group.interval ? parseDuration(group.interval) : null,
      rules: group.rules.map((rule) => validateRule(group.name, rule)),
    };
  });
}

function validateRule(groupName, rule) {
  const isAlert = typeof rule.alert === "string";
  const isRecord = typeof rule.record === "string";
  if (isAlert === isRecord) {
    throw new PromQLError(`rule in group "${groupName}" must set exactly one of "alert" or "record"`);
  }
  const name = isAlert ? rule.alert : rule.record;
  if (!METRIC_NAME_RE.test(name)) throw new PromQLError(`invalid rule name "${name}"`);
  if (typeof rule.expr !== "string" || rule.expr.trim() === "") {
    throw new PromQLError(`rule "${name}" is missing an expr`);
  }
  const ast = parse(rule.expr); // fail at load time, not at 3 a.m.
  const labels = rule.labels ?? {};
  for (const key of Object.keys(labels)) {
    if (!LABEL_NAME_RE.test(key)) throw new PromQLError(`rule "${name}": invalid label name "${key}"`);
  }
  return {
    kind: isAlert ? "alert" : "record",
    name,
    expr: rule.expr,
    ast,
    forSeconds: rule.for === undefined ? 0 : typeof rule.for === "number" ? rule.for : parseDuration(rule.for),
    labels: Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, String(v)])),
    annotations: rule.annotations ?? {},
    lastError: null,
    lastEvaluation: null,
  };
}

export class RuleEngine {
  constructor(store, groups) {
    this.store = store;
    this.groups = groups;
    this.alerts = new Map(); // labelKey -> alert state
  }

  /** Evaluate every rule once at time `t` (seconds). Returns a summary. */
  evaluate(t) {
    const errors = [];
    const recorded = [];
    const seenAlertKeys = new Set();

    for (const group of this.groups) {
      for (const rule of group.rules) {
        rule.lastEvaluation = t;
        try {
          const result = queryInstant(this.store, rule.ast, t);
          if (result.kind !== "vector") {
            throw new PromQLError(`rule "${rule.name}" expression must return a vector, got ${result.kind}`);
          }
          rule.lastError = null;
          if (rule.kind === "record") {
            let written = 0;
            for (const sample of result.samples) {
              const labels = { ...sample.labels, ...rule.labels, __name__: rule.name };
              if (this.store.addSample(labels, t, sample.v)) written += 1;
            }
            recorded.push({ name: rule.name, samples: written });
          } else {
            for (const sample of result.samples) {
              const { __name__, ...sampleLabels } = sample.labels;
              void __name__;
              const labels = { ...sampleLabels, ...rule.labels, alertname: rule.name };
              const key = labelKey(labels);
              seenAlertKeys.add(key);
              const existing = this.alerts.get(key);
              if (!existing || existing.state === "resolved") {
                this.alerts.set(key, {
                  labels,
                  annotations: renderAnnotations(rule.annotations, labels, sample.v),
                  state: rule.forSeconds <= 0 ? "firing" : "pending",
                  activeAt: t,
                  firingSince: rule.forSeconds <= 0 ? t : null,
                  resolvedAt: null,
                  value: sample.v,
                  expr: rule.expr,
                });
              } else {
                existing.value = sample.v;
                existing.annotations = renderAnnotations(rule.annotations, labels, sample.v);
                if (existing.state === "pending" && t - existing.activeAt >= rule.forSeconds) {
                  existing.state = "firing";
                  existing.firingSince = t;
                }
              }
            }
          }
        } catch (err) {
          rule.lastError = err.message;
          errors.push({ rule: rule.name, error: err.message });
        }
      }
    }

    // Alerts whose samples vanished: pending ones drop, firing ones resolve.
    for (const [key, alert] of this.alerts) {
      if (seenAlertKeys.has(key)) continue;
      if (alert.state === "pending") this.alerts.delete(key);
      else if (alert.state === "firing") {
        alert.state = "resolved";
        alert.resolvedAt = t;
      } else if (alert.state === "resolved" && t - alert.resolvedAt > 900) {
        this.alerts.delete(key);
      }
    }

    return { alerts: this.listAlerts(), recorded, errors };
  }

  listAlerts() {
    return [...this.alerts.values()].sort((a, b) =>
      formatLabels(a.labels) < formatLabels(b.labels) ? -1 : 1,
    );
  }

  ruleStatus() {
    return this.groups.map((group) => ({
      name: group.name,
      interval: group.interval,
      rules: group.rules.map((rule) => ({
        kind: rule.kind,
        name: rule.name,
        expr: rule.expr,
        forSeconds: rule.forSeconds,
        labels: rule.labels,
        lastError: rule.lastError,
        lastEvaluation: rule.lastEvaluation,
      })),
    }));
  }
}

export function renderAnnotations(annotations, labels, value) {
  const rendered = {};
  for (const [key, template] of Object.entries(annotations)) {
    rendered[key] = String(template)
      .replace(/\{\{\s*\$labels\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g, (_, name) => labels[name] ?? "")
      .replace(/\{\{\s*\$labels\s*\}\}/g, () => formatLabels(labels))
      .replace(/\{\{\s*\$value\s*\}\}/g, () => String(value));
  }
  return rendered;
}
