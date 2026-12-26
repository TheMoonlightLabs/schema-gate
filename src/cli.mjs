#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { diffSchemas } from "./diff.mjs";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const files = args.filter((a) => !a.startsWith("--"));

if (files.length !== 2 || flags.has("--help") || flags.has("-h")) {
  console.error("Usage: schema-gate <old.json> <new.json> [--json] [--strict]");
  process.exit(files.length === 2 ? 0 : 2);
}

try {
  const oldDoc = JSON.parse(readFileSync(files[0], "utf8"));
  const newDoc = JSON.parse(readFileSync(files[1], "utf8"));
  const result = diffSchemas(oldDoc, newDoc, { strict: flags.has("--strict") });

  if (flags.has("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `schema-gate: ${result.summary.breakingCount} breaking, ${result.summary.nonBreakingCount} non-breaking`
    );
    for (const b of result.breaking) {
      console.log(`  [BREAKING] ${b.rule} @ ${b.path}: ${b.message}`);
    }
    for (const n of result.nonBreaking) {
      console.log(`  [INFO]     ${n.rule} @ ${n.path}: ${n.message}`);
    }
  }

  process.exit(result.ok ? 0 : 1);
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(2);
}
