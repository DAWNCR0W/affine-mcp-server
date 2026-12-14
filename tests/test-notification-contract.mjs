#!/usr/bin/env node
import { z } from "zod/v4";
import { toolOutputSchemaFor } from "../dist/toolOutputSchemas.js";
import { registerNotificationTools } from "../dist/tools/notifications.js";
import { ToolFailure } from "../dist/util/mcp.js";

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function expectEqual(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function expectToolFailure(result, expected, label) {
  const payload = result.structuredContent;
  expect(result.isError === true, `${label}: MCP isError must be true`);
  expectEqual(payload.ok, false, `${label}: ok`);
  expectEqual(payload.code, expected.code, `${label}: code`);
  expectEqual(payload.retryable, expected.retryable, `${label}: retryable`);
  expectEqual(payload.status, expected.status, `${label}: status`);
  expect(typeof payload.error === "string" && payload.error.length > 0, `${label}: error message`);
  expect(!("success" in payload), `${label}: failure must not include success`);
  return payload;
}

async function expectRejected(promise, messagePattern, label) {
  try {
    await promise;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    expect(messagePattern.test(message), `${label}: unexpected error: ${message}`);
    return;
  }
  throw new Error(`${label}: expected rejection`);
}

function makeConnection() {
  return {
    totalCount: 42,
    pageInfo: {
      hasNextPage: true,
      endCursor: "cursor-3",
    },
    edges: [
      {
        cursor: "cursor-1",
        node: {
          id: "notification-1",
          type: "comment",
          body: { text: "First" },
          read: false,
          level: "info",
          createdAt: "2026-07-10T00:00:00.000Z",
          updatedAt: "2026-07-10T00:00:00.000Z",
        },
      },
      {
        cursor: "cursor-2",
        node: {
          id: "notification-2",
          type: "mention",
          body: { text: "Second" },
          read: true,
          level: "info",
          createdAt: "2026-07-10T00:01:00.000Z",
          updatedAt: "2026-07-10T00:01:00.000Z",
        },
      },
      {
        cursor: "cursor-3",
        node: {
          id: "notification-3",
          type: "comment",
          body: { text: "Third" },
          read: false,
          level: "warning",
          createdAt: "2026-07-10T00:02:00.000Z",
          updatedAt: "2026-07-10T00:02:00.000Z",
        },
      },
    ],
  };
}

const tools = new Map();
const server = {
  registerTool(name, definition, handler) {
    tools.set(name, { definition, handler });
  },
};

const requests = [];
const readAllResults = [true, false];
let nextRequestError = null;
let nextListResponse;
let nextReadAllResponse;
const gql = {
  async request(query, variables) {
    requests.push({ query, variables });
    if (nextRequestError) {
      const error = nextRequestError;
      nextRequestError = null;
      throw error;
    }
    if (query.includes("ReadAllNotifications")) {
      if (nextReadAllResponse !== undefined) {
        const response = nextReadAllResponse;
        nextReadAllResponse = undefined;
        return response;
      }
      return { readAllNotifications: readAllResults.shift() };
    }
    if (nextListResponse !== undefined) {
      const response = nextListResponse;
      nextListResponse = undefined;
      return response;
    }
    expect(/body @include\(if: \$includeBody\)/.test(query), "notification body must be projected by GraphQL");
    const notifications = makeConnection();
    if (!variables.includeBody) {
      for (const { node } of notifications.edges) delete node.body;
    }
    return {
      currentUser: {
        notifications,
      },
    };
  },
};

registerNotificationTools(server, gql);

const listTool = tools.get("list_notifications");
const readAllTool = tools.get("read_all_notifications");
expect(listTool, "list_notifications was not registered");
expect(readAllTool, "read_all_notifications was not registered");
expect(
  listTool.definition.description.includes("only the fetched page"),
  "list_notifications description must disclose page-local unread filtering",
);
expect(
  readAllTool.definition.description.includes("not_applied"),
  "read_all_notifications description must disclose false-result semantics",
);

const initialResult = await listTool.handler({});
const initial = initialResult.structuredContent;
const listSchema = toolOutputSchemaFor("list_notifications");
expect(listSchema.safeParse(initial).success, "the reported list must satisfy the advertised output schema");
expect(!listSchema.safeParse({ kind: initial.kind }).success, "an incomplete list must fail output validation");
const listProperties = z.toJSONSchema(listSchema).properties;
for (const field of ["notifications", "pagination", "counts", "filter"]) {
  expect(Object.hasOwn(listProperties, field), `notification list output must advertise ${field}`);
}
expect(!Object.hasOwn(listProperties, "items"), "notification list does not return an items envelope");
expectEqual(initial.kind, "notification.list", "list envelope kind");
expectEqual(initial.pagination, {
  mode: "initial",
  input: { first: 20, offset: null, after: null },
  pageInfo: { hasNextPage: true, endCursor: "cursor-3" },
}, "initial pagination envelope");
expectEqual(initial.counts, {
  serverTotalCount: 42,
  serverUnreadTotalCount: null,
  fetchedPageCount: 3,
  unreadOnFetchedPageCount: 2,
  returnedCount: 3,
}, "initial count envelope");
expectEqual(initial.notifications.map((notification) => notification.cursor), [
  "cursor-1",
  "cursor-2",
  "cursor-3",
], "edge cursors must be preserved on notifications");
expectEqual(initial.filter, {
  unreadOnly: false,
  scope: "none",
  serverSide: false,
  affectsServerTotalCount: false,
  affectsPageInfo: false,
}, "unfiltered filter metadata");
expectEqual(requests[0].variables.pagination, { first: 20 }, "default GraphQL pagination variables");
expectEqual(requests[0].variables.includeBody, true, "default request must fetch bodies");
expectEqual(initial.notifications[0].body, { text: "First" }, "full response must retain notification bodies");

const unreadResult = await listTool.handler({ first: 3, offset: 10, unreadOnly: true });
const unread = unreadResult.structuredContent;
expectEqual(unread.notifications.map((notification) => notification.id), [
  "notification-1",
  "notification-3",
], "unreadOnly must filter only unread nodes from the fetched page");
expectEqual(unread.counts, {
  serverTotalCount: 42,
  serverUnreadTotalCount: null,
  fetchedPageCount: 3,
  unreadOnFetchedPageCount: 2,
  returnedCount: 2,
}, "unread count envelope");
expectEqual(unread.filter, {
  unreadOnly: true,
  scope: "fetched_page",
  serverSide: false,
  affectsServerTotalCount: false,
  affectsPageInfo: false,
}, "page-local unread filter metadata");
expectEqual(unread.pagination.pageInfo, {
  hasNextPage: true,
  endCursor: "cursor-3",
}, "unread filtering must not rewrite server pageInfo");
expectEqual(requests[1].variables.pagination, {
  first: 3,
  offset: 10,
}, "offset GraphQL pagination variables");

const cursorResult = await listTool.handler({ first: 5, after: "  cursor-before  " });
const cursorPage = cursorResult.structuredContent;
expectEqual(cursorPage.pagination.mode, "cursor", "cursor pagination mode");
expectEqual(cursorPage.pagination.input.after, "cursor-before", "cursor normalization");
expectEqual(requests[2].variables.pagination, {
  first: 5,
  after: "cursor-before",
}, "cursor GraphQL pagination variables");

const metadataOnly = (await listTool.handler({ includeBody: false })).structuredContent;
expectEqual(requests[3].variables.includeBody, false, "metadata request must omit bodies in GraphQL");
expectEqual(metadataOnly.notifications, initial.notifications.map(({ body, ...notification }) => notification),
  "metadata requests must retain every notification field except the body");
expectEqual(metadataOnly.pagination, initial.pagination, "metadata requests must retain server page metadata");
expectEqual(metadataOnly.counts, initial.counts, "metadata requests must retain server and page counts");

const invalidCases = [
  [{ first: 0 }, /greater than or equal to 1/, "first lower bound"],
  [{ first: 101 }, /less than or equal to 100/, "first upper bound"],
  [{ first: 1.5 }, /integer/, "first integer bound"],
  [{ offset: -1 }, /greater than or equal to 0/, "offset lower bound"],
  [{ offset: 1.5 }, /integer/, "offset integer bound"],
  [{ offset: 2_147_483_648 }, /less than or equal to 2147483647/, "offset GraphQL bound"],
  [{ after: "   " }, /at least 1 character/, "empty cursor"],
  [{ after: "x".repeat(2_049) }, /at most 2048 character/, "cursor length bound"],
  [{ offset: 0, after: "cursor" }, /mutually exclusive/, "offset/after conflict"],
];
for (const [args, pattern, label] of invalidCases) {
  await expectRejected(listTool.handler(args), pattern, label);
}
expectEqual(requests.length, 4, "invalid pagination must fail before GraphQL requests");

const malformedListCases = [
  {
    label: "null current user",
    response: { currentUser: null },
    status: "auth_required",
    message: /authentication may be missing or expired/i,
  },
  {
    label: "null notifications",
    response: { currentUser: { notifications: null } },
    status: "invalid_response",
    message: /notifications is null/i,
  },
  {
    label: "malformed connection",
    response: { currentUser: { notifications: [] } },
    status: "invalid_response",
    message: /notifications is missing or malformed/i,
  },
  {
    label: "missing edges",
    response: { currentUser: { notifications: { totalCount: 0, pageInfo: { hasNextPage: false } } } },
    status: "invalid_response",
    message: /notifications\.edges is missing or malformed/i,
  },
  {
    label: "malformed edge",
    response: {
      currentUser: {
        notifications: { edges: [null], totalCount: 1, pageInfo: { hasNextPage: false } },
      },
    },
    status: "invalid_response",
    message: /edges\[0\] is malformed/i,
  },
  {
    label: "missing edge cursor",
    response: {
      currentUser: {
        notifications: {
          edges: [{ node: { id: "notification-1" } }],
          totalCount: 1,
          pageInfo: { hasNextPage: false },
        },
      },
    },
    status: "invalid_response",
    message: /cursor is missing or malformed/i,
  },
  {
    label: "missing edge node",
    response: {
      currentUser: {
        notifications: {
          edges: [{ cursor: "cursor-1", node: null }],
          totalCount: 1,
          pageInfo: { hasNextPage: false },
        },
      },
    },
    status: "invalid_response",
    message: /node is missing or malformed/i,
  },
  {
    label: "malformed edge node",
    response: {
      currentUser: {
        notifications: {
          edges: [{ cursor: "cursor-1", node: {} }],
          totalCount: 1,
          pageInfo: { hasNextPage: false },
        },
      },
    },
    status: "invalid_response",
    message: /node\.id is missing or malformed/i,
  },
  {
    label: "malformed read state",
    response: {
      currentUser: {
        notifications: {
          edges: [{ cursor: "cursor-1", node: { id: "notification-1", read: "false" } }],
          totalCount: 1,
          pageInfo: { hasNextPage: false },
        },
      },
    },
    status: "invalid_response",
    message: /node\.read is missing or malformed/i,
  },
  {
    label: "missing next-page cursor",
    response: {
      currentUser: {
        notifications: {
          edges: [{ cursor: "cursor-1", node: { id: "notification-1", read: false } }],
          totalCount: 2,
          pageInfo: { hasNextPage: true, endCursor: null },
        },
      },
    },
    status: "invalid_response",
    message: /endCursor is missing or malformed/i,
  },
  {
    label: "missing total count",
    response: {
      currentUser: {
        notifications: { edges: [], pageInfo: { hasNextPage: false } },
      },
    },
    status: "invalid_response",
    message: /totalCount is missing or malformed/i,
  },
  {
    label: "missing page info",
    response: { currentUser: { notifications: { edges: [], totalCount: 0 } } },
    status: "invalid_response",
    message: /pageInfo is missing or malformed/i,
  },
  {
    label: "missing has-next-page",
    response: {
      currentUser: { notifications: { edges: [], totalCount: 0, pageInfo: {} } },
    },
    status: "invalid_response",
    message: /hasNextPage is missing or malformed/i,
  },
];

for (const malformed of malformedListCases) {
  nextListResponse = malformed.response;
  const result = await listTool.handler({ first: 5 });
  const payload = expectToolFailure(result, {
    code: "notification_list_failed",
    retryable: false,
    status: malformed.status,
  }, malformed.label);
  expect(malformed.message.test(payload.error), `${malformed.label}: unexpected error: ${payload.error}`);
}

for (const [label, args, notifications] of [
  ["stalled continuation", { after: "cursor-3" }, makeConnection()],
  ["empty nonterminal page", {}, { ...makeConnection(), edges: [] }],
  ["oversized page", { first: 2 }, makeConnection()],
  ["inconsistent total", {}, { ...makeConnection(), totalCount: 2 }],
]) {
  nextListResponse = { currentUser: { notifications } };
  expectToolFailure(await listTool.handler(args), {
    code: "notification_list_failed",
    retryable: false,
    status: "invalid_response",
  }, label);
}

nextRequestError = new Error("GraphQL HTTP 401: session expired");
const authFailure = await listTool.handler({ first: 5 });
expectToolFailure(authFailure, {
  code: "notification_list_failed",
  retryable: false,
  status: "auth_required",
}, "list authentication failure");

nextRequestError = new Error("GraphQL error: Forbidden");
const authorizationFailure = await listTool.handler({ first: 5 });
expectToolFailure(authorizationFailure, {
  code: "notification_list_failed",
  retryable: false,
  status: "auth_required",
}, "list authorization failure");

nextRequestError = new Error("notification backend unavailable");
const listFailure = await listTool.handler({ first: 5 });
const listFailurePayload = expectToolFailure(listFailure, {
  code: "notification_list_failed",
  retryable: true,
  status: "failed",
}, "list failure contract");
expectEqual(listFailurePayload.kind, "notification.list", "list failure kind");
expectEqual(listFailurePayload.error, "notification backend unavailable", "list failure error");
expect(listSchema.safeParse(listFailurePayload).success, "the advertised list schema must retain the error envelope");

const appliedResult = (await readAllTool.handler({})).structuredContent;
const readAllSchema = toolOutputSchemaFor("read_all_notifications");
expect(readAllSchema.safeParse(appliedResult).success, "the read-all receipt must satisfy the advertised output schema");
const readAllProperties = z.toJSONSchema(readAllSchema).properties;
for (const field of ["applied", "status", "serverResult"]) {
  expect(Object.hasOwn(readAllProperties, field), `read-all output must advertise ${field}`);
}
expectEqual(appliedResult, {
  kind: "notification.read_all",
  success: true,
  applied: true,
  status: "applied",
  serverResult: true,
  message: "AFFiNE reported that all notifications were marked as read.",
}, "truthful applied read-all contract");

const notAppliedToolResult = await readAllTool.handler({});
const notAppliedResult = expectToolFailure(notAppliedToolResult, {
  code: "notification_update_failed",
  retryable: false,
  status: "not_applied",
}, "not-applied read-all contract");
expect(readAllSchema.safeParse(notAppliedResult).success, "the advertised schema must accept a rejected mutation receipt");
expectEqual(notAppliedResult, {
  kind: "notification.read_all",
  applied: false,
  status: "not_applied",
  serverResult: false,
  ok: false,
  error: "AFFiNE did not report applying the read-all mutation; notification state may be unchanged.",
  code: "notification_update_failed",
  retryable: false,
  recoveryGuidance: "Check the error details and active workspace. For a write, inspect the target before retrying to avoid duplicating a completed change.",
}, "truthful false read-all contract");
expect(
  !/all notifications marked as read/i.test(notAppliedResult.error),
  "false read-all responses must not use a success-like message",
);

nextReadAllResponse = null;
const malformedReadAll = await readAllTool.handler({});
const malformedReadAllPayload = expectToolFailure(malformedReadAll, {
  code: "notification_update_failed",
  retryable: false,
  status: "failed",
}, "malformed read-all response");
expectEqual(malformedReadAllPayload.applied, false, "malformed read-all applied");
expectEqual(malformedReadAllPayload.serverResult, null, "malformed read-all server result");
expect(readAllSchema.safeParse(malformedReadAllPayload).success, "the advertised schema must accept an unknown server result on failure");
expect(
  /readAllNotifications is missing or malformed/i.test(malformedReadAllPayload.error),
  `malformed read-all response: unexpected error: ${malformedReadAllPayload.error}`,
);

nextRequestError = new Error("notification mutation timed out");
const failedReadAll = await readAllTool.handler({});
const failedReadAllPayload = expectToolFailure(failedReadAll, {
  code: "notification_update_failed",
  retryable: false,
  status: "failed",
}, "read-all exception contract");
expectEqual(failedReadAllPayload.kind, "notification.read_all", "read-all exception kind");
expectEqual(failedReadAllPayload.applied, false, "read-all exception applied");
expectEqual(failedReadAllPayload.serverResult, null, "read-all exception server result");
expectEqual(failedReadAllPayload.error, "notification mutation timed out", "read-all exception error");

nextRequestError = new Error("GraphQL error: unauthenticated");
const failedAuthReadAll = await readAllTool.handler({});
const failedAuthReadAllPayload = expectToolFailure(failedAuthReadAll, {
  code: "notification_update_failed",
  retryable: false,
  status: "failed",
}, "read-all authentication failure");
expectEqual(failedAuthReadAllPayload.kind, "notification.read_all", "read-all auth failure kind");

nextRequestError = new ToolFailure("Session check failed.", "auth_required");
const structuredAuthFailure = expectToolFailure(await listTool.handler({}), {
  code: "notification_list_failed",
  retryable: false,
  status: "auth_required",
}, "structured upstream authentication failure");
expectEqual(structuredAuthFailure.causeCode, "auth_required", "preserve upstream authentication cause");

console.log(JSON.stringify({
  ok: true,
  cases: [
    "stable list envelope",
    "edge cursor preservation",
    "page-local unread semantics",
    "server and returned counts",
    "offset pagination",
    "cursor pagination",
    "pagination bounds",
    "offset/after conflict",
    "null authentication response",
    "strict upstream response contracts",
    "non-retryable authentication failures",
    "non-retryable malformed mutation response",
    "truthful read-all true response",
    "truthful read-all false response",
    "stable list failure envelope",
    "stable read-all failure envelope",
  ],
}, null, 2));
