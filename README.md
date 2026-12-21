# PromLens

A zero-dependency PromQL query engine for Node.js: an in-memory time-series
store, Prometheus text-exposition ingest, a hand-written PromQL lexer, parser
and evaluator, recording/alerting rules, a Prometheus-shaped HTTP API and a
CLI. No npm install, no build step — `node src/cli.js demo` just runs.

## Why

PromQL looks simple until you have to answer questions like "why did `rate()`
extrapolate that value?" or "which series will this alert actually fire on?".
PromLens implements the semantics directly — staleness lookback, counter-reset
correction with boundary extrapolation, vector matching with
`on`/`ignoring`/`group_left`, histogram bucket interpolation — in a codebase
small enough to read end to end. It works as an executable reference for how
PromQL evaluates, and as an embeddable engine for tests, dashboards and
offline analysis of scraped metrics.

## Quick start

```sh
node src/cli.js demo

node src/cli.js query --data examples/metrics.prom \
  --expr 'sum by (job) (rate(http_requests_total[5m]))' --at 1700000600
# {job="api"} 10.5
# {job="web"} 4.033333333333333

node src/cli.js range --data examples/metrics.prom --expr 'up' \
  --start 1700000000 --end 1700000600 --step 5m

node src/cli.js check --expr 'sum by (job) (rate(http_requests_total{code=~"5.."}[5m]))'
node src/cli.js check --rules examples/rules.json

node src/cli.js serve --data examples/metrics.prom --rules examples/rules.json --port 9090
curl 'localhost:9090/api/v1/query?query=up&time=1700000600'
curl -X POST --data-binary @examples/metrics.prom localhost:9090/api/v1/import
```

## What's implemented

**Store & ingest** (`src/store.js`, `src/exposition.js`)
Series keyed by full label set, samples kept sorted, conflicting duplicate
samples rejected while identical re-scrapes are no-ops. The exposition parser
validates HELP/TYPE placement and duplicates, label escapes, `+Inf`/`NaN`
values and millisecond timestamps, with line numbers on every error. Instant
lookups honour Prometheus' 5-minute staleness lookback.

**Parser** (`src/lexer.js`, `src/parser.js`)
Full operator precedence (`or` < `and`/`unless` < comparison < `+ -` <
`* / % atan2` < unary < right-associative `^`, so `-2^2 = -4`), label
matchers (`=`, `!=`, `=~`, `!~`, regexes fully anchored), range selectors,
subqueries `[5m:1m]`, `offset` (including negative) and `@` modifiers
(`@ 1700000000`, `@ start()`, `@ end()`), aggregation grouping in both
positions, and vector-matching clauses. Selectors must contain a non-empty
matcher, as Prometheus requires. Every error carries a character position.

**Evaluator** (`src/evaluator.js`)
Scalar/vector/matrix/string values; arithmetic, comparison filters and
`bool` form, `and`/`or`/`unless`; one-to-one and many-to-one vector matching
with `on`, `ignoring`, `group_left`/`group_right` (many-to-many is an error,
not a silent cross product); aggregations `sum avg min max count stddev
stdvar group quantile topk bottomk count_values` with `by`/`without`;
instant and range queries with Prometheus' 11,000-point resolution cap.

**Functions** (`src/functions.js`)
`rate`, `increase`, `delta`, `irate`, `idelta` — with the real
`extrapolatedRate` algorithm: counter-reset correction, extrapolation to the
window boundaries capped at ~1.1 scrape intervals, and no projection of a
counter back past zero. Plus `changes`, `resets`, `deriv`, `predict_linear`,
`double_exponential_smoothing`, the `*_over_time` family,
`histogram_quantile` (monotonic bucket repair, in-bucket interpolation,
`+Inf`-bucket rule), `absent`/`absent_over_time` with label synthesis, math
functions (`ceil`, `round` half-away-from-zero, `clamp`, `sgn`, `ln`, …),
`sort`/`sort_desc`/`sort_by_label`, `label_replace`, `label_join`, `vector`,
`scalar`, `time`, `timestamp`, `pi` and the UTC date functions.

**Rules** (`src/rules.js`)
Recording rules write results back into the store; alerting rules run the
pending → firing → resolved lifecycle with `for` durations, rule labels and
`{{ $labels.job }}` / `{{ $value }}` annotation templating. Expressions are
parsed at load time so a typo fails fast, not at evaluation time.

**HTTP API** (`src/server.js`)
Prometheus-shaped envelope (`{status, data}` / `{status, errorType, error}`):
`/api/v1/query`, `/api/v1/query_range`, `POST /api/v1/import`,
`/api/v1/series`, `/api/v1/labels`, `/api/v1/label/:name/values`,
`/api/v1/rules`, `/api/v1/alerts`, plus `/-/healthy` and self-metrics on
`/metrics`.

## Design decisions

- **Semantics over surface area.** Where PromQL has a surprising rule —
  anchored regexes, staleness, extrapolation caps, name-dropping on
  arithmetic — the implementation follows Prometheus and the tests pin the
  behaviour, rather than inventing friendlier semantics.
- **No dependencies.** `node:http` and `node:test` are the whole stack, so the
  project runs anywhere Node ≥ 18 does and every line is auditable.
- **Errors are data.** Parse errors carry positions, ingest errors carry line
  numbers, and the HTTP layer returns Prometheus' error envelope; nothing is
  silently coerced.
- **Honest scope.** This is an in-memory engine, not a TSDB: no persistence,
  compaction, remote-write or native histograms. The store interface is the
  seam where those would attach.

## Library use

```js
import { Store, ingestExposition, queryInstant, queryRange } from "./src/index.js";

const store = new Store();
ingestExposition(store, expositionText);
const result = queryInstant(store, "sum by (job) (rate(http_requests_total[5m]))", 1700000600);
const series = queryRange(store, "up", 1700000000, 1700000600, 60);
```

## Project layout

```
src/
  errors.js      PromQLError / IngestError
  duration.js    Prometheus duration parsing (1h30m, unit-order rules)
  store.js       series store, matchers, staleness lookback
  exposition.js  text exposition parse / ingest / render
  lexer.js       PromQL tokenizer
  parser.js      recursive-descent parser + AST printer
  evaluator.js   binary ops, vector matching, aggregations, queries
  functions.js   the PromQL function library
  rules.js       recording + alerting rule engine
  server.js      Prometheus-shaped HTTP API
  cli.js         demo / query / range / check / serve
  demo.js        deterministic demo dataset
examples/        metrics.prom scrape + rules.json
tests/           node:test suites per module
```

## Run the tests

```sh
npm test        # node --test tests/*.test.js
```

## Tech stack

Node.js ≥ 18, standard library only. ES modules throughout; there is nothing
to install.
