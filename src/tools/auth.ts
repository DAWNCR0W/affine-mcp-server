import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v3";
import { GraphQLClient } from "../graphqlClient.js";
import { loginWithPassword } from "../auth.js";
import { text, ToolFailure } from "../util/mcp.js";

export function registerAuthTools(server: McpServer, gql: GraphQLClient, baseUrl: string) {
  const signInHandler = async (parsed: { email: string; password: string }) => {
    const { cookieHeader, expiresAt } = await loginWithPassword(baseUrl, parsed.email, parsed.password, gql.headers);
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      throw new ToolFailure("Sign-in returned an expired session cookie.", "auth_required");
    }
    gql.setCookie(cookieHeader);
    return text({ signedIn: true });
  };
  server.registerTool(
    "sign_in",
    {
      title: "Sign In",
      description: "Sign in to AFFiNE using email and password; sets session cookies for subsequent calls.",
      inputSchema: {
        email: z.string().email().describe("AFFiNE account email address."),
        password: z.string().min(1).describe("AFFiNE account password. Use a dedicated least-privilege account for unattended deployments.")
      }
    },
    signInHandler as any
  );
}
