import { IngestError } from "./errors.js";

export const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
export const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** Canonical identity of a label set: sorted `name="value"` pairs. */
export function labelKey(labels) {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}=${JSON.stringify(labels[k])}`)
    .join(",");
}

export function formatLabels(labels) {
  const name = labels.__name__ ?? "";
  const rest = Object.keys(labels)
    .filter((k) => k !== "__name__")
    .sort()
    .map((k) => `${k}=${JSON.stringify(labels[k])}`);
  return rest.length ? `${name}{${rest.join(",")}}` : name;
}

/** Compile one label matcher; regex matchers are fully anchored, as in PromQL. */
export function compileMatcher({ name, op, value }) {
  if (op === "=~" || op === "!~") {
    let re;
    try {
      re = new RegExp(`^(?:${value})$`);
    } catch (err) {
      throw new IngestError(`invalid regex for label "${name}": ${err.message}`);
    }
    return { name, op, value, test: (v) => (op === "=~" ? re.test(v) : !re.test(v)) };
  }
  if (op === "=") return { name, op, value, test: (v) => v === value };
  if (op === "!=") return { name, op, value, test: (v) => v !== value };
  throw new IngestError(`unknown matcher operator "${op}"`);
}

export function matchesAll(labels, matchers) {
  return matchers.every((m) => m.test(labels[m.name] ?? ""));
}

/**
 * In-memory time-series store.
 *
 * A series is identified by its full label set (including `__name__`).
 * Samples are kept sorted by timestamp; inserting a second, different value
 * at an existing timestamp is an error, mirroring Prometheus' rejection of
 * duplicate samples, while re-inserting the identical sample is a no-op so
 * re-scrapes and recording-rule replays stay idempotent.
 */
export class Store {
  constructor() {
    this.series = new Map(); // labelKey -> { labels, samples: [{t, v}] }
    this.help = new Map(); // metric name -> help text
    this.types = new Map(); // metric name -> counter|gauge|histogram|summary|untyped
  }

  addSample(labels, t, v) {
    if (!labels.__name__ || !METRIC_NAME_RE.test(labels.__name__)) {
      throw new IngestError(`invalid metric name ${JSON.stringify(labels.__name__)}`);
    }
    for (const [k, val] of Object.entries(labels)) {
      if (k !== "__name__" && !LABEL_NAME_RE.test(k)) {
        throw new IngestError(`invalid label name ${JSON.stringify(k)}`);
      }
      if (typeof val !== "string") throw new IngestError(`label "${k}" value must be a string`);
    }
    if (!Number.isFinite(t)) throw new IngestError("sample timestamp must be finite");
    const key = labelKey(labels);
    let s = this.series.get(key);
    if (!s) {
      s = { labels: { ...labels }, samples: [] };
      this.series.set(key, s);
    }
    // Binary search for the insertion point; scrapes usually append at the end.
    const arr = s.samples;
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    if (lo < arr.length && arr[lo].t === t) {
      if (Object.is(arr[lo].v, v) || (Number.isNaN(arr[lo].v) && Number.isNaN(v))) return false;
      throw new IngestError(
        `duplicate sample for ${formatLabels(labels)} at ${t} with a different value`,
      );
    }
    arr.splice(lo, 0, { t, v });
    return true;
  }

  /** All series whose labels satisfy every matcher. */
  selectSeries(matchers) {
    const out = [];
    for (const s of this.series.values()) {
      if (matchesAll(s.labels, matchers)) out.push(s);
    }
    out.sort((a, b) => (labelKey(a.labels) < labelKey(b.labels) ? -1 : 1));
    return out;
  }

  /**
   * Instant-vector lookup: the newest sample at or before `t`, provided it is
   * inside the lookback window (t - lookback, t]. Prometheus' default
   * lookback is 5 minutes; older samples are treated as stale and dropped.
   */
  instant(matchers, t, lookback = 300) {
    const out = [];
    for (const s of this.selectSeries(matchers)) {
      const sample = latestAtOrBefore(s.samples, t);
      if (sample && sample.t > t - lookback) {
        out.push({ labels: s.labels, t: sample.t, v: sample.v });
      }
    }
    return out;
  }

  /** Range-vector lookup: samples in [t - range, t] for each matching series. */
  range(matchers, t, rangeSeconds) {
    const out = [];
    for (const s of this.selectSeries(matchers)) {
      const samples = s.samples.filter((x) => x.t >= t - rangeSeconds && x.t <= t);
      if (samples.length) out.push({ labels: s.labels, samples });
    }
    return out;
  }

  labelNames() {
    const names = new Set();
    for (const s of this.series.values()) for (const k of Object.keys(s.labels)) names.add(k);
    return [...names].sort();
  }

  labelValues(name) {
    const values = new Set();
    for (const s of this.series.values()) {
      if (s.labels[name] !== undefined) values.add(s.labels[name]);
    }
    return [...values].sort();
  }

  stats() {
    let samples = 0;
    for (const s of this.series.values()) samples += s.samples.length;
    return { series: this.series.size, samples, metrics: this.labelValues("__name__").length };
  }
}

export function latestAtOrBefore(samples, t) {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? null : samples[lo - 1];
}
