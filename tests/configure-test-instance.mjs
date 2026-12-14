#!/usr/bin/env node

import { isDeepStrictEqual } from 'node:util';
import { destructiveTestTarget, testRunId } from './require-destructive-test-safety.mjs';
import { acquireCredentials } from './acquire-credentials.mjs';
import { resolveIsolatedComposeGateway } from './compose-gateway.mjs';

const checkGatewayOnly = process.argv[2] === '--is-compose-gateway';
const enableCopilot = process.env.AFFINE_E2E_OFFICIAL_MCP === '1';
const gateway = (checkGatewayOnly || enableCopilot) && resolveIsolatedComposeGateway(destructiveTestTarget, testRunId);
if (checkGatewayOnly) process.exit(gateway ? 0 : 1);

if (enableCopilot && !gateway) {
  throw new Error('The official MCP test can only enable Copilot on its isolated Compose gateway');
}

const baseUrl = destructiveTestTarget.target;
const email = process.env.AFFINE_ADMIN_EMAIL;
const password = process.env.AFFINE_ADMIN_PASSWORD;

if (!process.env.AFFINE_BASE_URL || !email || !password) {
  throw new Error(
    'AFFINE_BASE_URL, AFFINE_ADMIN_EMAIL, and AFFINE_ADMIN_PASSWORD are required'
  );
}

const { cookie } = await acquireCredentials(baseUrl, email, password, {
  signal: AbortSignal.timeout(30_000),
});
async function requestConfig(query, variables) {
  const response = await fetch(`${baseUrl.replace(/\/$/, '')}/graphql`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookie,
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.errors?.length || !body?.data) {
    const message = body?.errors?.map(error => error.message).join('; ')
      || `${response.status} ${response.statusText}`;
    throw new Error(`Failed to configure the isolated test instance: ${message}`);
  }
  return body.data;
}

const { appConfig } = await requestConfig('query InspectTestInstance { appConfig }');
const auth = appConfig?.auth;
const updates = [{ module: 'throttle', key: 'enabled', value: false }];
if (typeof appConfig?.throttle?.enabled !== 'boolean') {
  throw new Error('AFFiNE did not expose the expected throttle configuration');
}

if (enableCopilot) {
  if (typeof appConfig?.copilot?.enabled === 'boolean') {
    updates.push({ module: 'copilot', key: 'enabled', value: true });
  } else {
    console.log('[test-instance] This AFFiNE build does not expose the Copilot feature flag');
  }
}

if (Number.isFinite(auth?.newAccountActionDelay)) {
  const limits = auth.signInRateLimit;
  if (!Number.isSafeInteger(limits?.ttl) || limits.ttl < 1
    || !Number.isSafeInteger(limits.ipLimit) || limits.ipLimit < 1
    || !Number.isSafeInteger(limits.emailLimit) || limits.emailLimit < 1) {
    throw new Error('AFFiNE did not expose valid sign-in rate limits');
  }
  updates.push(
    { module: 'auth', key: 'newAccountActionDelay', value: 0 },
    {
      module: 'auth',
      key: 'signInRateLimit',
      value: {
        ttl: limits.ttl,
        ipLimit: Math.max(limits.ipLimit, 1000),
        emailLimit: Math.max(limits.emailLimit, 1000),
      },
    },
  );
} else if (Number.isFinite(auth?.newAccountShareActionDelay)
  && typeof auth.inviteQuotaShadowMode === 'boolean') {
  updates.push(
    { module: 'auth', key: 'newAccountShareActionDelay', value: 0 },
    { module: 'auth', key: 'inviteQuotaShadowMode', value: true },
  );
} else {
  throw new Error('AFFiNE did not expose a supported test-instance auth configuration');
}

const { updateAppConfig: updated } = await requestConfig(
  `mutation ConfigureTestInstance($updates: [UpdateAppConfigInput!]!) {
    updateAppConfig(updates: $updates)
  }`,
  { updates },
);
for (const { module, key, value } of updates) {
  if (!isDeepStrictEqual(updated?.[module]?.[key], value)) {
    throw new Error(`AFFiNE did not confirm the isolated test setting ${module}.${key}`);
  }
}

console.log(`[test-instance] Confirmed ${updates.map(({ module, key }) => `${module}.${key}`).join(', ')}`);
