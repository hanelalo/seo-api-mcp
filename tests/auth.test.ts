/**
 * Unit tests for GoogleServiceAccountAuth: JWT assertion, token exchange,
 * caching, and invalidation. Network is mocked by stubbing globalThis.fetch.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { GoogleServiceAccountAuth } from "../src/auth";

function makeKeyJson(): { private_key: string; client_email: string; token_uri: string } {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    private_key: privateKey,
    client_email: "seo-bot@example-project.iam.gserviceaccount.com",
    token_uri: "https://oauth2.googleapis.com/token",
  };
}

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const payload = jwt.split(".")[1]!;
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";

afterEach(() => {
  // @ts-expect-error restore
  globalThis.fetch = undefined;
});

describe("GoogleServiceAccountAuth", () => {
  test("exchanges a signed JWT assertion for an access token", async () => {
    const key = makeKeyJson();
    const captured: { url: string; body: URLSearchParams }[] = [];

    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      captured.push({
        url: String(url),
        body: new URLSearchParams(String(init?.body)),
      });
      return new Response(JSON.stringify({ access_token: "tok-123", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const auth = GoogleServiceAccountAuth.fromJson(JSON.stringify(key), SCOPE);
    const token = await auth.getAccessToken();

    expect(token).toBe("tok-123");
    expect(captured[0]?.url).toBe("https://oauth2.googleapis.com/token");

    const assertion = captured[0]!.body.get("assertion")!;
    expect(captured[0]!.body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(assertion.split(".")).toHaveLength(3);

    const payload = decodeJwtPayload(assertion);
    expect(payload.iss).toBe(key.client_email);
    expect(payload.aud).toBe("https://oauth2.googleapis.com/token");
    expect(payload.scope).toBe(SCOPE);
    expect((payload.exp as number) - (payload.iat as number)).toBe(3600);
  });

  test("caches the token and only refetches after invalidation", async () => {
    const key = makeKeyJson();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ access_token: `tok-${calls}`, expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const auth = GoogleServiceAccountAuth.fromJson(JSON.stringify(key), SCOPE);

    expect(await auth.getAccessToken()).toBe("tok-1");
    expect(await auth.getAccessToken()).toBe("tok-1"); // cached
    expect(calls).toBe(1);

    auth.invalidate();
    expect(await auth.getAccessToken()).toBe("tok-2");
    expect(calls).toBe(2);
  });

  test("surfaces a helpful error when the token exchange fails", async () => {
    const key = makeKeyJson();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "invalid_grant", error_description: "bad key" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    const auth = GoogleServiceAccountAuth.fromJson(JSON.stringify(key), SCOPE);
    await expect(auth.getAccessToken()).rejects.toThrow(/token exchange failed \(HTTP 400\)/);
  });

  test("rejects invalid inline JSON with a clear message", () => {
    expect(() => GoogleServiceAccountAuth.fromJson("not json", SCOPE)).toThrow(/not valid JSON/);
  });
});
