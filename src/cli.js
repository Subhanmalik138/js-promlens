#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Store, formatLabels } from "./store.js";
import { ingestExposition } from "./exposition.js";
import { parse, astToString } from "./parser.js";
import { queryInstant, queryRange } from "./evaluator.js";
import { parseDuration } from "./duration.js";
import { RuleEngine, parseRules } from "./rules.js";
import { createServer } from "./server.js";
import { formatResult, parseTimestamp } from "./format.js";
import { DEMO_QUERIES, seedDemo } from "./demo.js";

const USAGE = `promlens — zero-dependency PromQL query engine

Usage:
  promlens demo
  promlens query --expr '<promql>' [--data metrics.prom] [--at <unix|rfc3339>] [--json]
  promlens range --expr '<promql>' [--data metrics.prom] --start <ts> --end <ts> [--step 60s] [--json]
  promlens check --expr '<promql>'        parse and print the AST
  promlens check --rules rules.json       validate a rule file
  promlens serve [--port 9090] [--host 127.0.0.1] [--data metrics.prom] [--rules rules.json]

Exit codes: 0 success, 1 query/ingest error, 2 usage error.`;

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--json") options.json = true;
    else if (arg.startsWith("--")) {
      const value = rest[i + 1];
      if (value === undefined) usageError(`missing value for ${arg}`);
      options[arg.slice(2)] = value;
      i += 1;
    } else {
      usageError(`unexpected argument "${arg}"`);
    }
  }
  return { command, options };
}

function usageError(message) {
  console.error(`error: ${message}\n\n${USAGE}`);
  process.exit(2);
}

function loadStore(options) {
  const store = new Store();
  if (options.data) {
    const text = readFileSync(options.data, "utf8");
    ingestExposition(store, text);
  }
  return store;
}

function printResult(value, time, json) {
  if (json) {
    console.log(JSON.stringify({ status: "success", data: formatResult(value, time) }, null, 2));
    return;
  }
  if (value.kind === "scalar") console.log(value.v);
  else if (value.kind === "string") console.log(JSON.stringify(value.v));
  else if (value.kind === "vector") {
    if (value.samples.length === 0) console.log("(no samples)");
    for (const s of value.samples) console.log(`${formatLabels(s.labels) || "{}"} ${s.v}`);
  } else if (value.kind === "matrix") {
    if (value.series.length === 0) console.log("(no series)");
    for (const s of value.series) {
      const points = s.samples.map((sample) => `${sample.t}:${sample.v}`).join(" ");
      console.log(`${formatLabels(s.labels) || "{}"} ${points}`);
    }
  }
}

function main() {
  const { command, options } = parseArgs(process.argv.slice(2));

  if (command === "demo") {
    const store = new Store();
    const { end } = seedDemo(store);
    console.log(`Seeded demo data ending at ${end} (${store.stats().series} series).\n`);
    for (const expr of DEMO_QUERIES) {
      console.log(`> ${expr}`);
      printResult(queryInstant(store, expr, end), end, false);
      console.log("");
    }
    return;
  }

  if (command === "query") {
    if (!options.expr) usageError("query requires --expr");
    const store = loadStore(options);
    const time = parseTimestamp(options.at) ?? latestSampleTime(store) ?? Date.now() / 1000;
    printResult(queryInstant(store, options.expr, time), time, options.json);
    return;
  }

  if (command === "range") {
    if (!options.expr) usageError("range requires --expr");
    const store = loadStore(options);
    const end = parseTimestamp(options.end) ?? latestSampleTime(store) ?? Date.now() / 1000;
    const start = parseTimestamp(options.start) ?? end - 3600;
    const stepText = options.step ?? "60s";
    const step = /^\d+(\.\d+)?$/.test(stepText) ? Number(stepText) : parseDuration(stepText);
    printResult(queryRange(store, options.expr, start, end, step), end, options.json);
    return;
  }

  if (command === "check") {
    if (options.expr) {
      console.log(astToString(parse(options.expr)));
      return;
    }
    if (options.rules) {
      const groups = parseRules(readFileSync(options.rules, "utf8"));
      const count = groups.reduce((n, g) => n + g.rules.length, 0);
      console.log(`OK: ${groups.length} group(s), ${count} rule(s)`);
      return;
    }
    usageError("check requires --expr or --rules");
  }

  if (command === "serve") {
    const store = loadStore(options);
    let ruleEngine = null;
    if (options.rules) {
      ruleEngine = new RuleEngine(store, parseRules(readFileSync(options.rules, "utf8")));
      const evaluate = () => ruleEngine.evaluate(Date.now() / 1000);
      evaluate();
      setInterval(evaluate, 15000).unref();
    }
    const port = Number(options.port ?? 9090);
    const host = options.host ?? "127.0.0.1";
    const server = createServer({ store, ruleEngine });
    server.listen(port, host, () => {
      console.log(`PromLens listening on http://${host}:${port} (${store.stats().series} series loaded)`);
      console.log(`Try: curl 'http://${host}:${port}/api/v1/query?query=up'`);
    });
    return;
  }

  usageError(command ? `unknown command "${command}"` : "no command given");
}

function latestSampleTime(store) {
  let latest = null;
  for (const series of store.series.values()) {
    const last = series.samples[series.samples.length - 1];
    if (last && (latest === null || last.t > latest)) latest = last.t;
  }
  return latest;
}

try {
  main();
} catch (err) {
  console.error(`error: ${err.message}`);
  process.exit(1);
}
