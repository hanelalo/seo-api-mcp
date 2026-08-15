/**
 * Runtime configuration, read from environment variables (.env is auto-loaded by Bun).
 */

import { homedir } from "node:os";
import path from "node:path";

export type AuthMode = "service-account" | "oauth2";

export interface AppConfig {
  /**
   * Which auth strategy to use. `null` = auto-detect:
   * service account if a key is configured, else OAuth2 if a client ID is set.
   */
  authMode: AuthMode | null;
  /** Absolute path to the Google service account JSON key file. */
  serviceAccountKeyPath: string | null;
  /** Inline JSON content of the service account key (alternative to the path). */
  serviceAccountJson: string | null;
  /** Optional default site property used when tools are called without siteUrl. */
  defaultSiteUrl: string | null;
  /** Search Console API base URL (overridable for testing/proxy). */
  apiBaseUrl: string;
  /** URL Inspection API base (searchconsole v1; overridable for testing/proxy). */
  inspectApiBase: string;
  /** OAuth scope for Search Console access. Read-only is enough for querying. */
  scope: string;
  /** Google Analytics 4 (GA4) settings. */
  ga4: {
    /** GA4 Data API base URL (overridable for testing/proxy). */
    apiBase: string;
    /** GA4 Admin API base URL (overridable for testing/proxy). */
    adminApiBase: string;
    /** Optional default property resource, e.g. "properties/123456789". */
    defaultProperty: string | null;
    /** OAuth scope for Google Analytics read access. */
    scope: string;
  };
  /** Port to listen on when running in HTTP mode (null = stdio mode). */
  httpPort: number | null;
  /**
   * HTTP(S) proxy for outbound Google API calls. Falls back to the standard
   * HTTPS_PROXY / ALL_PROXY env vars. Needed on networks where Google is
   * unreachable directly (e.g. mainland China — use your local Clash/等 proxy).
   */
  proxy: string | null;
  /** OAuth2 (user consent) settings — used when GSC_AUTH=oauth2. */
  oauth: {
    clientId: string | null;
    clientSecret: string | null;
    /** Optional pre-seeded refresh token (skips the first-run browser flow). */
    refreshToken: string | null;
    /** Where the refresh token is persisted after authorization. */
    tokenFile: string;
    /** Loopback port for the one-time browser authorization callback. */
    port: number;
    /** OAuth token endpoint (overridable for testing/proxy). */
    tokenEndpoint: string;
  };
}

const DEFAULT_API_BASE = "https://www.googleapis.com/webmasters/v3";
const DEFAULT_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const DEFAULT_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const DEFAULT_TOKEN_FILE = path.join(homedir(), ".seo-api-mcp", "tokens.json");

function parseAuthMode(raw: string | undefined): AuthMode | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (value === "auto" || value === "") return null;
  if (value === "service-account" || value === "service_account" || value === "sa") return "service-account";
  if (value === "oauth2" || value === "oauth") return "oauth2";
  throw new Error(
    `Invalid GSC_AUTH value: "${raw}". Expected one of: service-account, oauth2, auto (default).`,
  );
}

function parsePort(envName: string, raw: string | undefined): number | null {
  if (!raw) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid ${envName} value: "${raw}"`);
  }
  return port;
}

export function loadConfig(env: Record<string, string | undefined> = Bun.env): AppConfig {
  return {
    authMode: parseAuthMode(env.GSC_AUTH),
    serviceAccountKeyPath: env.GOOGLE_SERVICE_ACCOUNT_KEY?.trim() || null,
    serviceAccountJson: env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim() || null,
    defaultSiteUrl: env.GSC_DEFAULT_SITE?.trim() || null,
    apiBaseUrl: env.GSC_API_BASE?.trim() || DEFAULT_API_BASE,
    inspectApiBase: env.GSC_INSPECT_API_BASE?.trim() || "https://searchconsole.googleapis.com/v1",
    scope: env.GSC_SCOPE?.trim() || DEFAULT_SCOPE,
    ga4: {
      apiBase: env.GA4_API_BASE?.trim() || "https://analyticsdata.googleapis.com/v1beta",
      adminApiBase: env.GA4_ADMIN_API_BASE?.trim() || "https://analyticsadmin.googleapis.com/v1beta",
      defaultProperty: env.GA4_DEFAULT_PROPERTY?.trim() || null,
      scope: env.GA_SCOPE?.trim() || "https://www.googleapis.com/auth/analytics.readonly",
    },
    httpPort: parsePort("PORT", env.PORT),
    proxy: env.GSC_PROXY?.trim() || env.HTTPS_PROXY?.trim() || env.ALL_PROXY?.trim() || null,
    oauth: {
      clientId: env.GOOGLE_CLIENT_ID?.trim() || null,
      clientSecret: env.GOOGLE_CLIENT_SECRET?.trim() || null,
      refreshToken: env.GOOGLE_REFRESH_TOKEN?.trim() || null,
      tokenFile: env.GSC_OAUTH_TOKEN_FILE?.trim() || DEFAULT_TOKEN_FILE,
      port: parsePort("GSC_OAUTH_PORT", env.GSC_OAUTH_PORT) ?? 8932,
      tokenEndpoint: env.GSC_OAUTH_TOKEN_ENDPOINT?.trim() || DEFAULT_TOKEN_ENDPOINT,
    },
  };
}

/** Resolves the effective auth mode, or null when nothing is configured. */
export function effectiveAuthMode(config: AppConfig): AuthMode | null {
  if (config.authMode) return config.authMode;
  if (config.serviceAccountKeyPath || config.serviceAccountJson) return "service-account";
  if (config.oauth.clientId) return "oauth2";
  return null;
}

/** True when the config carries a usable credential for the effective mode. */
export function hasCredentials(config: AppConfig): boolean {
  const mode = effectiveAuthMode(config);
  if (!mode) return false;
  if (mode === "service-account") {
    return Boolean(config.serviceAccountKeyPath || config.serviceAccountJson);
  }
  return Boolean(config.oauth.clientId && config.oauth.clientSecret);
}

/**
 * The single OAuth scope string handed to the auth provider. Covers both
 * Search Console and Google Analytics read access so one token serves every
 * tool. Google accepts space-separated scopes in both the service-account JWT
 * and the OAuth2 refresh flow.
 */
export function combinedScope(config: AppConfig): string {
  return [config.scope, config.ga4.scope].filter(Boolean).join(" ");
}
