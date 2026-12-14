import { createAccessPolicy } from "./accessPolicy.js";

const setting = "AFFINE_CALLER_POLICIES_JSON";
const scopeSettings = {
  tools: "AFFINE_ALLOWED_TOOLS",
  workspaces: "AFFINE_ALLOWED_WORKSPACES",
  documents: "AFFINE_ALLOWED_DOCUMENTS",
};
const scopeFields = Object.entries(scopeSettings);

export type AccessPolicy = ReturnType<typeof createAccessPolicy>;
type Caller = { subject: string; policy: AccessPolicy };

const verifiedSubjects = new WeakMap<object, string>();

export function recordVerifiedCaller(request: object, subject: string | null): void {
  if (subject) verifiedSubjects.set(request, subject);
  else verifiedSubjects.delete(request);
}

export function callerForRequest(
  request: object,
  callers: ReadonlyMap<string, Caller> | undefined,
): { subject: string; policy?: AccessPolicy } | undefined {
  const subject = verifiedSubjects.get(request);
  if (!subject) return undefined;
  return callers ? callers.get(subject) : { subject };
}

function isPolicyEntry(value: unknown): value is Record<string, unknown> & { subject: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.subject === "string" && entry.subject.trim() === entry.subject
    && entry.subject.length > 0 && !/[\u0000-\u001f\u007f]/u.test(entry.subject)
    && Object.keys(entry).every(key => key === "subject" || Object.hasOwn(scopeSettings, key));
}

function isScopeList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(item =>
    typeof item === "string" && item.length > 0 && item.trim() === item && !item.includes(",")
  );
}

export function loadCallerPolicies(
  env: NodeJS.ProcessEnv,
  authMode: "oauth" | "bearer",
  defaultWorkspaceId?: string,
  baseUrl?: string,
): ReadonlyMap<string, Caller> | undefined {
  const raw = env[setting];
  if (raw === undefined) return;
  if (authMode !== "oauth") throw new Error(`${setting} requires OAuth HTTP authentication.`);
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    throw new Error(`${setting} must be valid JSON.`);
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`${setting} must contain a non-empty array of caller rules.`);
  }

  const callers = new Map<string, Caller>();
  for (const entry of entries) {
    if (!isPolicyEntry(entry) || callers.has(entry.subject)) {
      throw new Error(`${setting} requires unique, non-empty subjects and recognized rule fields.`);
    }
    const scope: NodeJS.ProcessEnv = {};
    for (const [field, envName] of scopeFields) {
      const value = entry[field];
      if (value === undefined) continue;
      if (!isScopeList(value)) {
        throw new Error(`${setting}: ${field} must be an array of non-empty strings without commas.`);
      }
      scope[envName] = value.join(",");
    }
    if (Object.keys(scope).length === 0) {
      throw new Error(`${setting} requires a tool, workspace, or document limit for every subject.`);
    }

    try {
      callers.set(entry.subject, {
        subject: entry.subject,
        policy: createAccessPolicy(scope, defaultWorkspaceId, baseUrl),
      });
    } catch (error) {
      throw new Error(`${setting}: ${error instanceof Error ? error.message : "Invalid access policy."}`);
    }
  }
  return callers;
}
