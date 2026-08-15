/**
 * Assembles the MCP server and registers all tools.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppConfig } from "./config";
import type { SearchConsoleClient } from "./searchconsole";
import type { AnalyticsDataClient } from "./analytics";
import { registerTools } from "./tools";
import { registerAnalyticsTools } from "./analyticsTools";

export const SERVER_NAME = "seo-api-mcp";
export const SERVER_VERSION = "0.2.0";

export function createMcpServer(
  client: SearchConsoleClient,
  config: AppConfig,
  analyticsClient?: AnalyticsDataClient,
): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });
  registerTools(server, client, config);
  if (analyticsClient) registerAnalyticsTools(server, analyticsClient, config);
  return server;
}
