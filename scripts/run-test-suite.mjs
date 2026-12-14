#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { REQUIRED_SUITES, loadAndValidateTestSuites } from "./test-suite-lib.mjs";
import { resolveTestRunId } from "../tests/live-test-safety.mjs";

const rootDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const [, , suiteName, ...args] = process.argv;
const listOnly = args.length === 1 && args[0] === "--list";
const evidenceFile = args.length === 2 && args[0] === "--focused-evidence" ? args[1] : undefined;

if (!REQUIRED_SUITES.includes(suiteName) ||
    (args.length > 0 && !listOnly && !(evidenceFile && suiteName === "comprehensive"))) {
  console.error(`Usage: node scripts/run-test-suite.mjs <${REQUIRED_SUITES.join("|")}> [--list | --focused-evidence <path>]`);
  process.exit(2);
}

let result;
try {
  result = loadAndValidateTestSuites(rootDirectory);
} catch (error) {
  console.error(`ERROR: ${error?.message || String(error)}`);
  process.exit(1);
}

if (result.errors.length > 0) {
  for (const error of result.errors) {
    console.error(`ERROR: ${error}`);
  }
  process.exit(1);
}

const testFiles = result.manifest.suites[suiteName];
if (listOnly) {
  for (const file of testFiles) console.log(file);
  process.exit(0);
}

console.log(`=== Running ${suiteName} test suite (${testFiles.length} tests) ===`);
const invocationDirectory = evidenceFile ? mkdtempSync(path.join(tmpdir(), "affine-test-invocations-")) : undefined;
try {
  const runId = evidenceFile ? resolveTestRunId() : undefined;
  const fixtures = [];
  for (const [index, file] of testFiles.entries()) {
    console.log(`\n[${index + 1}/${testFiles.length}] ${file}`);
    const childArgs = ["--import", "tsx"];
    const env = { ...process.env };
    delete env.AFFINE_TEST_INVOCATION_LOG;
    const invocationFile = invocationDirectory && path.join(invocationDirectory, `${index}.json`);
    if (invocationFile) {
      env.AFFINE_TEST_INVOCATION_LOG = invocationFile;
      childArgs.push("--import", "./tests/support/observe-tool-invocations.mjs");
    }
    childArgs.push(path.join("tests", file));
    const result = spawnSync(process.execPath, childArgs, { cwd: rootDirectory, env, stdio: "inherit" });
    if (result.error) throw new Error(`Failed to start ${file}: ${result.error.message}`);
    if (result.signal) throw new Error(`${file} was terminated by signal ${result.signal}.`);
    if (result.status !== 0) {
      process.exitCode = result.status || 1;
      throw new Error(`${file} failed with exit code ${result.status}.`);
    }
    if (invocationFile) {
      fixtures.push({ file, tools: JSON.parse(readFileSync(invocationFile, "utf8")) });
    }
  }
  if (evidenceFile) {
    writeFileSync(evidenceFile, JSON.stringify({ version: 1, runId, fixtures }), { mode: 0o600, flag: "wx" });
  }
  console.log(`\n=== ${suiteName} test suite passed (${testFiles.length} tests) ===`);
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode ||= 1;
} finally {
  if (invocationDirectory) rmSync(invocationDirectory, { recursive: true, force: true });
}
