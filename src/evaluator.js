import { PromQLError } from "./errors.js";
import { compileMatcher, labelKey } from "./store.js";
import { parse } from "./parser.js";
import { callFunction } from "./functions.js";

/**
 * Evaluator. Values are tagged objects:
 *   { kind: "scalar", v, t }            { kind: "string", v, t }
 *   { kind: "vector", samples }         samples: [{ labels, t, v }]
 *   { kind: "matrix", series, range, t } series: [{ labels, samples: [{t, v}] }]
 *
 * `t` on a matrix is the (possibly offset/@-shifted) evaluation time its
 * window ends at, which rate() needs for boundary extrapolation.
 */

export function evaluate(node, ctx) {
  switch (node.type) {
    case "number":
      return { kind: "scalar", v: node.value, t: ctx.time };
    case "string":
      return { kind: "string", v: node.value, t: ctx.time };
    case "selector": {
      const matchers = node.matchers.map(compileMatcher);
      const samples = ctx.store.instant(matchers, effectiveTime(ctx), ctx.lookback);
      return { kind: "vector", samples };
    }
    case "range": {
      const matchers = node.expr.matchers.map(compileMatcher);
      const t = effectiveTime(ctx);
      return { kind: "matrix", series: ctx.store.range(matchers, t, node.range), range: node.range, t };
    }
    case "subquery": {
      const end = effectiveTime(ctx);
      const step = node.step ?? ctx.step ?? 60;
      if (!(step > 0)) throw new PromQLError("subquery step must be positive", node.pos);
      const byKey = new Map();
      const start = end - node.range;
      // Evaluate on the step grid ending at `end`, like Prometheus subqueries.
      const first = end - Math.floor(node.range / step) * step;
      for (let t = first; t <= end + 1e-9; t += step) {
        const value = evaluate(node.expr, { ...ctx, time: t, offset: 0, at: null });
        if (value.kind !== "vector") {
          throw new PromQLError(`subquery expression must return an instant vector, got ${value.kind}`, node.pos);
        }
        for (const sample of value.samples) {
          const key = labelKey(sample.labels);
          if (!byKey.has(key)) byKey.set(key, { labels: sample.labels, samples: [] });
          byKey.get(key).samples.push({ t, v: sample.v });
        }
      }
      void start;
      return { kind: "matrix", series: [...byKey.values()], range: node.range, t: end };
    }
    case "offset":
      return evaluate(node.expr, { ...ctx, offset: (ctx.offset ?? 0) + node.offset });
    case "at": {
      if (ctx.at !== null && ctx.at !== undefined) {
        throw new PromQLError("@ modifier may only be set once", node.pos);
      }
      const at = node.at.kind === "timestamp" ? node.at.value : node.at.kind === "start" ? ctx.start : ctx.end;
      return evaluate(node.expr, { ...ctx, at });
    }
    case "unary": {
      const value = evaluate(node.expr, ctx);
      if (value.kind === "scalar") return { kind: "scalar", v: applyUnary(node.op, value.v), t: ctx.time };
      if (value.kind === "vector") {
        return {
          kind: "vector",
          samples: value.samples.map((s) => ({
            labels: dropName(s.labels),
            t: s.t,
            v: applyUnary(node.op, s.v),
          })),
        };
      }
      throw new PromQLError(`unary ${node.op} not allowed on ${value.kind}`, node.pos);
    }
    case "binary":
      return evaluateBinary(node, ctx);
    case "aggregate":
      return evaluateAggregate(node, ctx);
    case "call":
      return callFunction(ctx, node, evaluate);
    default:
      throw new PromQLError(`cannot evaluate node type "${node.type}"`, node.pos);
  }
}

function effectiveTime(ctx) {
  return (ctx.at ?? ctx.time) - (ctx.offset ?? 0);
}

function applyUnary(op, v) {
  return op === "-" ? -v : v;
}

export function dropName(labels) {
  const { __name__, ...rest } = labels;
  void __name__;
  return rest;
}

// ---------------------------------------------------------------------------
// Binary operators and vector matching
// ---------------------------------------------------------------------------

const COMPARISONS = {
  "==": (a, b) => a === b,
  "!=": (a, b) => a !== b,
  ">": (a, b) => a > b,
  "<": (a, b) => a < b,
  ">=": (a, b) => a >= b,
  "<=": (a, b) => a <= b,
};
const ARITHMETIC = {
  "+": (a, b) => a + b,
  "-": (a, b) => a - b,
  "*": (a, b) => a * b,
  "/": (a, b) => a / b,
  "%": (a, b) => a % b,
  "^": (a, b) => Math.pow(a, b),
  atan2: (a, b) => Math.atan2(a, b),
};
const SET_OPS = new Set(["and", "or", "unless"]);

function evaluateBinary(node, ctx) {
  const lhs = evaluate(node.lhs, ctx);
  const rhs = evaluate(node.rhs, ctx);
  const { op } = node;

  if (lhs.kind === "string" || rhs.kind === "string") {
    throw new PromQLError(`binary operator "${op}" not allowed on strings`, node.pos);
  }
  if (lhs.kind === "matrix" || rhs.kind === "matrix") {
    throw new PromQLError(`binary operator "${op}" not allowed on range vectors`, node.pos);
  }

  if (lhs.kind === "scalar" && rhs.kind === "scalar") {
    if (SET_OPS.has(op)) throw new PromQLError(`"${op}" not allowed between scalars`, node.pos);
    if (op in COMPARISONS) {
      if (!node.bool) {
        throw new PromQLError("comparisons between scalars must use the bool modifier", node.pos);
      }
      return { kind: "scalar", v: COMPARISONS[op](lhs.v, rhs.v) ? 1 : 0, t: ctx.time };
    }
    return { kind: "scalar", v: ARITHMETIC[op](lhs.v, rhs.v), t: ctx.time };
  }

  if (SET_OPS.has(op)) {
    if (lhs.kind !== "vector" || rhs.kind !== "vector") {
      throw new PromQLError(`"${op}" requires two instant vectors`, node.pos);
    }
    return setOperation(node, lhs, rhs);
  }

  if (lhs.kind === "vector" && rhs.kind === "scalar") {
    return scalarVector(node, lhs, rhs.v, false);
  }
  if (lhs.kind === "scalar" && rhs.kind === "vector") {
    return scalarVector(node, rhs, lhs.v, true);
  }
  return vectorVector(node, lhs, rhs);
}

function scalarVector(node, vector, scalar, scalarOnLeft) {
  const { op } = node;
  const samples = [];
  for (const s of vector.samples) {
    const a = scalarOnLeft ? scalar : s.v;
    const b = scalarOnLeft ? s.v : scalar;
    if (op in COMPARISONS) {
      const keep = COMPARISONS[op](a, b);
      if (node.bool) {
        samples.push({ labels: dropName(s.labels), t: s.t, v: keep ? 1 : 0 });
      } else if (keep) {
        samples.push(s); // filter: labels, including __name__, are kept
      }
    } else {
      samples.push({ labels: dropName(s.labels), t: s.t, v: ARITHMETIC[op](a, b) });
    }
  }
  return { kind: "vector", samples };
}

/** Matching signature of a sample under on/ignoring/default rules. */
export function signature(labels, matching) {
  let picked;
  if (matching?.on) {
    picked = {};
    for (const name of matching.on) {
      if (labels[name] !== undefined) picked[name] = labels[name];
    }
  } else {
    picked = dropName(labels);
    for (const name of matching?.ignoring ?? []) delete picked[name];
  }
  return picked;
}

function vectorVector(node, lhs, rhs) {
  const { op, matching } = node;
  const group = matching?.group ?? null;

  const index = (samples, side) => {
    const map = new Map();
    for (const s of samples) {
      const sig = signature(s.labels, matching);
      const key = labelKey(sig);
      if (map.has(key)) {
        throw new PromQLError(
          `multiple matches for labels {${key}} on the ${side} side; ` +
            "many-to-many matching not allowed, use group_left/group_right",
          node.pos,
        );
      }
      map.set(key, { sample: s, sig });
    }
    return map;
  };

  const out = [];
  const seenResult = new Set();
  const emit = (labels, t, v) => {
    const key = labelKey(labels);
    if (seenResult.has(key)) {
      throw new PromQLError(`vector cannot contain metrics with the same labelset {${key}}`, node.pos);
    }
    seenResult.add(key);
    out.push({ labels, t, v });
  };

  if (group === "left") {
    const rightIndex = index(rhs.samples, "right");
    for (const l of lhs.samples) {
      const match = rightIndex.get(labelKey(signature(l.labels, matching)));
      if (!match) continue;
      const labels = { ...dropName(l.labels) };
      for (const name of matching.include) {
        if (match.sample.labels[name] !== undefined) labels[name] = match.sample.labels[name];
      }
      applyVectorOp(node, l, match.sample, labels, emit, true);
    }
  } else if (group === "right") {
    const leftIndex = index(lhs.samples, "left");
    for (const r of rhs.samples) {
      const match = leftIndex.get(labelKey(signature(r.labels, matching)));
      if (!match) continue;
      const labels = { ...dropName(r.labels) };
      for (const name of matching.include) {
        if (match.sample.labels[name] !== undefined) labels[name] = match.sample.labels[name];
      }
      applyVectorOp(node, match.sample, r, labels, emit, false);
    }
  } else {
    const rightIndex = index(rhs.samples, "right");
    const leftSeen = new Set();
    for (const l of lhs.samples) {
      const sig = signature(l.labels, matching);
      const key = labelKey(sig);
      if (leftSeen.has(key)) {
        throw new PromQLError(
          `multiple matches for labels {${key}}; many-to-many matching not allowed, use group_left/group_right`,
          node.pos,
        );
      }
      leftSeen.add(key);
      const match = rightIndex.get(key);
      if (!match) continue;
      applyVectorOp(node, l, match.sample, sig, emit, true);
    }
  }
  void op;
  return { kind: "vector", samples: out };
}

function applyVectorOp(node, l, r, resultLabels, emit, keepNameOnFilter) {
  const { op } = node;
  if (op in COMPARISONS) {
    const keep = COMPARISONS[op](l.v, r.v);
    if (node.bool) {
      emit(resultLabels, l.t, keep ? 1 : 0);
    } else if (keep) {
      // Filter form: group_left keeps the left labels as-is; one-to-one
      // matching drops the metric name because either side could claim it.
      emit(keepNameOnFilter && node.matching?.group === "left" ? l.labels : resultLabels, l.t, l.v);
    }
  } else {
    emit(resultLabels, l.t, ARITHMETIC[op](l.v, r.v));
  }
}

function setOperation(node, lhs, rhs) {
  const rightKeys = new Set(rhs.samples.map((s) => labelKey(signature(s.labels, node.matching))));
  const leftKeys = new Set(lhs.samples.map((s) => labelKey(signature(s.labels, node.matching))));
  if (node.op === "and") {
    return { kind: "vector", samples: lhs.samples.filter((s) => rightKeys.has(labelKey(signature(s.labels, node.matching)))) };
  }
  if (node.op === "unless") {
    return { kind: "vector", samples: lhs.samples.filter((s) => !rightKeys.has(labelKey(signature(s.labels, node.matching)))) };
  }
  // or: all of the left, plus right samples with no left match.
  const extra = rhs.samples.filter((s) => !leftKeys.has(labelKey(signature(s.labels, node.matching))));
  void leftKeys;
  return { kind: "vector", samples: [...lhs.samples, ...extra] };
}

// ---------------------------------------------------------------------------
// Aggregations
// ---------------------------------------------------------------------------

function evaluateAggregate(node, ctx) {
  const input = evaluate(node.expr, ctx);
  if (input.kind !== "vector") {
    throw new PromQLError(`${node.op} aggregation expects an instant vector, got ${input.kind}`, node.pos);
  }
  let param = null;
  if (node.param) {
    const p = evaluate(node.param, ctx);
    if (node.op === "count_values") {
      if (p.kind !== "string") throw new PromQLError("count_values parameter must be a string", node.pos);
      param = p.v;
    } else {
      if (p.kind !== "scalar") throw new PromQLError(`${node.op} parameter must be a scalar`, node.pos);
      param = p.v;
    }
  }

  const groups = new Map(); // key -> { labels, samples }
  for (const s of input.samples) {
    let labels;
    if (node.without) {
      labels = dropName(s.labels);
      for (const name of node.grouping) delete labels[name];
    } else {
      labels = {};
      for (const name of node.grouping) {
        if (s.labels[name] !== undefined) labels[name] = s.labels[name];
      }
    }
    if (node.op === "count_values") {
      if (s.labels[param] !== undefined && !node.without && node.grouping.includes(param)) {
        throw new PromQLError(`label "${param}" already exists in grouping`, node.pos);
      }
      labels = { ...labels, [param]: formatSampleValue(s.v) };
    }
    const key = labelKey(labels);
    if (!groups.has(key)) groups.set(key, { labels, samples: [] });
    groups.get(key).samples.push(s);
  }

  const out = [];
  for (const { labels, samples } of groups.values()) {
    const values = samples.map((s) => s.v);
    const t = samples[0].t;
    switch (node.op) {
      case "sum": out.push({ labels, t, v: values.reduce((a, b) => a + b, 0) }); break;
      case "avg": out.push({ labels, t, v: values.reduce((a, b) => a + b, 0) / values.length }); break;
      case "min": out.push({ labels, t, v: Math.min(...values) }); break;
      case "max": out.push({ labels, t, v: Math.max(...values) }); break;
      case "count": out.push({ labels, t, v: values.length }); break;
      case "group": out.push({ labels, t, v: 1 }); break;
      case "count_values": out.push({ labels, t, v: values.length }); break;
      case "stddev":
      case "stdvar": {
        const mean = values.reduce((a, b) => a + b, 0) / values.length;
        const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
        out.push({ labels, t, v: node.op === "stdvar" ? variance : Math.sqrt(variance) });
        break;
      }
      case "quantile":
        out.push({ labels, t, v: quantile(param, values) });
        break;
      case "topk":
      case "bottomk": {
        const k = Math.trunc(param);
        if (k <= 0) break;
        const sorted = [...samples].sort((a, b) =>
          node.op === "topk" ? compareDesc(a.v, b.v) : compareDesc(b.v, a.v),
        );
        out.push(...sorted.slice(0, k));
        break;
      }
      default:
        throw new PromQLError(`unknown aggregation "${node.op}"`, node.pos);
    }
  }
  out.sort((a, b) => (labelKey(a.labels) < labelKey(b.labels) ? -1 : 1));
  return { kind: "vector", samples: out };
}

/** Linear-interpolated quantile, as PromQL's quantile() computes it. */
export function quantile(phi, values) {
  if (values.length === 0 || Number.isNaN(phi)) return NaN;
  if (phi < 0) return -Infinity;
  if (phi > 1) return Infinity;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = phi * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (rank - lower);
}

function compareDesc(a, b) {
  if (Number.isNaN(a)) return 1; // NaNs sink to the bottom of topk/bottomk
  if (Number.isNaN(b)) return -1;
  return b - a;
}

export function formatSampleValue(v) {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "+Inf";
  if (v === -Infinity) return "-Inf";
  return String(v);
}

// ---------------------------------------------------------------------------
// Query entry points
// ---------------------------------------------------------------------------

export function makeContext(store, time, options = {}) {
  return {
    store,
    time,
    start: options.start ?? time,
    end: options.end ?? time,
    lookback: options.lookback ?? 300,
    step: options.step ?? null,
    offset: 0,
    at: null,
  };
}

export function queryInstant(store, expr, time, options = {}) {
  const node = typeof expr === "string" ? parse(expr) : expr;
  return evaluate(node, makeContext(store, time, options));
}

export function queryRange(store, expr, start, end, step, options = {}) {
  if (!(step > 0)) throw new PromQLError("step must be positive");
  if (end < start) throw new PromQLError("end timestamp must not be before start");
  const points = Math.floor((end - start) / step) + 1;
  if (points > 11000) {
    throw new PromQLError(`exceeded maximum resolution of 11,000 points per timeseries (${points} requested)`);
  }
  const node = typeof expr === "string" ? parse(expr) : expr;
  const byKey = new Map();
  let scalarSeries = null;
  for (let t = start; t <= end + 1e-9; t += step) {
    const value = evaluate(node, makeContext(store, t, { ...options, start, end, step }));
    if (value.kind === "vector") {
      for (const s of value.samples) {
        const key = labelKey(s.labels);
        if (!byKey.has(key)) byKey.set(key, { labels: s.labels, samples: [] });
        byKey.get(key).samples.push({ t, v: s.v });
      }
    } else if (value.kind === "scalar") {
      scalarSeries ??= { labels: {}, samples: [] };
      scalarSeries.samples.push({ t, v: value.v });
    } else {
      throw new PromQLError(`range query expression must return a vector or scalar, got ${value.kind}`);
    }
  }
  const series = [...byKey.values()];
  if (scalarSeries) series.push(scalarSeries);
  series.sort((a, b) => (labelKey(a.labels) < labelKey(b.labels) ? -1 : 1));
  return { kind: "matrix", series, range: end - start, t: end };
}
