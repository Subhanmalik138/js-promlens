import { formatSampleValue } from "./evaluator.js";

/** Prometheus HTTP-API result envelope for an evaluated value. */
export function formatResult(value, time) {
  switch (value.kind) {
    case "scalar":
      return { resultType: "scalar", result: [time, formatSampleValue(value.v)] };
    case "string":
      return { resultType: "string", result: [time, value.v] };
    case "vector":
      return {
        resultType: "vector",
        result: value.samples.map((s) => ({
          metric: s.labels,
          value: [time, formatSampleValue(s.v)],
        })),
      };
    case "matrix":
      return {
        resultType: "matrix",
        result: value.series.map((s) => ({
          metric: s.labels,
          values: s.samples.map((sample) => [sample.t, formatSampleValue(sample.v)]),
        })),
      };
    default:
      throw new Error(`cannot format ${value.kind}`);
  }
}

/** Parse an API timestamp: unix seconds (float) or RFC 3339. */
export function parseTimestamp(text) {
  if (text === undefined || text === null || text === "") return null;
  const numeric = Number(text);
  if (!Number.isNaN(numeric) && /^-?\d+(\.\d+)?$/.test(text.trim())) return numeric;
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) throw new Error(`invalid timestamp "${text}"`);
  return parsed / 1000;
}
