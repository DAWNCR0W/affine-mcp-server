import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function resolveIsolatedComposeGateway(target, runId, env = process.env) {
  const envFile = env.AFFINE_TEST_ENV_FILE;
  const project = env.COMPOSE_PROJECT_NAME;
  const expected = `affine_mcp_e2e_${runId.toLowerCase().replaceAll('.', '_')}`;
  if (!envFile || project !== expected || !target.loopback) return;

  const composeFile = fileURLToPath(new URL('../docker/docker-compose.yml', import.meta.url));
  const composeArgs = ['compose', '--env-file', envFile, '-p', project, '-f', composeFile];
  const compose = (...args) => execFileSync('docker', [...composeArgs, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000,
  }).trim();
  try {
    if (!compose('ps', '--status', 'running', '--quiet', 'affine_gateway')) return;
    const binding = compose('port', 'affine_gateway', '3010');
    if (/^127\.0\.0\.1:[0-9]+$/.test(binding) && target.target === new URL(`http://${binding}`).origin) {
      return composeArgs;
    }
  } catch {
    // A missing Compose daemon, gateway, or valid published binding cannot authorize setup.
  }
}
