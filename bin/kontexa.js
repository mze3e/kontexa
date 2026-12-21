#!/usr/bin/env node
// Command line entry point for the kontexa npm package.

import { VERSION, describe } from "../src/index.js";

const args = process.argv.slice(2);
const arg = args[0];

if (arg === "--version" || arg === "-v") {
  console.log(`kontexa ${VERSION}`);
} else if (arg === "info") {
  for (const [key, value] of Object.entries(describe())) {
    console.log(`${key}: ${value}`);
  }
} else if (arg === undefined || arg === "--help" || arg === "-h") {
  console.log("Usage: kontexa [--version] [info]");
} else {
  console.error(`kontexa: unknown command '${arg}'`);
  process.exitCode = 2;
}
