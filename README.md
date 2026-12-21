# PromLens

A zero-dependency PromQL query engine for Node.js: an in-memory time-series
store, Prometheus text-exposition ingest, a hand-written PromQL lexer, parser
and evaluator, recording/alerting rules, a Prometheus-shaped HTTP API and a
CLI. No npm install, no build step — `node src/cli.js demo` just runs.

## Why

PromQL looks simple until you have to answer questions like "why did
`rate()` extrapolate that value?" or "which series will this alert actually
fire on?". PromLens implements the semantics directly — staleness lookback,
counter-reset correction with boundary extrapolation, vector matching with
`on`/`ignoring`/`group_left`, histogram bucket interpolation — in a codebase
small enough to read end to end, so it doubles as an executable reference and
as an embeddable engine for tests, dashboards and offline analysis of scraped
metrics.

## Quick start

```sh
node src/cli.js demo
node src/cli.js query --data examples/metrics.prom \
  --expr 'sum by (job) (rate(http_requests_total[5m]))' --at 1700000600
node src/cli.js serve --data examples/metrics.prom --port 9090
curl 'localhost:9090/api/v1/query?query=up&time=1700000600'
```

## Run the tests

```sh
npm test        # node --test tests/*.test.js
```

## Tech stack

Node.js >= 18, standard library only (`node:http`, `node:test`). ES modules
throughout; there is nothing to install.
