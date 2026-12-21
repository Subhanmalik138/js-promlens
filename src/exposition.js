import { IngestError } from "./errors.js";
import { LABEL_NAME_RE, METRIC_NAME_RE } from "./store.js";

const VALID_TYPES = new Set(["counter", "gauge", "histogram", "summary", "untyped"]);

/**
 * Parse the Prometheus text exposition format:
 *
 *   # HELP http_requests_total Total HTTP requests.
 *   # TYPE http_requests_total counter
 *   http_requests_total{job="api",code="200"} 1027 1700000000000
 *
 * Timestamps are milliseconds since the epoch, per the format spec; samples
 * without one are stamped with `defaultTimestamp` (seconds). HELP/TYPE lines
 * are validated: a second HELP for the same metric, a TYPE after samples, or
 * an unknown type are all errors with line numbers, because silently
 * accepting a broken scrape hides exporter bugs.
 */
export function parseExposition(text, { defaultTimestamp = Date.now() / 1000 } = {}) {
  const samples = [];
  const help = new Map();
  const types = new Map();
  const seenSamples = new Set();
  const lines = String(text).split(/\r?\n/);

  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const line = raw.trim();
    if (line === "") return;
    if (line.startsWith("#")) {
      const m = /^#\s+(HELP|TYPE)\s+(\S+)\s*(.*)$/.exec(line);
      if (!m) return; // plain comment
      const [, kind, metric, rest] = m;
      if (!METRIC_NAME_RE.test(metric)) {
        throw new IngestError(`invalid metric name "${metric}" in ${kind} line`, lineNo);
      }
      if (seenSamples.has(metric)) {
        throw new IngestError(`${kind} line for "${metric}" after its samples`, lineNo);
      }
      if (kind === "HELP") {
        if (help.has(metric)) throw new IngestError(`duplicate HELP for "${metric}"`, lineNo);
        help.set(metric, unescapeHelp(rest.trim()));
      } else {
        const type = rest.trim();
        if (!VALID_TYPES.has(type)) throw new IngestError(`unknown TYPE "${type}"`, lineNo);
        if (types.has(metric)) throw new IngestError(`duplicate TYPE for "${metric}"`, lineNo);
        types.set(metric, type);
      }
      return;
    }
    const sample = parseSampleLine(line, lineNo, defaultTimestamp);
    seenSamples.add(sample.labels.__name__);
    samples.push(sample);
  });

  return { samples, help, types };
}

function parseSampleLine(line, lineNo, defaultTimestamp) {
  let i = 0;
  const nameMatch = /^[a-zA-Z_:][a-zA-Z0-9_:]*/.exec(line);
  if (!nameMatch) throw new IngestError(`expected a metric name: ${line}`, lineNo);
  const labels = { __name__: nameMatch[0] };
  i = nameMatch[0].length;

  if (line[i] === "{") {
    i += 1;
    i = skipSpaces(line, i);
    if (line[i] === "}") {
      i += 1;
    } else {
      for (;;) {
        i = skipSpaces(line, i);
        const labelMatch = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(line.slice(i));
        if (!labelMatch || !LABEL_NAME_RE.test(labelMatch[0])) {
          throw new IngestError("expected a label name", lineNo);
        }
        const labelName = labelMatch[0];
        i += labelName.length;
        i = skipSpaces(line, i);
        if (line[i] !== "=") throw new IngestError(`expected "=" after label "${labelName}"`, lineNo);
        i += 1;
        i = skipSpaces(line, i);
        const [value, next] = parseQuoted(line, i, lineNo);
        if (labelName in labels) throw new IngestError(`duplicate label "${labelName}"`, lineNo);
        labels[labelName] = value;
        i = skipSpaces(line, next);
        if (line[i] === ",") {
          i += 1;
          continue;
        }
        if (line[i] === "}") {
          i += 1;
          break;
        }
        throw new IngestError('expected "," or "}" in label set', lineNo);
      }
    }
  }

  if (i >= line.length || !/\s/.test(line[i])) {
    throw new IngestError("expected whitespace before the sample value", lineNo);
  }
  const fields = line.slice(i).trim().split(/\s+/);
  if (fields.length > 2) throw new IngestError("too many fields in sample line", lineNo);
  const v = parseValue(fields[0], lineNo);
  let t = defaultTimestamp;
  if (fields.length === 2) {
    if (!/^-?\d+$/.test(fields[1])) {
      throw new IngestError(`timestamp must be integer milliseconds, got "${fields[1]}"`, lineNo);
    }
    t = Number(fields[1]) / 1000;
  }
  return { labels, t, v };
}

export function parseValue(text, lineNo = null) {
  if (text === "NaN") return NaN;
  if (text === "+Inf" || text === "Inf") return Infinity;
  if (text === "-Inf") return -Infinity;
  const v = Number(text);
  if (text.trim() === "" || Number.isNaN(v)) {
    throw new IngestError(`invalid sample value "${text}"`, lineNo);
  }
  return v;
}

/** Parse a double-quoted label value with \\, \" and \n escapes. */
export function parseQuoted(text, start, lineNo = null) {
  if (text[start] !== '"') throw new IngestError("expected a quoted label value", lineNo);
  let out = "";
  let i = start + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') return [out, i + 1];
    if (c === "\\") {
      const esc = text[i + 1];
      if (esc === "n") out += "\n";
      else if (esc === "\\") out += "\\";
      else if (esc === '"') out += '"';
      else throw new IngestError(`invalid escape "\\${esc ?? ""}" in label value`, lineNo);
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  throw new IngestError("unterminated label value", lineNo);
}

function unescapeHelp(text) {
  return text.replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
}

function skipSpaces(text, i) {
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
  return i;
}

/** Ingest exposition text into a store; returns how many samples were new. */
export function ingestExposition(store, text, options = {}) {
  const { samples, help, types } = parseExposition(text, options);
  let added = 0;
  for (const s of samples) if (store.addSample(s.labels, s.t, s.v)) added += 1;
  for (const [k, v] of help) store.help.set(k, v);
  for (const [k, v] of types) store.types.set(k, v);
  return added;
}

/** Render a store back to exposition format (newest sample per series). */
export function renderExposition(store) {
  const lines = [];
  const byMetric = new Map();
  for (const s of store.series.values()) {
    const name = s.labels.__name__;
    if (!byMetric.has(name)) byMetric.set(name, []);
    byMetric.get(name).push(s);
  }
  for (const name of [...byMetric.keys()].sort()) {
    if (store.help.has(name)) lines.push(`# HELP ${name} ${store.help.get(name).replace(/\n/g, "\\n")}`);
    if (store.types.has(name)) lines.push(`# TYPE ${name} ${store.types.get(name)}`);
    for (const s of byMetric.get(name)) {
      const last = s.samples[s.samples.length - 1];
      if (!last) continue;
      const labelText = Object.keys(s.labels)
        .filter((k) => k !== "__name__")
        .sort()
        .map((k) => `${k}=${JSON.stringify(s.labels[k])}`)
        .join(",");
      const value = Number.isNaN(last.v) ? "NaN" : last.v === Infinity ? "+Inf" : last.v === -Infinity ? "-Inf" : String(last.v);
      lines.push(`${name}${labelText ? `{${labelText}}` : ""} ${value} ${Math.round(last.t * 1000)}`);
    }
  }
  return lines.join("\n") + "\n";
}
