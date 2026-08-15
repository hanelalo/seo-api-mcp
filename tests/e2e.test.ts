/**
 * End-to-end smoke test: spawns the real server (src/index.ts) in stdio mode
 * pointed at a local mock Google API, drives a full MCP handshake
 * (initialize → tools/list → tools/call), and asserts the protocol output.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import path from "node:path";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");

let mockGoogle: ReturnType<typeof Bun.serve> | null = null;
let receivedBodies: unknown[] = [];
let receivedUrls: string[] = [];
let tokenGrantTypes: string[] = [];
let serverProcess: ReturnType<typeof Bun.spawn> | null = null;

const FAKE_KEY_JSON = (tokenUri: string): string => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return JSON.stringify({
    type: "service_account",
    project_id: "e2e-project",
    private_key: privateKey,
    client_email: "e2e-bot@e2e-project.iam.gserviceaccount.com",
    token_uri: tokenUri,
  });
};

beforeAll(async () => {
  mockGoogle = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      receivedUrls.push(url.pathname);

      if (url.pathname === "/token") {
        const body = new URLSearchParams(await req.text());
        tokenGrantTypes.push(body.get("grant_type") ?? "");
        return new Response(JSON.stringify({ access_token: "e2e-token", expires_in: 3600 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === "/webmasters/v3/sites" && req.method === "GET") {
        return new Response(
          JSON.stringify({
            siteEntry: [{ siteUrl: "sc-domain:example.com", permissionLevel: "siteFullUser" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname.endsWith("/searchAnalytics/query")) {
        const body = await req.json();
        receivedBodies.push(body);
        return new Response(
          JSON.stringify({
            rows: [
              { keys: ["seo tips"], clicks: 42, impressions: 1000, ctr: 0.042, position: 3.7 },
              { keys: ["seo audit"], clicks: 10, impressions: 200, ctr: 0.05, position: 12.1 },
            ],
            responseAggregationType: "BY_QUERY",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname.includes("/sitemaps") && req.method === "GET") {
        return new Response(
          JSON.stringify({ sitemap: [{ path: "https://example.com/sitemap.xml", isPending: false }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname === "/inspect-v1/urlInspection/index:inspect" && req.method === "POST") {
        const body = (await req.json()) as { inspectionUrl?: string; siteUrl?: string };
        receivedBodies.push(body);
        return new Response(
          JSON.stringify({
            inspectionResult: {
              verdict: "PASS",
              inspectionUrl: body.inspectionUrl,
              siteUrl: body.siteUrl,
              indexStatusResult: {
                verdict: "PASS",
                coverageState: "Submitted and indexed",
                robotsTxtState: "ALLOWED",
                indexingState: "INDEXING_ALLOWED",
                pageFetchState: "SUCCESSFUL",
                lastCrawlTime: "2026-08-10T00:00:00Z",
                googleCanonical: "https://example.com/items/gum/",
                userCanonical: "https://example.com/items/gum/",
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname === "/ga-admin/accountSummaries" && req.method === "GET") {
        return new Response(
          JSON.stringify({
            accountSummaries: [
              {
                account: "accounts/111",
                displayName: "E2E Org",
                propertySummaries: [
                  { property: "properties/123456789", displayName: "example.com", propertyType: "PROPERTY_TYPE_ORDINARY" },
                ],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname.endsWith(":runReport") && req.method === "POST") {
        const body = await req.json();
        receivedBodies.push(body);
        return new Response(
          JSON.stringify({
            dimensionHeaders: [{ name: "sessionDefaultChannelGroup" }],
            metricHeaders: [
              { name: "sessions", type: "TYPE_INTEGER" },
              { name: "totalUsers", type: "TYPE_INTEGER" },
            ],
            rows: [
              { dimensionValues: [{ value: "Organic Search" }], metricValues: [{ value: "120" }, { value: "90" }] },
              { dimensionValues: [{ value: "Direct" }], metricValues: [{ value: "30" }, { value: "25" }] },
            ],
            rowCount: 2,
            metadata: { currencyCode: "USD", timeZone: "America/Los_Angeles" },
            totals: [{ dimensionValues: [{}], metricValues: [{ value: "150" }, { value: "115" }] }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname.endsWith("/metadata") && req.method === "GET") {
        return new Response(
          JSON.stringify({
            dimensions: [{ apiName: "country", uiName: "Country", description: "The country.", category: "General" }],
            metrics: [{ apiName: "sessions", uiName: "Sessions", description: "The number of sessions.", category: "Session" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: { message: `unexpected: ${url.pathname}` } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
});

afterAll(async () => {
  if (serverProcess) serverProcess.kill();
  if (mockGoogle) mockGoogle.stop(true);
});

function spawnServer(extraEnv: Record<string, string> = {}): void {
  const baseUrl = `http://127.0.0.1:${mockGoogle!.port}/webmasters/v3`;
  const tokenUri = `http://127.0.0.1:${mockGoogle!.port}/token`;

  if (serverProcess) serverProcess.kill(); // don't leak previous instances

  serverProcess = Bun.spawn(["bun", "run", "src/index.ts"], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      // Bun auto-loads the project .env — blank out any real credentials so
      // the spawned server only uses the mocked ones below.
      GOOGLE_SERVICE_ACCOUNT_KEY: "",
      GOOGLE_CLIENT_ID: "",
      GOOGLE_CLIENT_SECRET: "",
      GOOGLE_REFRESH_TOKEN: "",
      GOOGLE_SERVICE_ACCOUNT_JSON: FAKE_KEY_JSON(tokenUri),
      GSC_API_BASE: baseUrl,
      GSC_INSPECT_API_BASE: `http://127.0.0.1:${mockGoogle!.port}/inspect-v1`,
      GA4_API_BASE: `http://127.0.0.1:${mockGoogle!.port}/ga-data`,
      GA4_ADMIN_API_BASE: `http://127.0.0.1:${mockGoogle!.port}/ga-admin`,
      ...extraEnv,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Writes JSON-RPC lines, then collects responses for the given ids. */
async function handshake(messages: Record<string, unknown>[]): Promise<Record<number, Record<string, unknown>>> {
  const stdin = serverProcess!.stdin as unknown as { write(s: string): void; end(): void };
  for (const msg of messages) {
    stdin.write(`${JSON.stringify(msg)}\n`);
  }
  stdin.end();

  const reader = (
    serverProcess!.stdout as unknown as ReadableStream<Uint8Array>
  ).getReader();
  const decoder = new TextDecoder();
  const responses: Record<number, Record<string, unknown>> = {};
  const deadline = Date.now() + 15000;
  let buf = "";

  while (Object.keys(responses).length < messages.filter((m) => m.id !== undefined).length && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value ?? new Uint8Array(), { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (typeof parsed.id === "number") responses[parsed.id] = parsed;
      } catch {
        // Not JSON (shouldn't happen on stdout) — ignore.
      }
    }
  }
  return responses;
}

describe("seo-api-mcp end-to-end (stdio)", () => {
  test("initialize → tools/list → tools/call works over stdio", async () => {
    spawnServer();
    // Give the process a moment to boot.
    await Bun.sleep(300);

    const responses = await handshake([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "e2e", version: "0.0.1" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "gsc_search_analytics",
          arguments: {
            siteUrl: "sc-domain:example.com",
            startDate: "2025-01-01",
            endDate: "2025-01-31",
            dimensions: ["query"],
            rowLimit: 5,
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "gsc_url_inspect",
          arguments: {
            siteUrl: "sc-domain:example.com",
            inspectionUrl: "https://example.com/items/gum/",
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "ga4_run_report",
          arguments: {
            property: "123456789",
            startDate: "30daysAgo",
            endDate: "yesterday",
            dimensions: ["sessionDefaultChannelGroup"],
            metrics: ["sessions", "totalUsers"],
            dimensionFilter: [{ fieldName: "sessionDefaultChannelGroup", operator: "equals", value: "Organic Search" }],
            orderBys: [{ fieldName: "sessions", desc: true }],
            limit: 5,
          },
        },
      },
    ]);

    // initialize
    expect(responses[1]?.result).toBeDefined();
    expect((responses[1]?.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe("seo-api-mcp");

    // tools/list: all seven tools exposed
    const tools = (responses[2]?.result as { tools?: { name: string }[] })?.tools ?? [];
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "ga4_get_metadata",
      "ga4_list_properties",
      "ga4_run_report",
      "gsc_list_sites",
      "gsc_search_analytics",
      "gsc_sitemaps_list",
      "gsc_url_inspect",
    ]);

    // tools/call: formatted output includes summary + JSON rows
    const callResult = responses[3]?.result as { content?: { type: string; text: string }[]; isError?: boolean };
    expect(callResult.isError).toBeUndefined();
    const text = callResult.content?.[0]?.text ?? "";
    expect(text).toContain("sc-domain:example.com");
    expect(text).toContain("52 clicks"); // totals across the two mocked rows
    expect(text).toContain('"seo tips"');

    // the mock received the expected query body (defaults applied by the tool)
    const sent = receivedBodies.find(
      (b) => typeof (b as Record<string, unknown>).startDate === "string",
    ) as Record<string, unknown>;
    expect(sent.startDate).toBe("2025-01-01");
    expect(sent.endDate).toBe("2025-01-31");
    expect(sent.dimensions).toEqual(["query"]);
    expect(sent.rowLimit).toBe(5);
    expect(sent.type).toBe("web");

    // gsc_url_inspect: formatted output includes the coverage state
    const inspectResult = responses[4]?.result as { content?: { type: string; text: string }[]; isError?: boolean };
    expect(inspectResult.isError).toBeUndefined();
    expect(inspectResult.content?.[0]?.text).toContain("Submitted and indexed");
    expect(inspectResult.content?.[0]?.text).toContain("https://example.com/items/gum/");

    // ga4_run_report: formatted output includes totals + friendly rows
    const gaResult = responses[5]?.result as { content?: { type: string; text: string }[]; isError?: boolean };
    expect(gaResult.isError).toBeUndefined();
    const gaText = gaResult.content?.[0]?.text ?? "";
    expect(gaText).toContain("properties/123456789");
    expect(gaText).toContain("Organic Search");
    expect(gaText).toContain('"sessions": "120"');

    // the mock received the GA4 report body (filter + order converted to FilterExpression)
    const gaSent = receivedBodies.find(
      (b) => typeof (b as Record<string, unknown>).dateRanges === "object",
    ) as Record<string, any>;
    expect(gaSent.dateRanges).toEqual([{ startDate: "30daysAgo", endDate: "yesterday" }]);
    expect(gaSent.dimensionFilter).toEqual({
      filter: {
        fieldName: "sessionDefaultChannelGroup",
        stringFilter: { matchType: "EXACT", value: "Organic Search" },
      },
    });
    expect(gaSent.orderBys).toEqual([{ metric: { metricName: "sessions" }, desc: true }]);
    expect(gaSent.limit).toBe(5);
  });

  test("works in OAuth2 mode with a pre-seeded refresh token (no browser)", async () => {
    const oauthTokenFile = path.join(PROJECT_ROOT, ".bun-tmp", "e2e-oauth-tokens.json");
    spawnServer({
      GSC_AUTH: "oauth2",
      GOOGLE_CLIENT_ID: "e2e-client.apps.googleusercontent.com",
      GOOGLE_CLIENT_SECRET: "GOCSPX-e2e-secret",
      GOOGLE_REFRESH_TOKEN: "rt-e2e",
      GSC_OAUTH_TOKEN_FILE: oauthTokenFile,
      GSC_OAUTH_TOKEN_ENDPOINT: `http://127.0.0.1:${mockGoogle!.port}/token`,
      // Unset the service account JSON so auth mode detection picks OAuth2.
      GOOGLE_SERVICE_ACCOUNT_JSON: "",
    });
    await Bun.sleep(300);

    const responses = await handshake([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "e2e", version: "0.0.1" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "gsc_list_sites",
          arguments: {},
        },
      },
    ]);

    expect((responses[2]?.result as { tools?: unknown[] })?.tools?.length).toBe(7);
    const callResult = responses[3]?.result as { content?: { type: string; text: string }[]; isError?: boolean };
    expect(callResult.isError).toBeUndefined();
    expect(callResult.content?.[0]?.text).toContain("sc-domain:example.com");

    // The mock token endpoint was hit with the refresh_token grant.
    expect(tokenGrantTypes).toContain("refresh_token");
  });
});
