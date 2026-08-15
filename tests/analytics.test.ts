/**
 * Unit tests for AnalyticsDataClient: request building, property normalization,
 * 401 retry, and error mapping. Network is mocked via globalThis.fetch.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { AnalyticsDataClient, AnalyticsApiError, normalizeProperty } from "../src/analytics";
import type { AuthProvider } from "../src/auth";

const BASE = "https://analyticsdata.googleapis.com/v1beta";
const ADMIN_BASE = "https://analyticsadmin.googleapis.com/v1beta";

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

describe("normalizeProperty", () => {
  test("accepts bare ids and full resource names", () => {
    expect(normalizeProperty("123456789")).toBe("properties/123456789");
    expect(normalizeProperty("properties/123456789")).toBe("properties/123456789");
    expect(normalizeProperty(" 987654321 ")).toBe("properties/987654321");
  });
});

describe("AnalyticsDataClient", () => {
  test("runReport posts the correct URL, headers, and body", async () => {
    let captured: { url: string; init: RequestInit } | null = null;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      captured = { url: String(url), init: init ?? {} };
      return jsonResponse({
        dimensionHeaders: [{ name: "sessionDefaultChannelGroup" }],
        metricHeaders: [{ name: "sessions", type: "TYPE_INTEGER" }],
        rows: [{ dimensionValues: [{ value: "Organic Search" }], metricValues: [{ value: "42" }] }],
        rowCount: 1,
        metadata: { currencyCode: "USD", timeZone: "America/Los_Angeles" },
      });
    }) as unknown as typeof fetch;

    const client = new AnalyticsDataClient(new FakeAuth(["tok-1"]), BASE);
    const result = await client.runReport("123456789", {
      dateRanges: [{ startDate: "30daysAgo", endDate: "yesterday" }],
      dimensions: [{ name: "sessionDefaultChannelGroup" }],
      metrics: [{ name: "sessions" }],
      limit: 10,
    });

    expect(captured!.url).toBe(
      "https://analyticsdata.googleapis.com/v1beta/properties/123456789:runReport",
    );
    expect(captured!.init.method).toBe("POST");
    const headers = captured!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok-1");
    expect(headers["Content-Type"]).toBe("application/json");

    const body = JSON.parse(String(captured!.init.body)) as Record<string, unknown>;
    expect(body.dateRanges).toEqual([{ startDate: "30daysAgo", endDate: "yesterday" }]);
    expect(body.dimensions).toEqual([{ name: "sessionDefaultChannelGroup" }]);
    expect(body.metrics).toEqual([{ name: "sessions" }]);
    expect(body.limit).toBe(10);

    expect(result.rows[0]?.dimensionValues[0]?.value).toBe("Organic Search");
    expect(result.metadata?.currencyCode).toBe("USD");
  });

  test("normalizes the property resource name in the path", async () => {
    let url = "";
    globalThis.fetch = (async (u: unknown) => {
      url = String(u);
      return jsonResponse({ dimensionHeaders: [], metricHeaders: [], rows: [], rowCount: 0 });
    }) as unknown as typeof fetch;

    const client = new AnalyticsDataClient(new FakeAuth(["tok"]), BASE);
    await client.runReport("properties/123456789", {
      dateRanges: [{ startDate: "2025-01-01", endDate: "2025-01-31" }],
      metrics: [{ name: "sessions" }],
    });
    expect(url).toContain("/properties/123456789:runReport");
  });

  test("listAccountSummaries hits the Admin API and parses properties", async () => {
    let url = "";
    globalThis.fetch = (async (u: unknown) => {
      url = String(u);
      return jsonResponse({
        accountSummaries: [
          {
            account: "accounts/111",
            displayName: "My Org",
            propertySummaries: [
              { property: "properties/222", displayName: "example.com", propertyType: "PROPERTY_TYPE_ORDINARY" },
            ],
          },
        ],
      });
    }) as unknown as typeof fetch;

    const client = new AnalyticsDataClient(new FakeAuth(["tok"]), BASE, {
      adminBaseUrl: ADMIN_BASE,
    });
    const summaries = await client.listAccountSummaries();

    expect(url).toBe("https://analyticsadmin.googleapis.com/v1beta/accountSummaries");
    expect(summaries[0]?.displayName).toBe("My Org");
    expect(summaries[0]?.propertySummaries?.[0]?.property).toBe("properties/222");
  });

  test("getMetadata parses dimensions and metrics", async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        dimensions: [{ apiName: "country", uiName: "Country", description: "The country.", category: "General" }],
        metrics: [{ apiName: "sessions", uiName: "Sessions", description: "The number of sessions.", category: "Session" }],
      })) as unknown as typeof fetch;

    const client = new AnalyticsDataClient(new FakeAuth(["tok"]), BASE);
    const metadata = await client.getMetadata("123456789");
    expect(metadata.dimensions[0]?.apiName).toBe("country");
    expect(metadata.metrics[0]?.category).toBe("Session");
  });

  test("retries once with a fresh token after a 401", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls === 1
        ? jsonResponse({ error: { message: "Invalid Credentials" } }, 401)
        : jsonResponse({ dimensionHeaders: [], metricHeaders: [], rows: [], rowCount: 0 });
    }) as unknown as typeof fetch;

    const auth = new FakeAuth(["expired-token", "fresh-token"]);
    const client = new AnalyticsDataClient(auth, BASE);

    await client.runReport("123", {
      dateRanges: [{ startDate: "2025-01-01", endDate: "2025-01-02" }],
      metrics: [{ name: "sessions" }],
    });

    expect(calls).toBe(2);
    expect(auth.calls).toBe(2); // second getAccessToken after invalidate
  });

  test("maps 403 to an actionable permission error mentioning GA4 viewer setup", async () => {
    globalThis.fetch = (async () =>
      jsonResponse(
        { error: { code: 403, message: "User does not have permission to access this resource.", status: "PERMISSION_DENIED" } },
        403,
      )) as unknown as typeof fetch;

    const client = new AnalyticsDataClient(new FakeAuth(["tok"]), BASE);
    const err = await client
      .runReport("123", {
        dateRanges: [{ startDate: "2025-01-01", endDate: "2025-01-02" }],
        metrics: [{ name: "sessions" }],
      })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AnalyticsApiError);
    const apiErr = err as AnalyticsApiError;
    expect(apiErr.status).toBe(403);
    expect(apiErr.apiStatus).toBe("PERMISSION_DENIED");
    expect(apiErr.message).toContain("Property access management");
    expect(apiErr.message).toContain("User does not have permission");
  });
});
