import { createServer as createHttpServer } from "node:http";
import { PromQLError } from "./errors.js";
import { parseDuration } from "./duration.js";
import { ingestExposition } from "./exposition.js";
import { parse } from "./parser.js";
import { queryInstant, queryRange } from "./evaluator.js";
import { compileMatcher } from "./store.js";
import { formatResult, parseTimestamp } from "./format.js";

const MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * Prometheus-shaped HTTP API over a Store:
 *   GET  /api/v1/query?query=...&time=...
 *   GET  /api/v1/query_range?query=...&start=...&end=...&step=...
 *   POST /api/v1/import            (text exposition body)
 *   GET  /api/v1/series?match[]=up{job="api"}
 *   GET  /api/v1/labels
 *   GET  /api/v1/label/:name/values
 *   GET  /api/v1/rules, /api/v1/alerts
 *   GET  /-/healthy, /metrics
 * Responses use Prometheus' {status, data} / {status, errorType, error}
 * envelope so existing tooling can talk to it.
 */
export function createServer({ store, ruleEngine = null }) {
  const startedAt = Date.now() / 1000;
  return createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const path = url.pathname;

      if (path === "/-/healthy") return sendText(res, 200, "PromLens is Healthy.\n");
      if (path === "/metrics") return sendText(res, 200, selfMetrics(store, startedAt));
      if (path === "/api/v1/query") {
        requireMethod(req, "GET");
        const query = required(url, "query");
        const time = parseTimestamp(url.searchParams.get("time")) ?? Date.now() / 1000;
        const result = queryInstant(store, query, time);
        return sendJson(res, 200, { status: "success", data: formatResult(result, time) });
      }
      if (path === "/api/v1/query_range") {
        requireMethod(req, "GET");
        const query = required(url, "query");
        const end = parseTimestamp(url.searchParams.get("end")) ?? Date.now() / 1000;
        const start = parseTimestamp(url.searchParams.get("start")) ?? end - 3600;
        const stepText = url.searchParams.get("step") ?? "60s";
        const step = /^\d+(\.\d+)?$/.test(stepText) ? Number(stepText) : parseDuration(stepText);
        const result = queryRange(store, query, start, end, step);
        return sendJson(res, 200, { status: "success", data: formatResult(result, end) });
      }
      if (path === "/api/v1/import") {
        requireMethod(req, "POST");
        const body = await readBody(req);
        const samplesAdded = ingestExposition(store, body);
        return sendJson(res, 200, { status: "success", data: { samplesAdded } });
      }
      if (path === "/api/v1/series") {
        requireMethod(req, "GET");
        const matchers = url.searchParams.getAll("match[]").map((text) => {
          const node = parse(text);
          if (node.type !== "selector") throw new PromQLError(`match[] must be a vector selector: ${text}`);
          return node.matchers.map(compileMatcher);
        });
        const start = parseTimestamp(url.searchParams.get("start"));
        const end = parseTimestamp(url.searchParams.get("end"));
        const data = [];
        const seen = new Set();
        const candidates = matchers.length
          ? matchers.flatMap((m) => store.selectSeries(m))
          : [...store.series.values()];
        for (const series of candidates) {
          const key = JSON.stringify(series.labels);
          if (seen.has(key)) continue;
          seen.add(key);
          if (start !== null || end !== null) {
            const inWindow = series.samples.some(
              (s) => (start === null || s.t >= start) && (end === null || s.t <= end),
            );
            if (!inWindow) continue;
          }
          data.push(series.labels);
        }
        return sendJson(res, 200, { status: "success", data });
      }
      if (path === "/api/v1/labels") {
        requireMethod(req, "GET");
        return sendJson(res, 200, { status: "success", data: store.labelNames() });
      }
      const labelValues = /^\/api\/v1\/label\/([^/]+)\/values$/.exec(path);
      if (labelValues) {
        requireMethod(req, "GET");
        return sendJson(res, 200, {
          status: "success",
          data: store.labelValues(decodeURIComponent(labelValues[1])),
        });
      }
      if (path === "/api/v1/rules") {
        requireMethod(req, "GET");
        return sendJson(res, 200, { status: "success", data: { groups: ruleEngine?.ruleStatus() ?? [] } });
      }
      if (path === "/api/v1/alerts") {
        requireMethod(req, "GET");
        const alerts = (ruleEngine?.listAlerts() ?? []).map((a) => ({
          labels: a.labels,
          annotations: a.annotations,
          state: a.state,
          activeAt: new Date(a.activeAt * 1000).toISOString(),
          value: String(a.value),
        }));
        return sendJson(res, 200, { status: "success", data: { alerts } });
      }
      return sendJson(res, 404, { status: "error", errorType: "not_found", error: `no route for ${path}` });
    } catch (err) {
      const status = err.statusCode ?? 400;
      return sendJson(res, status, {
        status: "error",
        errorType: status === 405 ? "method_not_allowed" : "bad_data",
        error: err.message,
      });
    }
  });
}

function selfMetrics(store, startedAt) {
  const { series, samples } = store.stats();
  return [
    "# HELP promlens_series Number of series in the store.",
    "# TYPE promlens_series gauge",
    `promlens_series ${series}`,
    "# HELP promlens_samples Number of samples in the store.",
    "# TYPE promlens_samples gauge",
    `promlens_samples ${samples}`,
    "# HELP promlens_uptime_seconds Seconds since the server started.",
    "# TYPE promlens_uptime_seconds gauge",
    `promlens_uptime_seconds ${Math.round(Date.now() / 1000 - startedAt)}`,
    "",
  ].join("\n");
}

function required(url, name) {
  const value = url.searchParams.get(name);
  if (value === null || value === "") throw new PromQLError(`missing required parameter "${name}"`);
  return value;
}

function requireMethod(req, method) {
  if (req.method !== method) {
    const err = new Error(`${req.method} not allowed here, use ${method}`);
    err.statusCode = 405;
    throw err;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error("request body too large");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(text);
}

function sendText(res, status, body) {
  res.writeHead(status, { "content-type": "text/plain; version=0.0.4" });
  res.end(body);
}
