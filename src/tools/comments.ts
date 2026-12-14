import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v3";
import { GraphQLClient } from "../graphqlClient.js";
import { receipt, text, toolError, ToolFailure } from "../util/mcp.js";
import { normalizeCommentContent } from "../util/commentContent.js";
import { BoundedOffset, BoundedPageSize } from "../util/inputSchemas.js";

const CommentContent = z.union([
  z.string(),
  z.record(z.unknown()),
]).describe("Plain comment text, a legacy { text } object, or a native AFFiNE { snapshot } payload. Plain text is converted to a renderable BlockSuite snapshot.");
const CommentPageSize = BoundedPageSize.describe("Maximum number of comments to return from the AFFiNE pagination connection (1-200).");
const CommentOffset = BoundedOffset.describe("Zero-based offset (maximum 1,000,000). A positive value walks server pages. If after is supplied, it takes precedence over offset.");
const COMMENT_SKIP_PAGE_SIZE = 200;
const COMMENT_SKIP_TIMEOUT_MS = 30_000;
const COMMENT_CURSOR_GUIDANCE = "List without an offset, then pass pageInfo.endCursor as after to request the next page.";

type CommentPage = {
  totalCount: number;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  edges: unknown[];
};

function isCommentPage(page: CommentPage | undefined): page is CommentPage {
  return !!page && Number.isSafeInteger(page.totalCount) && page.totalCount >= 0
    && Array.isArray(page.edges) && page.edges.length <= page.totalCount
    && typeof page.pageInfo?.hasNextPage === "boolean";
}

export function registerCommentTools(server: McpServer, gql: GraphQLClient, defaults: { workspaceId?: string }) {
  const listCommentsHandler = async (parsed: { workspaceId?: string; docId: string; first?: number; offset?: number; after?: string; includeContent?: boolean }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId required (or set AFFINE_WORKSPACE_ID)");
    const offset = parsed.offset ?? 0;
    let after = parsed.after;
    const docVariables = { workspaceId, docId: parsed.docId };
    const seen = new Set<string>();
    const signal = offset > 0 && after === undefined ? AbortSignal.timeout(COMMENT_SKIP_TIMEOUT_MS) : undefined;
    const paginationTimeout = () =>
      new ToolFailure("Comment offset pagination timed out.", "comment_pagination_timeout", COMMENT_CURSOR_GUIDANCE);
    if (signal) {
      // AFFiNE's comments resolver only uses first and after, even though the shared
      // PaginationInput accepts offset. Walk the cursor without projecting bodies.
      const skipQuery = `
        query SkipComments($workspaceId: String!, $docId: String!, $first: Int!, $after: String) {
          workspace(id: $workspaceId) {
            comments(docId: $docId, pagination: {first: $first, after: $after}) {
              totalCount
              pageInfo { hasNextPage endCursor }
              edges { cursor }
            }
          }
        }
      `;
      const deadline = performance.now() + COMMENT_SKIP_TIMEOUT_MS;
      let remaining = offset;
      while (remaining > 0) {
        const first = Math.min(remaining, COMMENT_SKIP_PAGE_SIZE);
        const data = await gql.request<{ workspace: { comments: CommentPage } | null }>(
          skipQuery, { ...docVariables, first, after }, signal,
        ).catch(error => {
          if (signal.aborted) throw paginationTimeout();
          throw error;
        });
        if (performance.now() >= deadline) {
          throw paginationTimeout();
        }
        const page = data?.workspace?.comments;
        if (!isCommentPage(page) || page.edges.length > first) {
          throw new ToolFailure("AFFiNE returned an invalid comment page while applying the offset.", "comment_pagination_failed", COMMENT_CURSOR_GUIDANCE);
        }
        if (page.totalCount <= offset || !page.pageInfo.hasNextPage) {
          return text({ totalCount: page.totalCount, pageInfo: { hasNextPage: false, endCursor: null }, edges: [] });
        }
        if (!page.edges.length) {
          throw new ToolFailure("AFFiNE returned an empty comment page before the end of the offset.", "comment_pagination_failed", COMMENT_CURSOR_GUIDANCE);
        }
        const next: unknown = page.pageInfo.endCursor;
        if (typeof next !== "string" || !next.trim() || seen.has(next)) {
          throw new ToolFailure("AFFiNE did not advance the comment cursor while applying the offset.", "comment_pagination_failed", COMMENT_CURSOR_GUIDANCE);
        }
        seen.add(next);
        after = next;
        remaining -= page.edges.length;
      }
    }
    const query = `
      query ListComments($workspaceId: String!, $docId: String!, $first: Int, $after: String, $includeContent: Boolean!) {
        workspace(id: $workspaceId) {
          comments(docId: $docId, pagination: {first: $first, after: $after}) {
            totalCount
            pageInfo { hasNextPage endCursor }
            edges {
              cursor
              node {
                id
                content @include(if: $includeContent)
                createdAt
                updatedAt
                resolved
                user { id name avatarUrl }
                replies {
                  id
                  content @include(if: $includeContent)
                  createdAt
                  updatedAt
                  user { id name avatarUrl }
                }
              }
            }
          }
        }
      }
    `;
    const data = await gql.request<{ workspace?: { comments?: CommentPage } | null }>(query, {
      ...docVariables,
      first: parsed.first,
      after,
      includeContent: parsed.includeContent ?? true,
    }, signal).catch(error => {
      if (signal?.aborted) throw paginationTimeout();
      throw error;
    });
    if (signal?.aborted) throw paginationTimeout();
    const page = data?.workspace?.comments;
    if (!isCommentPage(page)
      || (parsed.first !== undefined && page.edges.length > parsed.first)
      || (page.pageInfo.hasNextPage && (typeof page.pageInfo.endCursor !== "string"
        || page.edges.length === 0 || !page.pageInfo.endCursor.trim()
        || page.pageInfo.endCursor === after || seen.has(page.pageInfo.endCursor)))) {
      throw new ToolFailure("AFFiNE returned an invalid comment page.", "comment_pagination_failed", COMMENT_CURSOR_GUIDANCE);
    }
    return text(page);
  };
  server.registerTool(
    "list_comments",
    {
      title: "List Comments",
      description: "List paginated comments for a document, including nested replies and resolution state. Use this before update_comment, delete_comment, or resolve_comment when you need the existing comment ids.",
      inputSchema: {
        workspaceId: z.string().optional().describe("AFFiNE workspace id. Omit only when AFFINE_WORKSPACE_ID is configured."),
        docId: z.string().describe("Document id whose comments should be listed."),
        first: CommentPageSize.optional(),
        offset: CommentOffset.optional(),
        after: z.string().optional().describe("Cursor from pageInfo.endCursor for fetching the next page."),
        includeContent: z.boolean().optional().describe("Set false to omit comment and reply contents when only ids or thread metadata are needed. Defaults to true."),
      }
    },
    listCommentsHandler as any
  );

  const createCommentHandler = async (parsed: { workspaceId?: string; docId: string; docTitle?: string; docMode?: "Page"|"Edgeless"|"page"|"edgeless"; content: any; mentions?: string[] }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId required (or set AFFINE_WORKSPACE_ID)");
    const mutation = `mutation CreateComment($input: CommentCreateInput!){ createComment(input:$input){ id content createdAt updatedAt resolved } }`;
    const normalizedDocMode = (parsed.docMode || 'page').toLowerCase() === 'edgeless' ? 'edgeless' : 'page';
    const normalizedContent = normalizeCommentContent(parsed.content);
    const input = { content: normalizedContent, docId: parsed.docId, workspaceId, docTitle: parsed.docTitle || "", docMode: normalizedDocMode, mentions: parsed.mentions };
    const data = await gql.request<{ createComment?: { id?: unknown } | null }>(mutation, { input });
    const comment = data?.createComment;
    if (typeof comment?.id !== "string" || !comment.id.trim()) {
      throw new ToolFailure(
        "AFFiNE did not confirm comment creation with a comment ID.",
        "comment_create_failed",
        "List comments on the document before retrying because the write may have persisted.",
      );
    }
    return receipt("comment.create", {
      ...comment,
      workspaceId,
      docId: parsed.docId,
      commentId: comment.id,
      comment,
    });
  };
  server.registerTool(
    "create_comment",
    {
      title: "Create Comment",
      description: "Create a new comment on an existing document. This writes collaboration state; use update_comment when editing an existing comment instead.",
      inputSchema: {
        workspaceId: z.string().optional().describe("AFFiNE workspace id. Omit only when AFFINE_WORKSPACE_ID is configured."),
        docId: z.string().describe("Document id that will receive the new comment."),
        docTitle: z.string().optional().describe("Optional document title stored with the comment metadata."),
        docMode: z.enum(["Page","Edgeless","page","edgeless"]).optional().describe("Document surface for the comment. Defaults to page."),
        content: CommentContent,
        mentions: z.array(z.string()).optional().describe("Optional AFFiNE user ids to mention in the comment.")
      }
    },
    createCommentHandler as any
  );

  const updateCommentHandler = async (parsed: { id: string; content: any }) => {
    try {
      const mutation = `mutation UpdateComment($input: CommentUpdateInput!){ updateComment(input:$input) }`;
      const normalizedContent = normalizeCommentContent(parsed.content);
      const data = await gql.request<{ updateComment: boolean }>(mutation, { input: { id: parsed.id, content: normalizedContent } });
      if (typeof data?.updateComment !== "boolean") {
        throw new Error("AFFiNE returned an invalid updateComment acknowledgment.");
      }
      if (!data.updateComment) {
        return toolError("AFFiNE did not confirm the comment update.", {
          code: "comment_update_failed",
          data: { kind: "comment.update", status: "not_applied", commentId: parsed.id, id: parsed.id },
        });
      }
      return receipt("comment.update", {
        status: "updated",
        commentId: parsed.id,
        id: parsed.id,
        success: true,
      });
    } catch (error) {
      return toolError(error, {
        code: "comment_update_failed",
        data: { kind: "comment.update", status: "failed", commentId: parsed.id, id: parsed.id },
      });
    }
  };
  server.registerTool(
    "update_comment",
    {
      title: "Update Comment",
      description: "Replace the content of an existing comment. This preserves the comment thread; use create_comment for a new thread.",
      inputSchema: {
        id: z.string().describe("Comment id returned by list_comments or create_comment."),
        content: CommentContent.describe("Replacement comment content accepted by AFFiNE.")
      }
    },
    updateCommentHandler as any
  );

  const deleteCommentHandler = async (parsed: { id: string }) => {
    try {
      const mutation = `mutation DeleteComment($id:String!){ deleteComment(id:$id) }`;
      const data = await gql.request<{ deleteComment: boolean }>(mutation, { id: parsed.id });
      if (typeof data?.deleteComment !== "boolean") {
        throw new Error("AFFiNE returned an invalid deleteComment acknowledgment.");
      }
      if (!data.deleteComment) {
        return toolError("AFFiNE did not confirm comment deletion.", {
          code: "comment_delete_failed",
          data: { kind: "comment.delete", status: "not_applied", commentId: parsed.id, id: parsed.id },
        });
      }
      return receipt("comment.delete", {
        status: "deleted",
        commentId: parsed.id,
        id: parsed.id,
        success: true,
      });
    } catch (error) {
      return toolError(error, {
        code: "comment_delete_failed",
        data: { kind: "comment.delete", status: "failed", commentId: parsed.id, id: parsed.id },
      });
    }
  };
  server.registerTool(
    "delete_comment",
    {
      title: "Delete Comment",
      description: "Delete an existing comment by id. This is destructive for that comment; use resolve_comment when you only want to mark a thread resolved.",
      inputSchema: {
        id: z.string().describe("Comment id returned by list_comments or create_comment.")
      }
    },
    deleteCommentHandler as any
  );

  const resolveCommentHandler = async (parsed: { id: string; resolved: boolean }) => {
    try {
      const mutation = `mutation ResolveComment($input: CommentResolveInput!){ resolveComment(input:$input) }`;
      const data = await gql.request<{ resolveComment: boolean }>(mutation, { input: parsed });
      if (typeof data?.resolveComment !== "boolean") {
        throw new Error("AFFiNE returned an invalid resolveComment acknowledgment.");
      }
      if (!data.resolveComment) {
        return toolError("AFFiNE did not confirm the comment resolution change.", {
          code: "comment_resolve_failed",
          data: { kind: "comment.resolve", status: "not_applied", commentId: parsed.id, id: parsed.id, resolved: parsed.resolved },
        });
      }
      return receipt("comment.resolve", {
        status: parsed.resolved ? "resolved" : "reopened",
        commentId: parsed.id,
        id: parsed.id,
        resolved: parsed.resolved,
        success: true,
      });
    } catch (error) {
      return toolError(error, {
        code: "comment_resolve_failed",
        data: { kind: "comment.resolve", status: "failed", commentId: parsed.id, id: parsed.id, resolved: parsed.resolved },
      });
    }
  };
  server.registerTool(
    "resolve_comment",
    {
      title: "Resolve Comment",
      description: "Set a comment thread's resolved state without changing its content. Use delete_comment only when the comment should be removed.",
      inputSchema: {
        id: z.string().describe("Comment id returned by list_comments or create_comment."),
        resolved: z.boolean().describe("true marks the comment resolved; false reopens it.")
      }
    },
    resolveCommentHandler as any
  );
}
