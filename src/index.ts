import "./nodeRuntime.js";
import { VERSION } from "./config.js";

// Keep offline CLI commands independent of the MCP server and its tools.
const rawArgs = process.argv.slice(2);
const cliArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
const subcommand = cliArgs[0];
if (!subcommand) {
  await import("./server.js");
} else if (subcommand === "--version" || subcommand === "-v" || subcommand === "version") {
  console.log(VERSION);
} else {
  const { runCli } = await import("./cli.js");
  const command = subcommand === "--help" || subcommand === "-h" ? "help" : subcommand;
  const handled = await runCli(command, cliArgs.slice(1));
  if (!handled) {
    console.error(`Unknown command: ${subcommand}`);
    await runCli("help");
    process.exitCode = 1;
  }
}
