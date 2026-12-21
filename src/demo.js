/**
 * Deterministic demo dataset: two jobs, three instances, 11 minutes of
 * samples ending at `endTime`. Counters grow at round rates (api: 10 req/s
 * of 200s, 0.5 req/s of 500s) so demo query answers are easy to sanity-check
 * by eye, and one instance is down so the alert example has something to say.
 */
export function seedDemo(store, endTime = 1700000600) {
  const start = endTime - 600;
  const add = (labels, t, v) => store.addSample(labels, t, v);

  for (let i = 0; i <= 10; i += 1) {
    const t = start + i * 60;
    for (const [instance, share] of [["api-1", 0.6], ["api-2", 0.4]]) {
      add({ __name__: "http_requests_total", job: "api", instance, code: "200" }, t, 10000 * share + i * 600 * share);
      add({ __name__: "http_requests_total", job: "api", instance, code: "500" }, t, 500 * share + i * 30 * share);
      add({ __name__: "up", job: "api", instance }, t, 1);
    }
    add({ __name__: "http_requests_total", job: "web", instance: "web-1", code: "200" }, t, 4000 + i * 240);
    add({ __name__: "http_requests_total", job: "web", instance: "web-1", code: "500" }, t, 40 + i * 2);
    add({ __name__: "up", job: "web", instance: "web-1" }, t, i < 8 ? 1 : 0);
    add({ __name__: "queue_depth", job: "api", instance: "api-1" }, t, 20 + 10 * Math.sin(i / 2));

    // Cumulative latency histogram for the api job.
    const total = 10500 + i * 630;
    for (const [le, fraction] of [["0.05", 0.5], ["0.1", 0.75], ["0.25", 0.9], ["0.5", 0.97], ["1", 0.995], ["+Inf", 1]]) {
      add({ __name__: "http_request_duration_seconds_bucket", job: "api", le }, t, Math.round(total * fraction));
    }
  }

  store.help.set("http_requests_total", "Total HTTP requests.");
  store.types.set("http_requests_total", "counter");
  store.help.set("up", "Whether the target is up.");
  store.types.set("up", "gauge");
  store.types.set("http_request_duration_seconds_bucket", "histogram");
  return { start, end: endTime };
}

export const DEMO_QUERIES = [
  "sum by (job) (rate(http_requests_total[5m]))",
  'sum(rate(http_requests_total{code="500"}[5m])) / sum(rate(http_requests_total[5m]))',
  "histogram_quantile(0.9, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))",
  "up == 0",
  "avg_over_time(queue_depth[10m])",
];
