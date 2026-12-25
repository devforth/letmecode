#!/usr/bin/env node

"use strict";

const { parseArgs } = require("node:util");

function parseTime(name, value) {
  const time = new Date(value ?? "");
  if (Number.isNaN(time.getTime())) {
    throw new Error(`Expected an ISO time after --${name}. Usage: letmecode-usage --from ISO_TIME --to ISO_TIME`);
  }
  return time;
}

async function main() {
  const { values } = parseArgs({ options: { from: { type: "string" }, to: { type: "string" } } });
  const from = parseTime("from", values.from);
  const to = parseTime("to", values.to);
  const { getUsage } = await import("../ink-app/dist/usage.js");
  const { events, warnings } = await getUsage({ from, to });
  for (const warning of warnings) {
    console.error(warning);
    process.exitCode = 1;
  }
  process.stdout.write(`${JSON.stringify(events)}\n`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
