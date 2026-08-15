/**
 * Unit tests for SearchConsoleClient: request building, site-URL encoding,
 * 401 retry, and error mapping. Network is mocked via globalThis.fetch.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { SearchConsoleClient, GscApiError, encodeSiteUrl } from "../src/searchconsole";
import type { AuthProvider } from "../src/auth";

const BASE = "https://www.googleapis.com/webmasters/v3";

class FakeAuth implements AuthProvider {
  clientEmail = "fake@example.com";
  tokens: string[];
  calls = 0;
  constructor(tokens: string[]) {
    this.tokens = tokens;
  }
  invalidate(): void {}
  async getAccessToken(): Promise<string> {
    return this.tokens[Math.min(this.calls++, this.tokens.length - 1)]!;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  // @ts-expect-error restore
  globalThis.fetch = undefined;
});

describe("encodeSiteUrl", () => {
  test("percent-encodes path segments", () => {
    expect(encodeSiteUrl("sc-domain:example.com")).toBe("sc-domain%3Aexample.com");
    expect(encodeSiteUrl("https://www.example.com/")).toBe("https%3A%2F%2Fwww.example.com%2F");
  });
});

describe("SearchConsoleClient", () => {
  test("searchAnalytics posts the correct URL, headers, and body", async () => {
    let captured: { url: string; init: RequestInit } | null = null;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      captured = { url: String(url), init: init ?? {} };
      return jsonResponse({ rows: [], responseAggregationType: "AUTO" });
    }) as unknown as typeof fetch;

    const client = new SearchConsoleClient(new FakeAuth(["tok-1"]), BASE);
    await client.searchAnalytics("sc-domain:example.com", {
      startDate: "2025-01-01",
      endDate: "2025-01-31",
      dimensions: ["query", "device"],
      type: "web",
      rowLimit: 5,
      dataState: "FINAL",
    });

    expect(captured!.url).toBe(
      "https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com/searchAnalytics/query",
    );
    expect(captured!.init.method).toBe("POST");
    const headers = captured!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok-1");
    expect(headers["Content-Type"]).toBe("application/json");

    const body = JSON.parse(String(captured!.init.body)) as Record<string, unknown>;
    expect(body.startDate).toBe("2025-01-01");
    expect(body.endDate).toBe("2025-01-31");
    expect(body.dimensions).toEqual(["query", "device"]);
    expect(body.type).toBe("web");
    expect(body.rowLimit).toBe(5);
  });

  test("retries once with a fresh token after a 401", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls === 1
        ? jsonResponse({ error: { message: "Invalid Credentials" } }, 401)
        : jsonResponse({ rows: [{ keys: ["a"], clicks: 1, impressions: 2, ctr: 0.5, position: 1 }] });
    }) as unknown as typeof fetch;

    const auth = new FakeAuth(["expired-token", "fresh-token"]);
    const client = new SearchConsoleClient(auth, BASE);

    const result = await client.searchAnalytics("https://x.com/", {
      startDate: "2025-01-01",
      endDate: "2025-01-02",
    });

    expect(calls).toBe(2);
    expect(auth.calls).toBe(2); // second getAccessToken after invalidate
    expect(result.rows[0]?.keys).toEqual(["a"]);
  });

  test("maps 403 to an actionable permission error", async () => {
    globalThis.fetch = (async () =>
      jsonResponse(
        { error: { code: 403, message: "User does not have permission to this site.", status: "PERMISSION_DENIED" } },
        403,
      )) as unknown as typeof fetch;

    const client = new SearchConsoleClient(new FakeAuth(["tok"]), BASE);
    const err = await client
      .searchAnalytics("sc-domain:example.com", { startDate: "2025-01-01", endDate: "2025-01-02" })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GscApiError);
    const gscErr = err as GscApiError;
    expect(gscErr.status).toBe(403);
    expect(gscErr.apiStatus).toBe("PERMISSION_DENIED");
    expect(gscErr.message).toContain("added as a user");
    expect(gscErr.message).toContain("User does not have permission");
  });

  test("inspectUrl posts to the searchconsole v1 endpoint with the right body", async () => {
    let captured: { url: string; init: RequestInit } | null = null;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      captured = { url: String(url), init: init ?? {} };
      return jsonResponse({
        inspectionResult: {
          verdict: "PASS",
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
      });
    }) as unknown as typeof fetch;

    const client = new SearchConsoleClient(new FakeAuth(["tok"]), BASE);
    const result = await client.inspectUrl("sc-domain:example.com", "https://example.com/items/gum/");

    expect(captured!.url).toBe("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect");
    expect(captured!.init.method).toBe("POST");
    const body = JSON.parse(String(captured!.init.body)) as Record<string, unknown>;
    expect(body.siteUrl).toBe("sc-domain:example.com");
    expect(body.inspectionUrl).toBe("https://example.com/items/gum/");

    const idx = (result as { inspectionResult: { indexStatusResult: { coverageState: string } } })
      .inspectionResult.indexStatusResult;
    expect(idx.coverageState).toBe("Submitted and indexed");
  });

  test("listSites and listSitemaps parse their responses", async () => {
    const responses: Response[] = [
      jsonResponse({
        siteEntry: [
          { siteUrl: "sc-domain:example.com", permissionLevel: "siteFullUser" },
          { siteUrl: "https://www.example.com/", permissionLevel: "siteOwner" },
        ],
      }),
      jsonResponse({
        sitemap: [
          {
            path: "https://example.com/sitemap.xml",
            lastSubmitted: "2025-01-10T00:00:00.000Z",
            isPending: false,
            contents: [{ type: "web", submitted: "100", indexed: "99" }],
          },
        ],
      }),
    ];
    const urls: string[] = [];
    globalThis.fetch = (async (url: unknown) => {
      urls.push(String(url));
      return responses.shift()!;
    }) as unknown as typeof fetch;

    const client = new SearchConsoleClient(new FakeAuth(["tok"]), BASE);

    const sites = await client.listSites();
    expect(sites).toHaveLength(2);
    expect(sites[0]?.siteUrl).toBe("sc-domain:example.com");
    expect(sites[1]?.permissionLevel).toBe("siteOwner");

    const sitemaps = await client.listSitemaps("https://www.example.com/", "sitemap.xml");
    expect(sitemaps[0]?.path).toBe("https://example.com/sitemap.xml");
    expect(sitemaps[0]?.contents?.[0]?.indexed).toBe("99");

    expect(urls[0]).toBe("https://www.googleapis.com/webmasters/v3/sites");
    expect(urls[1]).toBe(
      "https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fwww.example.com%2F/sitemaps/sitemap.xml",
    );
  });
});
