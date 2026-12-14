import { writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getToolResultError, parseToolContent } from "./comprehensive-result.mjs";

const evidenceFile = process.env.AFFINE_TEST_INVOCATION_LOG;
const successfulToolInvocations = new Set();

export function observeToolInvocation(name, result) {
  if (!evidenceFile || typeof name !== "string" || !result || typeof result !== "object") return;
  if (!getToolResultError(result, parseToolContent(result))) {
    successfulToolInvocations.add(name);
  }
}

// Preloaded only in the fixture process. A rejected call never reaches the observer.
if (evidenceFile) {
  const callTool = Client.prototype.callTool;
  Client.prototype.callTool = async function (params, ...options) {
    const result = await callTool.call(this, params, ...options);
    observeToolInvocation(params.name, result);
    return result;
  };
  process.once("exit", code => {
    if (code === 0) {
      writeFileSync(evidenceFile, JSON.stringify([...successfulToolInvocations].sort()), {
        mode: 0o600, flag: "wx",
      });
    }
  });
}
