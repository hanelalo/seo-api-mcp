/**
 * Entry point for the seo-api-mcp server.
 *
 * Usage:
 *   seo-api-mcp                  # stdio mode (default, for MCP clients)
 *   seo-api-mcp --http [--port 8931]   # streamable HTTP mode
 *
 * Configuration comes from environment variables / .env (see .env.example).
 */

import { loadConfig, hasCredentials, effectiveAuthMode, combinedScope, type AppConfig } from "./config";
import { GoogleServiceAccountAuth, OAuth2UserAuth, MissingCredentialsAuth, type AuthProvider } from "./auth";
import { SearchConsoleClient } from "./searchconsole";
import { AnalyticsDataClient } from "./analytics";
import { createMcpServer } from "./server";
import { startStdio, startHttp } from "./transport";

interface CliArgs {
  http: boolean;
  port: number | null;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { http: false, port: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--http" || arg === "--transport=http") args.http = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--port" || arg === "-p") {
      const raw = argv[++i];
      const port = Number(raw);
      if (!raw || !Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(`Invalid --port value: "${raw}"`);
      }
      args.port = port;
    }
  }
  return args;
}

function printHelp(): void {
  console.log(`seo-api-mcp — MCP server exposing Google Search Console + Google Analytics 4 to agents.

Usage:
  seo-api-mcp                    stdio mode (default; wire into any MCP client)
  seo-api-mcp --http [--port N]  streamable HTTP server (default port from PORT env, else 8931)

Environment (see .env.example):
  Auth mode A — service account:
    GOOGLE_SERVICE_ACCOUNT_KEY    path to service account JSON key
    GOOGLE_SERVICE_ACCOUNT_JSON   inline service account JSON (alternative)
  Auth mode B — OAuth2 user consent (e.g. when your org blocks service account keys):
    GSC_AUTH=oauth2
    GOOGLE_CLIENT_ID              OAuth client ID (Desktop app type)
    GOOGLE_CLIENT_SECRET          OAuth client secret
    GOOGLE_REFRESH_TOKEN          optional; skips the first-run browser flow
    GSC_OAUTH_TOKEN_FILE          where the refresh token is saved (default ~/.seo-api-mcp/tokens.json)
    GSC_OAUTH_PORT                loopback port for the browser callback (default 8932)
  Common:
    GSC_DEFAULT_SITE              optional default property, e.g. sc-domain:example.com
    GSC_API_BASE                  API base URL override
    GA4_DEFAULT_PROPERTY          optional default GA4 property, e.g. properties/123456789
    GA4_API_BASE                  GA4 Data API base URL override
    GA4_ADMIN_API_BASE            GA4 Admin API base URL override
    PORT                          port for --http mode`);
}

async function buildAuth(config: AppConfig): Promise<AuthProvider> {
  const mode = effectiveAuthMode(config);
  // One token covers both Search Console and GA4 (space-separated scopes).
  const scope = combinedScope(config);

  if (mode === "service-account") {
    if (config.serviceAccountKeyPath) {
      return GoogleServiceAccountAuth.fromFile(config.serviceAccountKeyPath, scope, config.proxy);
    }
    if (config.serviceAccountJson) {
      return GoogleServiceAccountAuth.fromJson(config.serviceAccountJson, scope, config.proxy);
    }
    throw new Error(
      "GSC_AUTH=service-account but no credential found. Set GOOGLE_SERVICE_ACCOUNT_KEY or GOOGLE_SERVICE_ACCOUNT_JSON.",
    );
  }

  if (mode === "oauth2") {
    if (!config.oauth.clientId || !config.oauth.clientSecret) {
      throw new Error(
        "GSC_AUTH=oauth2 requires GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET " +
          "(create an OAuth client ID of type 'Desktop app' in Google Cloud Console).",
      );
    }
    return new OAuth2UserAuth({
      clientId: config.oauth.clientId,
      clientSecret: config.oauth.clientSecret,
      scope,
      tokenFile: config.oauth.tokenFile,
      port: config.oauth.port,
      tokenEndpoint: config.oauth.tokenEndpoint,
      proxy: config.proxy,
      refreshToken: config.oauth.refreshToken ?? undefined,
    });
  }

  return new MissingCredentialsAuth();
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const config: AppConfig = loadConfig();
  const auth = await buildAuth(config);
  if (!hasCredentials(config)) {
    console.error(
      "[seo-api-mcp] WARNING: no Google credentials configured. Either:\n" +
        "  A) set GOOGLE_SERVICE_ACCOUNT_KEY to a service account JSON, or\n" +
        "  B) set GSC_AUTH=oauth2 with GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (browser authorization on first run).\n" +
        "Tool calls will fail until then.",
    );
  } else {
    console.error(`[seo-api-mcp] auth: ${auth.clientEmail}`);
  }

  const client = new SearchConsoleClient(auth, config.apiBaseUrl, {
    proxy: config.proxy,
    inspectBaseUrl: config.inspectApiBase,
  });
  const analyticsClient = new AnalyticsDataClient(auth, config.ga4.apiBase, {
    proxy: config.proxy,
    adminBaseUrl: config.ga4.adminApiBase,
  });
  const server = createMcpServer(client, config, analyticsClient);

  if (args.http) {
    const port = args.port ?? config.httpPort ?? 8931;
    await startHttp(server, port);
  } else {
    await startStdio(server);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[seo-api-mcp] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
