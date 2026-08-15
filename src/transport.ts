/**
 * Transports: stdio (default, for Claude Desktop / Cursor / CLI agents) and
 * streamable HTTP (--http, for remote agents), served with Bun.serve.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** Stdio mode: JSON-RPC over stdin/stdout. All logs must go to stderr. */
export async function startStdio(server: McpServer): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[${new Date().toISOString()}] seo-api-mcp ready (stdio)`);
}

/** Streamable HTTP mode: session-per-connection on POST /mcp. */
export async function startHttp(server: McpServer, port: number): Promise<void> {
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();

  const createSessionTransport = async (): Promise<WebStandardStreamableHTTPServerTransport> => {
    const transport = new WebStandardStreamableHTTPServerTransport();
    await server.connect(transport);
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    return transport;
  };

  Bun.serve({
    port,
    async fetch(req) {
      const url = new URL(req.url);
      const sessionId = req.headers.get("mcp-session-id");

      if (url.pathname === "/health") {
        return new Response("ok", { status: 200 });
      }

      if (url.pathname !== "/mcp") {
        return new Response("Not Found", { status: 404 });
      }

      if (req.method === "GET") {
        // Standalone SSE stream for notifications — reject without a session.
        if (!sessionId || !sessions.has(sessionId)) {
          return new Response("Missing or invalid mcp-session-id", { status: 400 });
        }
      }

      if (sessionId) {
        const existing = sessions.get(sessionId);
        if (!existing) {
          return new Response("Unknown session", { status: 404 });
        }
        return await existing.handleRequest(req);
      }

      if (req.method === "DELETE") {
        return new Response("Method not allowed without a session", { status: 405 });
      }

      if (req.method === "POST") {
        const transport = await createSessionTransport();
        const response = await transport.handleRequest(req);
        if (transport.sessionId) {
          sessions.set(transport.sessionId, transport);
        }
        return response;
      }

      return new Response("Method Not Allowed", { status: 405 });
    },
  });

  console.error(`[${new Date().toISOString()}] seo-api-mcp ready (streamable HTTP on http://127.0.0.1:${port}/mcp)`);
}
