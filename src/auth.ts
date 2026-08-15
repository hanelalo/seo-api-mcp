/**
 * Google authentication strategies.
 *
 * The Search Console API has no long-lived "API key" you can paste in — it only
 * accepts OAuth2. Two strategies are supported:
 *
 *  A) Service account (GSC_AUTH=service-account, default): sign a JWT (RS256)
 *     with the account's private key and exchange it at the token endpoint for
 *     short-lived access tokens. The key JSON never expires and needs no
 *     browser consent — ideal for headless servers. Blocked by the org policy
 *     `iam.disableServiceAccountKeyCreation` in some organizations.
 *
 *  B) OAuth2 user consent (GSC_AUTH=oauth2): authorize once with your own
 *     Google account in the browser; the refresh token is stored locally and
 *     exchanged for access tokens ever after. Works under any org policy.
 */

import { importPKCS8, SignJWT } from "jose";

export interface ServiceAccountKey {
  type?: string;
  project_id?: string;
  private_key_id?: string;
  private_key: string;
  client_email: string;
  client_id?: string;
  token_uri?: string;
}

/** Anything that can hand out a Google access token. */
export interface AuthProvider {
  readonly clientEmail: string;
  /** Force the cached token to be considered expired (used on 401 retry). */
  invalidate(): void;
  getAccessToken(): Promise<string>;
}

export class GoogleServiceAccountAuth implements AuthProvider {
  private accessToken: string | null = null;
  private expiresAtMs = 0;

  constructor(
    private readonly key: ServiceAccountKey,
    private readonly scope: string,
    private readonly proxy?: string | null,
  ) {}

  static fromJson(json: string, scope: string, proxy?: string | null): GoogleServiceAccountAuth {
    let key: ServiceAccountKey;
    try {
      key = JSON.parse(json) as ServiceAccountKey;
    } catch {
      throw new Error(
        "GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON. It must be the full contents of the service account key file.",
      );
    }
    return new GoogleServiceAccountAuth(key, scope, proxy);
  }

  static async fromFile(path: string, scope: string, proxy?: string | null): Promise<GoogleServiceAccountAuth> {
    const file = Bun.file(path);
    if (!(await file.exists())) {
      throw new Error(`Service account key file not found at "${path}".`);
    }
    let raw: string;
    try {
      raw = await file.text();
    } catch {
      throw new Error(`Cannot read service account key file at "${path}".`);
    }
    return GoogleServiceAccountAuth.fromJson(raw, scope, proxy);
  }

  get clientEmail(): string {
    return this.key.client_email;
  }

  /** Force the cached token to be considered expired (used on 401 retry). */
  invalidate(): void {
    this.accessToken = null;
    this.expiresAtMs = 0;
  }

  /** Returns a valid access token, minting a fresh one when needed. */
  async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.expiresAtMs) {
      return this.accessToken;
    }

    const assertion = await this.buildAssertion();
    const tokenUri = this.key.token_uri || "https://oauth2.googleapis.com/token";

    const response = await fetch(tokenUri, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      ...(this.proxy ? { proxy: this.proxy } : {}),
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Google token exchange failed (HTTP ${response.status}). ` +
          `Check that GOOGLE_SERVICE_ACCOUNT_KEY points to a valid, enabled service account key. ` +
          (detail ? `Response: ${detail.slice(0, 500)}` : ""),
      );
    }

    const data = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new Error("Google token exchange returned no access_token.");
    }

    this.accessToken = data.access_token;
    // Refresh 60s early to avoid racing expiry.
    this.expiresAtMs = Date.now() + ((data.expires_in ?? 3600) - 60) * 1000;
    return this.accessToken;
  }

  /** Builds the RS256-signed JWT assertion. */
  private async buildAssertion(): Promise<string> {
    const tokenUri = this.key.token_uri || "https://oauth2.googleapis.com/token";
    const now = Math.floor(Date.now() / 1000);

    const key = await importPKCS8(this.key.private_key, "RS256");
    return new SignJWT({ scope: this.scope })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setIssuer(this.key.client_email)
      .setAudience(tokenUri)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(key);
  }
}

/**
 * OAuth2 user-consent authentication (Desktop app flow).
 *
 * Used when the organization blocks service account key creation
 * (constraint: iam.disableServiceAccountKeyCreation) — or whenever you prefer
 * authorizing with your own Google account.
 *
 * Flow:
 *  1. First run: a browser opens with the Google consent screen; the server
 *     listens on a loopback port for the redirect. The resulting refresh token
 *     is persisted to a local file (0600 permissions).
 *  2. Every access-token request after that: exchange the refresh token at the
 *     token endpoint (no browser involved), cached until near expiry.
 *
 * The refresh token is effectively long-lived, but note Google's caveats:
 *  - while the OAuth app is in "Testing" publishing status, refresh tokens for
 *    sensitive scopes expire after ~7 days;
 *  - tokens can be revoked by the user or by Google after long inactivity.
 * Move the app to "In production" (consent screen) to avoid the 7-day expiry.
 */

import { mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync } from "node:fs";
import path from "node:path";

const DEFAULT_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const AUTH_TIMEOUT_MS = 5 * 60 * 1000;

export interface OAuth2Options {
  clientId: string;
  clientSecret: string;
  scope: string;
  /** Where the refresh token is persisted after the first authorization. */
  tokenFile: string;
  /** Loopback port used for the one-time browser callback. */
  port: number;
  /** Token endpoint (overridable for testing/proxy). */
  tokenEndpoint?: string;
  /** Optional HTTP(S) proxy for the token endpoint calls. */
  proxy?: string | null;
  /** Optional pre-seeded refresh token (skips the browser flow entirely). */
  refreshToken?: string;
}

interface StoredToken {
  refreshToken?: string;
}

export class OAuth2UserAuth implements AuthProvider {
  private accessToken: string | null = null;
  private expiresAtMs = 0;
  private refreshToken: string | null;

  constructor(private readonly opts: OAuth2Options) {
    this.refreshToken = opts.refreshToken ?? null;
    if (!this.refreshToken) {
      this.refreshToken = loadStoredToken(opts.tokenFile)?.refreshToken ?? null;
    }
  }

  get clientEmail(): string {
    return "(Google account, authorized via OAuth2)";
  }

  invalidate(): void {
    this.accessToken = null;
    this.expiresAtMs = 0;
  }

  async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.expiresAtMs) {
      return this.accessToken;
    }
    if (!this.refreshToken) {
      await this.runAuthorizationFlow();
    }
    return this.refreshAccessToken();
  }

  /** Exchange the refresh token for a fresh access token. */
  private async refreshAccessToken(): Promise<string> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: this.opts.clientId,
      client_secret: this.opts.clientSecret,
      refresh_token: this.refreshToken!,
    });

    const response = await fetch(this.opts.tokenEndpoint ?? DEFAULT_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      ...(this.opts.proxy ? { proxy: this.opts.proxy } : {}),
      body,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      if (response.status === 400 && detail.includes("invalid_grant")) {
        this.clearStoredToken();
        throw new Error(
          "Google refresh token is invalid or revoked (authorization revoked, or it expired while the OAuth app " +
            "was in Testing status — move the app to In production to avoid the 7-day expiry). " +
            "Restart the server and complete the browser authorization again to get a fresh token.",
        );
      }
      throw new Error(
        `Google token refresh failed (HTTP ${response.status}): ${detail.slice(0, 500)}`,
      );
    }

    const data = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
      refresh_token?: string;
    };
    if (!data.access_token) {
      throw new Error("Google token refresh returned no access_token.");
    }

    if (data.refresh_token && data.refresh_token !== this.refreshToken) {
      this.refreshToken = data.refresh_token;
      this.persistToken();
    }
    this.accessToken = data.access_token;
    this.expiresAtMs = Date.now() + ((data.expires_in ?? 3600) - 60) * 1000;
    return data.access_token;
  }

  /**
   * One-time interactive flow: open the consent screen in a browser, catch the
   * loopback redirect, exchange the code, persist the refresh token.
   */
  private async runAuthorizationFlow(): Promise<void> {
    const redirectUri = `http://127.0.0.1:${this.opts.port}`;
    const params = new URLSearchParams({
      client_id: this.opts.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: this.opts.scope,
      access_type: "offline",
      prompt: "consent",
    });
    const authUrl = `${AUTH_ENDPOINT}?${params.toString()}`;

    console.error(
      `[seo-api-mcp] No refresh token found. Opening browser for Google authorization...\n` +
        `If the browser does not open automatically, visit:\n  ${authUrl}\n` +
        `(Waiting for the callback on http://127.0.0.1:${this.opts.port} — timeout: 5 minutes)`,
    );

    const code = await this.waitForCallback(authUrl, redirectUri);
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: this.opts.clientId,
      client_secret: this.opts.clientSecret,
      code,
      redirect_uri: redirectUri,
    });

    const response = await fetch(this.opts.tokenEndpoint ?? DEFAULT_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      ...(this.opts.proxy ? { proxy: this.opts.proxy } : {}),
      body,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Google authorization code exchange failed (HTTP ${response.status}): ${detail.slice(0, 500)}. ` +
          "Make sure the OAuth consent screen is configured (External, with your email added as a test user).",
      );
    }

    const data = (await response.json()) as { refresh_token?: string };
    if (!data.refresh_token) {
      throw new Error(
        "Google did not return a refresh_token. This usually means the OAuth app is missing the " +
          "'offline' access type or the consent screen is not configured. Check your OAuth client setup and retry.",
      );
    }

    this.refreshToken = data.refresh_token;
    this.persistToken();
    console.error(`[seo-api-mcp] Authorization complete — refresh token saved to ${this.opts.tokenFile}`);
  }

  /** Starts the loopback HTTP server, opens the browser, resolves with the auth code. */
  private waitForCallback(authUrl: string, redirectUri: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let server: ReturnType<typeof Bun.serve> | null = null;
      const timeout = setTimeout(() => {
        server?.stop();
        reject(
          new Error(
            `Authorization timed out after 5 minutes. Restart the server and try again (make sure port ${this.opts.port} is reachable).`,
          ),
        );
      }, AUTH_TIMEOUT_MS);

      try {
        server = Bun.serve({
          port: this.opts.port,
          async fetch(req) {
            const url = new URL(req.url);
            if (url.pathname !== "/") {
              return new Response("Not Found", { status: 404 });
            }
            clearTimeout(timeout);
            const error = url.searchParams.get("error");
            if (error || !url.searchParams.get("code")) {
              server?.stop();
              reject(
                new Error(
                  `Google authorization failed: ${error ?? "no authorization code returned"}.`,
                ),
              );
              return new Response(`Authorization failed: ${error ?? "missing code"}`, { status: 400 });
            }
            server?.stop();
            resolve(url.searchParams.get("code")!);
            return new Response("Google 授权完成 ✅ 可以关闭此窗口。", {
              status: 200,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            });
          },
        });
      } catch (err) {
        clearTimeout(timeout);
        reject(
          new Error(
            `Cannot listen on 127.0.0.1:${this.opts.port} for the OAuth callback (${err instanceof Error ? err.message : String(err)}). ` +
              `Set GSC_OAUTH_PORT to a free port and retry.`,
          ),
        );
        return;
      }

      // Open the browser only after the loopback server is up.
      openBrowser(authUrl);
    });
  }

  private persistToken(): void {
    const file = this.opts.tokenFile;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ refreshToken: this.refreshToken }, null, 2));
    try {
      chmodSync(file, 0o600);
    } catch {
      // chmod may fail on some filesystems — the write itself already succeeded.
    }
  }

  private clearStoredToken(): void {
    try {
      rmSync(this.opts.tokenFile, { force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

function loadStoredToken(file: string): StoredToken | null {
  try {
    const raw = readFileSync(file, "utf8");
    return JSON.parse(raw) as StoredToken;
  } catch {
    return null;
  }
}

function openBrowser(url: string): void {
  try {
    const platform = process.platform;
    if (platform === "darwin") Bun.spawn(["open", url]);
    else if (platform === "linux") Bun.spawn(["xdg-open", url]);
    else if (platform === "win32") Bun.spawn(["cmd", "/c", "start", "", url]);
    else Bun.spawn(["open", url]);
  } catch {
    // URL was already printed to stderr; nothing more to do.
  }
}

/**
 * Stand-in used when no credential is configured: tools fail with an
 * actionable message instead of crashing the server at startup.
 */
export class MissingCredentialsAuth implements AuthProvider {
  readonly clientEmail = "(none)";

  invalidate(): void {
    // Nothing to invalidate.
  }

  getAccessToken(): Promise<string> {
    return Promise.reject(
      new Error(
        "No Google credentials configured. Either:\n" +
          "  A) set GOOGLE_SERVICE_ACCOUNT_KEY to the path of a service account JSON, or\n" +
          "  B) set GSC_AUTH=oauth2 with GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (browser authorization on first run).\n" +
          "Then restart the server.",
      ),
    );
  }
}
