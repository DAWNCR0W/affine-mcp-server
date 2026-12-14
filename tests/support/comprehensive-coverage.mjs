import { readFileSync } from "node:fs";

const TEST_NAME = /^test-[a-z0-9-]+\.mjs$/;
const TOOL_NAME = /^[a-z][a-z_]*$/;

export function readFocusedInvocations(file, runId) {
  const evidence = JSON.parse(readFileSync(file, "utf8"));
  if (evidence?.version !== 1 || !Array.isArray(evidence.fixtures)) {
    throw new Error("Invalid focused tool invocation evidence.");
  }
  if (!runId || evidence.runId !== runId) {
    throw new Error("Focused tool invocation evidence belongs to a different test run.");
  }
  const invocations = new Map();
  for (const fixture of evidence.fixtures) {
    if (!fixture || typeof fixture.file !== "string" || !TEST_NAME.test(fixture.file) ||
        !Array.isArray(fixture.tools) || fixture.tools.some(tool => typeof tool !== "string" || !TOOL_NAME.test(tool)) ||
        invocations.has(fixture.file) || new Set(fixture.tools).size !== fixture.tools.length) {
      throw new Error("Invalid focused test invocation record.");
    }
    invocations.set(fixture.file, new Set(fixture.tools));
  }
  return invocations;
}

export function hasFocusedInvocation(invocations, coverage, tool) {
  const file = coverage.get(tool);
  return file !== undefined && (invocations.get(file)?.has(tool) ?? false);
}
