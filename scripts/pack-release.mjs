import { spawnSync } from "node:child_process";
import { constants, cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, data) => writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
const npmCli = process.env.npm_execpath;
if (!npmCli) {
  throw new Error("Run npm run pack:artifact to build the release package.");
}

const manifest = readJson(join(root, "package.json"));
const lock = readJson(join(root, "package-lock.json"));
const staging = realpathSync(mkdtempSync(join(tmpdir(), "affine-mcp-pack-")));

try {
  for (const path of manifest.files) {
    cpSync(join(root, path), join(staging, path), { recursive: true, mode: constants.COPYFILE_FICLONE });
  }
  // Copy installed production package trees without development packages or
  // npm's hidden lock metadata. Optional platform dependencies may be absent.
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (entry.dev || !/^node_modules\/(?:@[^/]+\/)?[^/]+$/.test(path)) continue;
    const installed = join(root, path);
    if (entry.optional && !existsSync(installed)) continue;
    cpSync(installed, join(staging, path), { recursive: true, mode: constants.COPYFILE_FICLONE });
  }

  delete manifest.overrides;
  manifest.bundleDependencies = ["@modelcontextprotocol/sdk", "socket.io-client"];
  const manifestPath = join(staging, "package.json");
  writeJson(manifestPath, manifest);

  const require = createRequire(manifestPath);
  const socketRequire = createRequire(require.resolve("socket.io-client"));
  const enginePath = socketRequire.resolve("engine.io-client/package.json");
  const engineKey = relative(staging, dirname(enginePath)).split(sep).join("/");
  const engine = readJson(enginePath);
  if (engine.version !== lock.packages[engineKey]?.version || engine.dependencies?.ws !== "~8.21.0") {
    throw new Error("Review the Engine.IO metadata adjustment after changing the installed dependency.");
  }
  const engineRequire = createRequire(enginePath);
  const sdkRequire = createRequire(require.resolve("@modelcontextprotocol/sdk/client/stdio.js"));
  for (const [resolver, name, version] of [
    [engineRequire, "ws", "8.23.1"],
    [sdkRequire, "cross-spawn", "7.1.2"],
  ]) {
    const installed = readJson(resolver.resolve(`${name}/package.json`));
    if (installed.version !== version) {
      throw new Error(`Expected bundled ${name}@${version}, found ${installed.version}.`);
    }
  }
  // Apply the upstream Engine.IO range to the bundled copy. Its consumers
  // resolve from the bundle without inheriting this source project's overrides.
  engine.dependencies.ws = "^8.23.0";
  writeJson(enginePath, engine);

  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const result = spawnSync(process.execPath, [
    npmCli, "pack", staging, "--ignore-scripts", ...args,
  ], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", json ? "pipe" : "inherit", "inherit"],
  });
  if (result.error) throw result.error;
  if (json && result.status === 0) {
    // npm 12 keys pack results by package name. Keep the release JSON shape
    // stable for workflows that also run with older npm versions.
    const output = JSON.parse(result.stdout);
    const artifacts = Array.isArray(output) ? output : [output[manifest.name]];
    if (artifacts.length !== 1 || !artifacts[0]?.filename) {
      throw new Error("Expected one npm release artifact.");
    }
    process.stdout.write(`${JSON.stringify(artifacts, null, 2)}\n`);
  }
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(staging, { recursive: true, force: true });
}
