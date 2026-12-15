import { MAX_DATABASE_SYNC_CELL_BYTES, MAX_DATABASE_SYNC_COLUMNS, MAX_DATABASE_SYNC_ROWS } from "../databaseSyncCsv.js";

export const EXTERNAL_ROW_PROVIDERS = [
  "github_issues", "github_pull_requests", "github_releases", "google_sheets", "jira_issues", "notion_database",
] as const;
export type ExternalRowProvider = typeof EXTERNAL_ROW_PROVIDERS[number];
export type ExternalRowOptions = {
  keyColumn?: string;
  keyField?: string;
  sourceId?: string;
  mapping?: Record<string, string>;
};
type RecordValue = Record<string, unknown>;
type CellValue = string | number | boolean | string[];
type Fields = Record<string, CellValue | undefined>;
type NormalizedRow = { key: string; fields: Fields };
type Source = {
  records: unknown[];
  fields: Record<string, string>;
  convert: (record: unknown, index: number) => NormalizedRow | null;
};

const MAX_EXPORT_BYTES = 2 * 1024 * 1024;
const MAX_KEY_BYTES = 512;
const controlChars = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function asRecord(value: unknown): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}
function record(value: unknown, name: string): RecordValue {
  const result = asRecord(value);
  if (!result) throw new Error(`Expected ${name} to be an object.`);
  return result;
}
function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
function numeric(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function uniqueId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value !== "string" || !/^[0-9]+$/.test(value) || /^0+$/.test(value)) return undefined;
  return value.replace(/^0+/, "");
}
function name(value: unknown, context: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim() !== value || /[\x00-\x1f\x7f]/.test(value) ||
      Buffer.byteLength(value) > 256 || Object.hasOwn(Object.prototype, value) || value === "prototype") {
    throw new Error(`Invalid ${context}.`);
  }
  return value;
}
function cell(value: unknown, context: string): CellValue | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return value;
  const parts = Array.isArray(value) ? value : [value];
  if (parts.length > MAX_DATABASE_SYNC_COLUMNS ||
      !parts.every(part => typeof part === "string" && !controlChars.test(part as string))) {
    throw new Error(`Invalid text or value for ${context}.`);
  }
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_DATABASE_SYNC_CELL_BYTES) {
    throw new Error(`${context} exceeds 32 KiB.`);
  }
  return value as string | string[];
}
function stableKey(...segments: string[]): string {
  const key = segments.map(segment => encodeURIComponent(segment)).join(":");
  if (Buffer.byteLength(key) > MAX_KEY_BYTES || segments.some(segment => !segment.trim() || controlChars.test(segment))) {
    throw new Error("External keys must be nonblank and no more than 512 bytes.");
  }
  return key;
}
function sourceUrl(value: unknown, warnings: Set<string>, field: string): string | undefined {
  const text = string(value);
  if (!text) return undefined;
  try {
    // Provider URLs become AFFiNE cells, never outbound requests. Keep only
    // normal web URLs without embedded credentials or encoded control characters.
    const parsed = new URL(text);
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") &&
        !parsed.username && !parsed.password && !/[\x00-\x20\x7f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(text)) {
      return parsed.href;
    }
  } catch { /* Skip malformed external links. */ }
  warnings.add(`Omitted an invalid or unsupported URL from '${field}'.`);
  return undefined;
}
function unwrapExport(payload: unknown): unknown {
  const result = asRecord(payload);
  if (!result) return payload;
  if (result.isError === true) throw new Error("Upstream MCP tool returned an error.");
  if (result.structuredContent !== undefined) return result.structuredContent;
  if (Array.isArray(result.content) && result.content.length === 1) {
    const content = asRecord(result.content[0]);
    if (content?.type === "text" && typeof content.text === "string") {
      try { return JSON.parse(content.text); }
      catch { throw new Error("Expected rendered MCP content to be one JSON export."); }
    }
  }
  return payload;
}
const MORE_PAGES = "The source indicates more pages. Only the supplied records were converted.";

function entries(payload: unknown, keys: string[], warnings: Set<string>): unknown[] {
  if (Array.isArray(payload)) return payload;
  const container = record(payload, "an API export or record array");
  for (const key of keys) {
    const values = container[key];
    if (!Array.isArray(values)) continue;
    const expected = numeric(container.total_count ?? container.total);
    if (container.has_more === true || container.isLast === false || container.incomplete_results === true ||
        Boolean(container.next_cursor || container.nextPageToken) || (expected !== undefined && values.length < expected)) {
      warnings.add(MORE_PAGES);
    }
    return values;
  }
  throw new Error(`Expected a record array or an export with one of: ${keys.join(", ")}.`);
}
function label(value: unknown): string | undefined {
  return string(asRecord(value)?.name ?? value);
}
function labels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return [...new Set(value.flatMap(item => label(item) ?? []))];
}

const githubIssueFields = {
  number: "Number", title: "Title", state: "State", url: "URL", labels: "Labels",
  author: "Author", created_at: "Created", updated_at: "Updated", body: "Description",
};
const githubPullFields = { ...githubIssueFields, draft: "Draft", merged_at: "Merged", base: "Base branch", head: "Head branch" };
const githubReleaseFields = {
  tag_name: "Tag", title: "Title", url: "URL", author: "Author", body: "Description",
  draft: "Draft", prerelease: "Prerelease", created_at: "Created", published_at: "Published",
};

function connectionNodes(connection: RecordValue): unknown[] | undefined {
  if (Array.isArray(connection.nodes)) return connection.nodes;
  if (Array.isArray(connection.edges)) return connection.edges.map(edge => asRecord(edge)?.node);
}

function incompleteConnection(connection: RecordValue, length: number): boolean {
  const info = asRecord(connection.pageInfo);
  const total = numeric(connection.totalCount);
  return info?.hasNextPage === true || info?.hasPreviousPage === true ||
    (total !== undefined && length < total);
}

function githubLabels(value: unknown, index: number, warnings: Set<string>): string[] | undefined {
  if (value == null) return undefined;
  const connection = asRecord(value);
  const values = connection ? connectionNodes(connection) : Array.isArray(value) ? value : undefined;
  // An upsert replaces the whole multi-select. A partial connection is
  // different from an explicitly empty, complete list.
  if (!values || (connection && incompleteConnection(connection, values.length)) ||
      values.some(item => label(item) === undefined)) {
    warnings.add(`Omitted incomplete labels for GitHub record ${index + 1}. Supply all label pages and names to sync this field.`);
    return undefined;
  }
  return labels(values);
}

function githubSource(provider: ExternalRowProvider, input: unknown, opts: ExternalRowOptions, warnings: Set<string>): Source {
  const release = provider === "github_releases";
  const pull = provider === "github_pull_requests";
  const list = release ? "releases" : pull ? "pullRequests" : "issues";
  const envelope = asRecord(input);
  if (Array.isArray(envelope?.errors) && envelope.errors.length) {
    throw new Error("GitHub returned errors. Retry the export before syncing partial data.");
  }
  const repo = asRecord(asRecord(envelope?.data)?.repository ?? envelope?.repository);
  const graphConnection = asRecord(repo?.[list] ?? envelope?.[list]);
  if (graphConnection) {
    const nodes = connectionNodes(graphConnection);
    if (!nodes) throw new Error("Expected GitHub connection nodes or edges containing records.");
    if (incompleteConnection(graphConnection, nodes.length)) warnings.add(MORE_PAGES);
    input = nodes;
  }
  const records = entries(input, [list, ...(pull ? ["pull_requests"] : []), "items"], warnings);
  const fields = release ? githubReleaseFields : pull ? githubPullFields : githubIssueFields;
  return {
    records, fields,
    convert(value, index) {
      const item = record(value, `GitHub record ${index + 1}`);
      if (provider === "github_issues" && (Object.hasOwn(item, "pull_request") || item.__typename === "PullRequest")) {
        warnings.add("Skipped pull request records embedded in a GitHub issues export.");
        return null;
      }
      if (!release && item.tag_name !== undefined) throw new Error(`GitHub record ${index + 1} is a release, not an issue or pull request.`);
      if (release && !string(item.tag_name ?? item.tagName)) throw new Error(`GitHub release ${index + 1} requires a tag.`);
      if (!release && !uniqueId(item.number)) throw new Error(`GitHub record ${index + 1} requires a positive issue or pull request number.`);

      const nodeId = string(item.node_id) ?? (typeof item.id === "string" && !/^\d+$/.test(item.id) ? string(item.id) : undefined);
      const databaseId = uniqueId(item.databaseId ?? item.database_id ?? item.id);
      if (!nodeId && !databaseId) throw new Error(`GitHub record ${index + 1} requires a stable node ID or numeric API ID.`);
      const key = stableKey(provider, ...(opts.sourceId ? [opts.sourceId] : []), nodeId ? "node" : "id", (nodeId ?? databaseId)!);
      const created = string(item.created_at ?? item.createdAt);
      const actor = asRecord(item.user ?? item.author);
      const common = {
        title: string(release ? item.name : item.title),
        url: sourceUrl(item.html_url ?? (typeof item.url === "string" && !item.url.startsWith("https://api.github.com/") ? item.url : undefined), warnings, "url"),
        author: string(actor?.login),
        created_at: created,
        body: typeof item.body === "string" ? item.body : undefined,
      };
      if (release) {
        return { key, fields: {
          ...common, tag_name: string(item.tag_name ?? item.tagName),
          draft: typeof item.draft === "boolean" ? item.draft : typeof item.isDraft === "boolean" ? item.isDraft : undefined,
          prerelease: typeof item.prerelease === "boolean" ? item.prerelease : typeof item.isPrerelease === "boolean" ? item.isPrerelease : undefined,
          published_at: string(item.published_at ?? item.publishedAt),
        } };
      }
      const issue = {
        ...common, number: numeric(item.number) ?? Number(uniqueId(item.number)), state: string(item.state)?.toLowerCase(),
        labels: !opts.mapping || Object.hasOwn(opts.mapping, "labels")
          ? githubLabels(item.labels, index, warnings) : undefined,
        updated_at: string(item.updated_at ?? item.updatedAt),
      };
      return { key, fields: pull ? {
        ...issue,
        draft: typeof item.draft === "boolean" ? item.draft : typeof item.isDraft === "boolean" ? item.isDraft : undefined,
        merged_at: string(item.merged_at ?? item.mergedAt),
        base: string(asRecord(item.base)?.ref ?? item.baseRefName),
        head: string(asRecord(item.head)?.ref ?? item.headRefName),
      } : issue };
    },
  };
}

function sheetSource(input: unknown, opts: ExternalRowOptions, warnings: Set<string>): Source {
  if (!opts.sourceId) throw new Error("Google Sheets requires sourceId identifying the spreadsheet and sheet.");
  if (!opts.keyField) throw new Error("Google Sheets requires keyField naming the external-key header.");
  const envelope = asRecord(input);
  const values = Array.isArray(input) ? input : envelope?.values;
  if (!Array.isArray(values) || !values.length || !values.every(Array.isArray)) {
    throw new Error("Expected a Google Sheets ValueRange with a header and values rows.");
  }
  if (envelope?.majorDimension && !["ROWS", "COLUMNS"].includes(String(envelope.majorDimension))) {
    throw new Error("Google Sheets majorDimension must be ROWS or COLUMNS.");
  }
  if (values.length > MAX_DATABASE_SYNC_ROWS + 1 || values.some(series => series.length > MAX_DATABASE_SYNC_ROWS + 1)) {
    throw new Error("Google Sheets range exceeds 200 columns or 200 data rows.");
  }
  const rows: unknown[][] = envelope?.majorDimension === "COLUMNS"
    ? Array.from({ length: Math.max(...values.map(column => column.length)) }, (_, index) => values.map(column => column[index]))
    : values;
  const [header, ...records] = rows;
  if (!header?.length || header.length > MAX_DATABASE_SYNC_COLUMNS) throw new Error("Expected 1–200 Google Sheets headers.");
  const names = header.map(value => name(value, "spreadsheet header"));
  if (new Set(names.map(item => item.toLowerCase())).size !== names.length) throw new Error("Duplicate Google Sheets headers.");
  const keyIndex = names.indexOf(opts.keyField);
  if (keyIndex < 0) throw new Error("Google Sheets keyField does not match a header.");
  const sourceId = opts.sourceId;
  return {
    records, fields: Object.fromEntries(names.map(header => [header, header])),
    convert(value, index) {
      const row = value as unknown[];
      if (row.length > names.length) throw new Error(`Google Sheets row ${index + 2} has values beyond the headers.`);
      if (row.every(entry => entry === undefined || entry === null || entry === "")) {
        warnings.add("Skipped blank spreadsheet rows.");
        return null;
      }
      const rawKey = row[keyIndex];
      const key = string(rawKey) ?? (typeof rawKey === "number" && Number.isSafeInteger(rawKey) ? String(rawKey) : undefined);
      if (key === undefined) throw new Error(`Google Sheets row ${index + 2} requires a nonblank text or safe integer key.`);
      return {
        key: stableKey("google_sheets", sourceId, key),
        fields: Object.fromEntries(names.flatMap((name, field) => {
          const value = row[field];
          return value == null ? [] : [[name, cell(value, name)]];
        })),
      };
    },
  };
}

const jiraFields = {
  issue_key: "Issue key", summary: "Title", status: "Status", url: "URL", labels: "Labels",
  issue_type: "Issue type", priority: "Priority", assignee: "Assignee", created: "Created",
  updated: "Updated", due_date: "Due", description: "Description",
};

function jiraDescription(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const root = asRecord(value);
  if (!root || root.type !== "doc") return undefined;
  const parts: string[] = [];
  function walk(value: unknown, level: number) {
    if (level > 32) throw new Error("Jira description exceeds the supported nesting depth.");
    const node = asRecord(value);
    if (!node) return;
    if (node.type === "text" && typeof node.text === "string") parts.push(node.text);
    if (node.type === "hardBreak") parts.push("\n");
    if (Array.isArray(node.content)) node.content.forEach(child => walk(child, level + 1));
    if (["paragraph", "heading", "listItem", "blockquote", "codeBlock"].includes(String(node.type))) parts.push("\n");
  }
  walk(root, 0);
  return parts.join("").trimEnd();
}

function jiraSource(input: unknown, opts: ExternalRowOptions, warnings: Set<string>): Source {
  return {
    records: entries(input, ["issues", "items"], warnings), fields: jiraFields,
    convert(value, index) {
      const issue = record(value, `Jira record ${index + 1}`);
      const data = issue.fields === undefined ? issue : record(issue.fields, `Jira issue ${index + 1} fields`);
      const projectKey = string(issue.key);
      const id = uniqueId(issue.id);
      const self = sourceUrl(issue.self, warnings, "self");
      const site = self ? new URL(self) : undefined;
      const gateway = site?.hostname === "api.atlassian.com";
      const gatewaySite = gateway ? /^\/ex\/jira\/([^/]+)/.exec(site.pathname)?.[1] : undefined;
      const contextPath = site?.pathname.match(/^(.*?)(?:\/rest\/api\/|\/browse\/)/)?.[1] ?? "";
      const issuer = opts.sourceId ?? string(issue.cloudId) ??
        (gateway ? gatewaySite : site ? site.host + contextPath : undefined);
      if (!id || !issuer) throw new Error(`Jira issue ${index + 1} requires a numeric ID and sourceId or Jira self URL.`);
      const browseUrl = site && !gateway && projectKey && /^[A-Z][A-Z0-9_]*-\d+$/i.test(projectKey)
        ? new URL(`${contextPath}/browse/${projectKey}`, site.origin).href : undefined;
      return {
        key: stableKey("jira_issues", issuer, id),
        fields: {
          issue_key: projectKey,
          summary: string(data.summary), status: label(data.status),
          url: sourceUrl(issue.url, warnings, "url") ?? browseUrl,
          labels: labels(data.labels), issue_type: label(data.issuetype), priority: label(data.priority),
          assignee: string(asRecord(data.assignee)?.displayName),
          created: string(data.created)?.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"),
          updated: string(data.updated)?.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"),
          due_date: string(data.duedate),
          description: jiraDescription(data.description),
        },
      };
    },
  };
}

function notionRichText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map(item => {
    const run = asRecord(item);
    const content = run?.plain_text ?? asRecord(run?.text)?.content;
    return typeof content === "string" ? content : "";
  }).join("");
}
function notionProperty(value: unknown, property: string, warnings: Set<string>, depth = 0): CellValue | undefined {
  if (depth > 2) return undefined;
  const prop = record(value, `Notion property '${property}'`);
  const type = string(prop.type);
  const raw = type === undefined ? undefined : prop[type];
  switch (type) {
    case "title":
    case "rich_text":
      return notionRichText(raw);
    case "number":
      return numeric(raw);
    case "checkbox":
    case "boolean":
      return typeof raw === "boolean" ? raw : undefined;
    case "select":
    case "status":
      return label(raw);
    case "multi_select":
      return labels(raw);
    case "url":
      return sourceUrl(raw, warnings, property);
    case "created_time":
    case "last_edited_time":
    case "string":
      return typeof raw === "string" ? raw : undefined;
    case "date": {
      const date = asRecord(raw);
      if (date?.end) warnings.add("Notion date ranges were converted to their start dates.");
      return string(date?.start);
    }
    case "formula":
    case "rollup":
      return raw == null ? undefined : notionProperty(raw, property, warnings, depth + 1);
    case "relation": {
      const ids = Array.isArray(raw) ? raw.flatMap(item => string(asRecord(item)?.id) ?? []) : [];
      if (!Array.isArray(raw) || prop.has_more === true || prop.next_cursor || ids.length !== raw.length) {
        warnings.add(`Omitted incomplete Notion relation '${property}'. Supply all related page IDs to sync this field.`);
        return undefined;
      }
      return ids;
    }
    case "people":
      return Array.isArray(raw) ? raw.flatMap(item => string(asRecord(item)?.name) ?? []) : undefined;
    case "unique_id": {
      const number = uniqueId(asRecord(raw)?.number);
      return number ? [string(asRecord(raw)?.prefix), number].filter(Boolean).join("-") : undefined;
    }
    case "email":
    case "phone_number":
    case "files":
    case "created_by":
    case "last_edited_by":
    case "array":
      warnings.add(`Omitted unsupported Notion property type '${type}'.`);
      return undefined;
    default:
      if (type) warnings.add("Omitted unsupported Notion property types.");
      return undefined;
  }
}

function notionSource(input: unknown, opts: ExternalRowOptions, warnings: Set<string>): Source {
  const records = entries(input, ["results", "pages"], warnings);
  const fields: Record<string, string> = Object.create(null);
  let fieldCount = 0;
  for (const value of records) {
    const page = record(value, "a Notion database page");
    if (page.object !== undefined && page.object !== "page") throw new Error("Expected Notion database page objects.");
    for (const key of Object.keys(record(page.properties, "Notion database page properties"))) {
      if (Object.hasOwn(fields, key)) continue;
      if (++fieldCount > MAX_DATABASE_SYNC_COLUMNS) throw new Error("Notion export exceeds 200 properties.");
      fields[name(key, "Notion property name")] = key;
    }
  }
  return {
    records, fields,
    convert(value, index) {
      const page = record(value, `Notion page ${index + 1}`);
      const id = string(page.id);
      if (!id || !/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(id)) {
        throw new Error(`Notion page ${index + 1} requires a valid page UUID.`);
      }
      const properties = record(page.properties, "Notion database page properties");
      return {
        key: stableKey("notion_database", ...(opts.sourceId ? [opts.sourceId] : []), id.replace(/-/g, "").toLowerCase()),
        fields: Object.fromEntries(Object.entries(properties)
          .filter(([property]) => !opts.mapping || Object.hasOwn(opts.mapping, property))
          .map(([property, value]) => [property, notionProperty(value, property, warnings)])),
      };
    },
  };
}

/** Convert an exported payload into a bounded, deterministic keyed batch. */
export function convertExternalRows(provider: ExternalRowProvider, payload: unknown, options: ExternalRowOptions = {}): {
  keyColumn: string;
  rows: Record<string, unknown>[];
  warnings: string[];
} {
  if (!EXTERNAL_ROW_PROVIDERS.includes(provider)) throw new Error("Unsupported external row provider.");
  const serialized = JSON.stringify(payload);
  if (!serialized || Buffer.byteLength(serialized) > MAX_EXPORT_BYTES) throw new Error("External export must be JSON and no larger than 2 MiB.");
  if (options.sourceId !== undefined) name(options.sourceId, "sourceId");
  if (options.keyField !== undefined) {
    if (provider !== "google_sheets") throw new Error("keyField is only supported for Google Sheets.");
    name(options.keyField, "keyField");
  }
  const keyColumn = name(options.keyColumn ?? "External ID", "key column");
  const input = unwrapExport(payload);
  const warnings = new Set<string>();
  const source = provider === "google_sheets" ? sheetSource(input, options, warnings)
    : provider === "jira_issues" ? jiraSource(input, options, warnings)
    : provider === "notion_database" ? notionSource(input, options, warnings)
    : githubSource(provider, input, options, warnings);
  if (!source.records.length || source.records.length > MAX_DATABASE_SYNC_ROWS) {
    throw new Error("External export requires 1–200 source records.");
  }
  if (options.mapping !== undefined) record(options.mapping, "field mapping");
  const mappings = Object.entries(options.mapping ?? source.fields).filter(([, target]) => {
    if (options.mapping !== undefined || target.toLowerCase() !== keyColumn.toLowerCase()) return true;
    warnings.add("The generated external key takes precedence over a source column of the same name.");
    return false;
  });
  if (mappings.length >= MAX_DATABASE_SYNC_COLUMNS) throw new Error("External mapping plus key must fit within 200 columns.");
  const targetNames = new Set([keyColumn.toLowerCase()]);
  for (const [field, target] of mappings) {
    if (!Object.hasOwn(source.fields, field)) throw new Error(`Unsupported source field '${field}' for provider '${provider}'.`);
    const identity = name(target, "target column").toLowerCase();
    if (targetNames.has(identity)) throw new Error(`Duplicate mapped target column '${target}'.`);
    targetNames.add(identity);
  }
  const keys = new Set<string>();
  const rows = source.records.flatMap((record, index) => {
    const entry = source.convert(record, index);
    if (!entry) return [];
    if (keys.has(entry.key)) throw new Error(`Duplicate external key at source record ${index + 1}.`);
    keys.add(entry.key);
    return [Object.fromEntries([[keyColumn, entry.key], ...mappings.flatMap(([field, target]) => {
      const value = cell(entry.fields[field], field);
      return value === undefined ? [] : [[target, value]];
    })])];
  });
  if (!rows.length) throw new Error("No supported source records remained after conversion.");
  return { keyColumn, rows, warnings: [...warnings] };
}
