import { PromQLError } from "./errors.js";
import { LABEL_NAME_RE, labelKey } from "./store.js";
import { quantile } from "./evaluator.js";

/**
 * PromQL function library.
 *
 * Every function receives the evaluation context, its AST node and the
 * evaluator, evaluates its arguments itself (absent() needs the unevaluated
 * selector to know which labels to synthesise), and validates argument
 * kinds so type errors read like Prometheus' own.
 */

function evalArgs(ctx, node, evaluate, kinds) {
  if (node.args.length !== kinds.length) {
    throw new PromQLError(
      `${node.name} expects ${kinds.length} argument(s), got ${node.args.length}`,
      node.pos,
    );
  }
  return node.args.map((arg, i) => {
    const value = evaluate(arg, ctx);
    if (kinds[i] !== "any" && value.kind !== kinds[i]) {
      throw new PromQLError(
        `${node.name} argument ${i + 1} must be ${article(kinds[i])} ${kinds[i]}, got ${value.kind}`,
        node.pos,
      );
    }
    return value;
  });
}

function article(kind) {
  return kind === "instant vector" ? "an" : "a";
}

// Map a matrix to a vector, dropping the metric name, stamped at eval time.
function matrixToVector(ctx, matrix, fn) {
  const samples = [];
  for (const series of matrix.series) {
    const v = fn(series.samples, series);
    if (v === undefined) continue;
    const { __name__, ...labels } = series.labels;
    void __name__;
    samples.push({ labels, t: ctx.time, v });
  }
  return { kind: "vector", samples };
}

function vectorMap(ctx, vector, fn) {
  return {
    kind: "vector",
    samples: vector.samples.map((s) => {
      const { __name__, ...labels } = s.labels;
      void __name__;
      return { labels, t: s.t, v: fn(s.v) };
    }),
  };
}

/**
 * Prometheus' extrapolatedRate: counter-reset correction plus extrapolation
 * to the range boundaries, capped so a series that started or stopped
 * mid-window is not projected across a gap larger than ~1.1 scrape intervals.
 * This is the exact algorithm behind rate()/increase()/delta().
 */
export function extrapolatedRate(samples, rangeStart, rangeEnd, isCounter) {
  if (samples.length < 2) return undefined;
  const first = samples[0];
  const last = samples[samples.length - 1];
  let result = last.v - first.v;
  if (isCounter) {
    // A decrease means the counter reset (process restart); the value after
    // the reset counts in full.
    for (let i = 1; i < samples.length; i += 1) {
      if (samples[i].v < samples[i - 1].v) result += samples[i - 1].v;
    }
  }
  const sampledInterval = last.t - first.t;
  if (sampledInterval === 0) return undefined;
  const averageInterval = sampledInterval / (samples.length - 1);
  const threshold = averageInterval * 1.1;

  let durationToStart = first.t - rangeStart;
  let durationToEnd = rangeEnd - last.t;
  if (durationToStart >= threshold) durationToStart = averageInterval / 2;
  if (isCounter && result > 0 && first.v >= 0) {
    // The counter cannot have been increasing before it hit zero.
    const durationToZero = sampledInterval * (first.v / result);
    if (durationToZero < durationToStart) durationToStart = durationToZero;
  }
  if (durationToEnd >= threshold) durationToEnd = averageInterval / 2;

  const factor = (sampledInterval + durationToStart + durationToEnd) / sampledInterval;
  return result * factor;
}

function linearRegression(samples, interceptTime) {
  if (samples.length < 2) return undefined;
  const n = samples.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumX2 = 0;
  for (const s of samples) {
    const x = s.t - interceptTime;
    sumX += x;
    sumY += s.v;
    sumXY += x * s.v;
    sumX2 += x * x;
  }
  const denominator = n * sumX2 - sumX * sumX;
  if (denominator === 0) return undefined;
  const slope = (n * sumXY - sumX * sumY) / denominator;
  const intercept = (sumY - slope * sumX) / n;
  return { slope, intercept };
}

function overTime(fn) {
  return (ctx, node, evaluate) => {
    const [matrix] = evalArgs(ctx, node, evaluate, ["matrix"]);
    return matrixToVector(ctx, matrix, (samples) => fn(samples.map((s) => s.v), samples));
  };
}

function mathFunction(fn) {
  return (ctx, node, evaluate) => {
    const [vector] = evalArgs(ctx, node, evaluate, ["vector"]);
    return vectorMap(ctx, vector, fn);
  };
}

function dateFunction(fn) {
  return (ctx, node, evaluate) => {
    if (node.args.length > 1) {
      throw new PromQLError(`${node.name} expects at most 1 argument`, node.pos);
    }
    const vector = node.args.length
      ? evalArgs(ctx, node, evaluate, ["vector"])[0]
      : { kind: "vector", samples: [{ labels: {}, t: ctx.time, v: ctx.time }] };
    return vectorMap(ctx, vector, (v) => fn(new Date(v * 1000)));
  };
}

const FUNCTIONS = {
  // --- Counter / gauge rate family ---------------------------------------
  rate: (ctx, node, evaluate) => {
    const [matrix] = evalArgs(ctx, node, evaluate, ["matrix"]);
    return matrixToVector(ctx, matrix, (samples) => {
      const increase = extrapolatedRate(samples, matrix.t - matrix.range, matrix.t, true);
      return increase === undefined ? undefined : increase / matrix.range;
    });
  },
  increase: (ctx, node, evaluate) => {
    const [matrix] = evalArgs(ctx, node, evaluate, ["matrix"]);
    return matrixToVector(ctx, matrix, (samples) =>
      extrapolatedRate(samples, matrix.t - matrix.range, matrix.t, true),
    );
  },
  delta: (ctx, node, evaluate) => {
    const [matrix] = evalArgs(ctx, node, evaluate, ["matrix"]);
    return matrixToVector(ctx, matrix, (samples) =>
      extrapolatedRate(samples, matrix.t - matrix.range, matrix.t, false),
    );
  },
  irate: (ctx, node, evaluate) => {
    const [matrix] = evalArgs(ctx, node, evaluate, ["matrix"]);
    return matrixToVector(ctx, matrix, (samples) => {
      if (samples.length < 2) return undefined;
      const prev = samples[samples.length - 2];
      const last = samples[samples.length - 1];
      const increase = last.v < prev.v ? last.v : last.v - prev.v; // counter reset
      return increase / (last.t - prev.t);
    });
  },
  idelta: (ctx, node, evaluate) => {
    const [matrix] = evalArgs(ctx, node, evaluate, ["matrix"]);
    return matrixToVector(ctx, matrix, (samples) =>
      samples.length < 2 ? undefined : samples[samples.length - 1].v - samples[samples.length - 2].v,
    );
  },
  changes: overTime((values) => {
    let count = 0;
    for (let i = 1; i < values.length; i += 1) {
      if (values[i] !== values[i - 1] && !(Number.isNaN(values[i]) && Number.isNaN(values[i - 1]))) count += 1;
    }
    return count;
  }),
  resets: overTime((values) => {
    let count = 0;
    for (let i = 1; i < values.length; i += 1) if (values[i] < values[i - 1]) count += 1;
    return count;
  }),
  deriv: (ctx, node, evaluate) => {
    const [matrix] = evalArgs(ctx, node, evaluate, ["matrix"]);
    return matrixToVector(ctx, matrix, (samples) => linearRegression(samples, matrix.t)?.slope);
  },
  predict_linear: (ctx, node, evaluate) => {
    const [matrix, seconds] = evalArgs(ctx, node, evaluate, ["matrix", "scalar"]);
    return matrixToVector(ctx, matrix, (samples) => {
      const fit = linearRegression(samples, matrix.t);
      return fit === undefined ? undefined : fit.intercept + fit.slope * seconds.v;
    });
  },
  double_exponential_smoothing: smoothing,
  holt_winters: smoothing,

  // --- *_over_time ---------------------------------------------------------
  avg_over_time: overTime((v) => v.reduce((a, b) => a + b, 0) / v.length),
  sum_over_time: overTime((v) => v.reduce((a, b) => a + b, 0)),
  min_over_time: overTime((v) => Math.min(...v)),
  max_over_time: overTime((v) => Math.max(...v)),
  count_over_time: overTime((v) => v.length),
  stddev_over_time: overTime((v) => Math.sqrt(variance(v))),
  stdvar_over_time: overTime((v) => variance(v)),
  last_over_time: overTime((v) => v[v.length - 1]),
  present_over_time: overTime(() => 1),
  quantile_over_time: (ctx, node, evaluate) => {
    const [phi, matrix] = evalArgs(ctx, node, evaluate, ["scalar", "matrix"]);
    return matrixToVector(ctx, matrix, (samples) => quantile(phi.v, samples.map((s) => s.v)));
  },
  absent_over_time: (ctx, node, evaluate) => {
    const [matrix] = evalArgs(ctx, node, evaluate, ["matrix"]);
    const present = matrix.series.some((s) => s.samples.length > 0);
    if (present) return { kind: "vector", samples: [] };
    return { kind: "vector", samples: [{ labels: absentLabels(node.args[0]), t: ctx.time, v: 1 }] };
  },

  // --- Histograms ----------------------------------------------------------
  histogram_quantile: (ctx, node, evaluate) => {
    const [phi, vector] = evalArgs(ctx, node, evaluate, ["scalar", "vector"]);
    return histogramQuantile(ctx, phi.v, vector);
  },

  // --- Absence -------------------------------------------------------------
  absent: (ctx, node, evaluate) => {
    const [vector] = evalArgs(ctx, node, evaluate, ["vector"]);
    if (vector.samples.length > 0) return { kind: "vector", samples: [] };
    return { kind: "vector", samples: [{ labels: absentLabels(node.args[0]), t: ctx.time, v: 1 }] };
  },

  // --- Math ----------------------------------------------------------------
  abs: mathFunction(Math.abs),
  ceil: mathFunction(Math.ceil),
  floor: mathFunction(Math.floor),
  exp: mathFunction(Math.exp),
  ln: mathFunction(Math.log),
  log2: mathFunction(Math.log2),
  log10: mathFunction(Math.log10),
  sqrt: mathFunction(Math.sqrt),
  sgn: mathFunction((v) => (Number.isNaN(v) ? NaN : v > 0 ? 1 : v < 0 ? -1 : 0)),
  rad: mathFunction((v) => (v * Math.PI) / 180),
  deg: mathFunction((v) => (v * 180) / Math.PI),
  round: (ctx, node, evaluate) => {
    if (node.args.length < 1 || node.args.length > 2) {
      throw new PromQLError("round expects 1 or 2 arguments", node.pos);
    }
    const vector = evaluate(node.args[0], ctx);
    if (vector.kind !== "vector") throw new PromQLError("round argument 1 must be a vector", node.pos);
    let to = 1;
    if (node.args.length === 2) {
      const arg = evaluate(node.args[1], ctx);
      if (arg.kind !== "scalar") throw new PromQLError("round argument 2 must be a scalar", node.pos);
      to = arg.v;
    }
    // Go's math.Round is half-away-from-zero; Math.round is half-up.
    return vectorMap(ctx, vector, (v) => (Math.sign(v) * Math.round(Math.abs(v) / to)) * to);
  },
  clamp: (ctx, node, evaluate) => {
    const [vector, min, max] = evalArgs(ctx, node, evaluate, ["vector", "scalar", "scalar"]);
    return vectorMap(ctx, vector, (v) =>
      min.v > max.v || Number.isNaN(v) ? NaN : Math.min(max.v, Math.max(min.v, v)),
    );
  },
  clamp_min: (ctx, node, evaluate) => {
    const [vector, min] = evalArgs(ctx, node, evaluate, ["vector", "scalar"]);
    return vectorMap(ctx, vector, (v) => Math.max(min.v, v));
  },
  clamp_max: (ctx, node, evaluate) => {
    const [vector, max] = evalArgs(ctx, node, evaluate, ["vector", "scalar"]);
    return vectorMap(ctx, vector, (v) => Math.min(max.v, v));
  },

  // --- Sorting and labels --------------------------------------------------
  sort: (ctx, node, evaluate) => sortVector(ctx, node, evaluate, 1),
  sort_desc: (ctx, node, evaluate) => sortVector(ctx, node, evaluate, -1),
  sort_by_label: (ctx, node, evaluate) => sortByLabel(ctx, node, evaluate, 1),
  sort_by_label_desc: (ctx, node, evaluate) => sortByLabel(ctx, node, evaluate, -1),
  label_replace: (ctx, node, evaluate) => {
    const [vector, dst, replacement, src, regex] = evalArgs(
      ctx, node, evaluate, ["vector", "string", "string", "string", "string"],
    );
    if (!LABEL_NAME_RE.test(dst.v)) {
      throw new PromQLError(`invalid destination label name "${dst.v}"`, node.pos);
    }
    let re;
    try {
      re = new RegExp(`^(?:${regex.v})$`);
    } catch (err) {
      throw new PromQLError(`invalid regex in label_replace: ${err.message}`, node.pos);
    }
    return {
      kind: "vector",
      samples: vector.samples.map((s) => {
        const match = re.exec(s.labels[src.v] ?? "");
        if (!match) return s;
        const value = expandReplacement(replacement.v, match);
        const labels = { ...s.labels };
        if (value === "") delete labels[dst.v];
        else labels[dst.v] = value;
        return { ...s, labels };
      }),
    };
  },
  label_join: (ctx, node, evaluate) => {
    if (node.args.length < 4) throw new PromQLError("label_join expects at least 4 arguments", node.pos);
    const vector = evaluate(node.args[0], ctx);
    if (vector.kind !== "vector") throw new PromQLError("label_join argument 1 must be a vector", node.pos);
    const strings = node.args.slice(1).map((arg) => {
      const value = evaluate(arg, ctx);
      if (value.kind !== "string") throw new PromQLError("label_join arguments must be strings", node.pos);
      return value.v;
    });
    const [dst, separator, ...srcLabels] = strings;
    if (!LABEL_NAME_RE.test(dst)) throw new PromQLError(`invalid destination label name "${dst}"`, node.pos);
    return {
      kind: "vector",
      samples: vector.samples.map((s) => ({
        ...s,
        labels: { ...s.labels, [dst]: srcLabels.map((name) => s.labels[name] ?? "").join(separator) },
      })),
    };
  },

  // --- Scalars, time, dates ------------------------------------------------
  vector: (ctx, node, evaluate) => {
    const [scalar] = evalArgs(ctx, node, evaluate, ["scalar"]);
    return { kind: "vector", samples: [{ labels: {}, t: ctx.time, v: scalar.v }] };
  },
  scalar: (ctx, node, evaluate) => {
    const [vector] = evalArgs(ctx, node, evaluate, ["vector"]);
    return { kind: "scalar", v: vector.samples.length === 1 ? vector.samples[0].v : NaN, t: ctx.time };
  },
  time: (ctx, node) => {
    if (node.args.length !== 0) throw new PromQLError("time expects no arguments", node.pos);
    return { kind: "scalar", v: ctx.time, t: ctx.time };
  },
  pi: (ctx, node) => {
    if (node.args.length !== 0) throw new PromQLError("pi expects no arguments", node.pos);
    return { kind: "scalar", v: Math.PI, t: ctx.time };
  },
  timestamp: (ctx, node, evaluate) => {
    const [vector] = evalArgs(ctx, node, evaluate, ["vector"]);
    return {
      kind: "vector",
      samples: vector.samples.map((s) => {
        const { __name__, ...labels } = s.labels;
        void __name__;
        return { labels, t: ctx.time, v: s.t };
      }),
    };
  },
  day_of_month: dateFunction((d) => d.getUTCDate()),
  day_of_week: dateFunction((d) => d.getUTCDay()),
  day_of_year: dateFunction((d) => {
    const start = Date.UTC(d.getUTCFullYear(), 0, 0);
    return Math.floor((d.getTime() - start) / 86400000);
  }),
  days_in_month: dateFunction((d) =>
    new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(),
  ),
  hour: dateFunction((d) => d.getUTCHours()),
  minute: dateFunction((d) => d.getUTCMinutes()),
  month: dateFunction((d) => d.getUTCMonth() + 1),
  year: dateFunction((d) => d.getUTCFullYear()),
};

function smoothing(ctx, node, evaluate) {
  const [matrix, sf, tf] = evalArgs(ctx, node, evaluate, ["matrix", "scalar", "scalar"]);
  for (const [name, value] of [["smoothing factor", sf.v], ["trend factor", tf.v]]) {
    if (!(value > 0 && value < 1)) {
      throw new PromQLError(`${node.name} ${name} must be between 0 and 1, got ${value}`, node.pos);
    }
  }
  return matrixToVector(ctx, matrix, (samples) => {
    if (samples.length < 2) return undefined;
    let s = samples[0].v;
    let b = samples[1].v - samples[0].v;
    for (let i = 1; i < samples.length; i += 1) {
      const prevS = s;
      s = sf.v * samples[i].v + (1 - sf.v) * (s + b);
      b = tf.v * (s - prevS) + (1 - tf.v) * b;
    }
    return s + b;
  });
}

function variance(values) {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
}

function sortVector(ctx, node, evaluate, direction) {
  const [vector] = evalArgs(ctx, node, evaluate, ["vector"]);
  const samples = [...vector.samples].sort((a, b) => {
    if (Number.isNaN(a.v)) return 1; // NaNs always sink to the end
    if (Number.isNaN(b.v)) return -1;
    return direction * (a.v - b.v);
  });
  return { kind: "vector", samples };
}

function sortByLabel(ctx, node, evaluate, direction) {
  if (node.args.length < 2) throw new PromQLError(`${node.name} expects a vector and label names`, node.pos);
  const vector = evaluate(node.args[0], ctx);
  if (vector.kind !== "vector") throw new PromQLError(`${node.name} argument 1 must be a vector`, node.pos);
  const labels = node.args.slice(1).map((arg) => {
    const value = evaluate(arg, ctx);
    if (value.kind !== "string") throw new PromQLError(`${node.name} label names must be strings`, node.pos);
    return value.v;
  });
  const samples = [...vector.samples].sort((a, b) => {
    for (const name of labels) {
      const cmp = (a.labels[name] ?? "").localeCompare(b.labels[name] ?? "");
      if (cmp !== 0) return direction * cmp;
    }
    return 0;
  });
  return { kind: "vector", samples };
}

function expandReplacement(replacement, match) {
  return replacement.replace(/\$(\$|\d+|\{[^}]+\})/g, (whole, ref) => {
    if (ref === "$") return "$";
    const index = ref.startsWith("{") ? Number(ref.slice(1, -1)) : Number(ref);
    return match[index] ?? "";
  });
}

/** Labels absent() synthesises: the selector's equality matchers. */
function absentLabels(node) {
  let inner = node;
  while (inner && (inner.type === "offset" || inner.type === "at" || inner.type === "range")) {
    inner = inner.expr;
  }
  const labels = {};
  if (inner?.type === "selector") {
    for (const m of inner.matchers) {
      if (m.op === "=") labels[m.name] = m.value;
    }
  }
  return labels;
}

/**
 * histogram_quantile: linear interpolation inside the bucket where the
 * phi-quantile falls, over cumulative `le` buckets. Bucket counts are forced
 * monotonic first (scrapes can jitter), a missing +Inf bucket or an empty
 * histogram yields NaN, and a quantile landing in the +Inf bucket returns
 * the second-highest bound, all matching Prometheus.
 */
function histogramQuantile(ctx, phi, vector) {
  const groups = new Map();
  for (const s of vector.samples) {
    const { __name__, le, ...labels } = s.labels;
    void __name__;
    if (le === undefined) continue;
    const bound = le === "+Inf" ? Infinity : Number(le);
    if (Number.isNaN(bound)) continue;
    const key = labelKey(labels);
    if (!groups.has(key)) groups.set(key, { labels, buckets: [] });
    groups.get(key).buckets.push({ bound, count: s.v });
  }
  const samples = [];
  for (const { labels, buckets } of groups.values()) {
    buckets.sort((a, b) => a.bound - b.bound);
    // Merge duplicate bounds, then enforce monotonic cumulative counts.
    const merged = [];
    for (const b of buckets) {
      if (merged.length && merged[merged.length - 1].bound === b.bound) {
        merged[merged.length - 1].count += b.count;
      } else {
        merged.push({ ...b });
      }
    }
    for (let i = 1; i < merged.length; i += 1) {
      if (merged[i].count < merged[i - 1].count) merged[i].count = merged[i - 1].count;
    }
    samples.push({ labels, t: ctx.time, v: bucketQuantile(phi, merged) });
  }
  samples.sort((a, b) => (labelKey(a.labels) < labelKey(b.labels) ? -1 : 1));
  return { kind: "vector", samples };
}

function bucketQuantile(phi, buckets) {
  if (Number.isNaN(phi)) return NaN;
  if (phi < 0) return -Infinity;
  if (phi > 1) return Infinity;
  if (buckets.length < 2 || buckets[buckets.length - 1].bound !== Infinity) return NaN;
  const total = buckets[buckets.length - 1].count;
  if (total === 0) return NaN;
  const rank = phi * total;
  const idx = buckets.findIndex((b) => b.count >= rank);
  if (idx === buckets.length - 1) return buckets[buckets.length - 2].bound;
  const bucket = buckets[idx];
  const prevCount = idx === 0 ? 0 : buckets[idx - 1].count;
  const lower = idx === 0 ? (bucket.bound > 0 ? 0 : bucket.bound) : buckets[idx - 1].bound;
  const bucketCount = bucket.count - prevCount;
  if (bucketCount === 0) return lower;
  return lower + (bucket.bound - lower) * ((rank - prevCount) / bucketCount);
}

export { FUNCTIONS };

export function callFunction(ctx, node, evaluate) {
  const fn = FUNCTIONS[node.name];
  if (!fn) throw new PromQLError(`unknown function "${node.name}"`, node.pos);
  return fn(ctx, node, evaluate);
}
