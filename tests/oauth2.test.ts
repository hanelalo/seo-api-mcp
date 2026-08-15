/**
 * Unit tests for OAuth2UserAuth: refresh-token exchange, caching, persistence,
 * and invalid_grant handling. Network is mocked via globalThis.fetch; token
 * files are written under .bun-tmp (inside the workspace).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import path from "node:path";
import { OAuth2UserAuth } from "../src/auth";

const TMP_DIR = path.resolve(import.meta.dir, "..", ".bun-tmp", "oauth-tests");

function tokenFile(name: string): string {
  return path.join(TMP_DIR, name);
}

const OPTS = {
  clientId: "test-client.apps.googleusercontent.com",
  clientSecret: "GOCSPX-test-secret",
  scope: "https://www.googleapis.com/auth/webmasters.readonly",
  port: 18932,
};

beforeEach(() => {
  mkdirSync(TMP_DIR, { recursive: true });
});

afterEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  // @ts-expect-error restore
  globalThis.fetch = undefined;
});

describe("OAuth2UserAuth", () => {
  test("exchanges the refresh token with the right params and caches the access token", async () => {
    const captured: { url: string; body: URLSearchParams }[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      captured.push({ url: String(url), body: new URLSearchParams(String(init?.body)) });
      return new Response(JSON.stringify({ access_token: "acc-1", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const auth = new OAuth2UserAuth({ ...OPTS, tokenFile: tokenFile("t1.json"), refreshToken: "rt-1" });

    expect(await auth.getAccessToken()).toBe("acc-1");
    expect(await auth.getAccessToken()).toBe("acc-1"); // cached → no second fetch
    expect(captured).toHaveLength(1);

    expect(captured[0]!.url).toBe("https://oauth2.googleapis.com/token");
    expect(captured[0]!.body.get("grant_type")).toBe("refresh_token");
    expect(captured[0]!.body.get("client_id")).toBe(OPTS.clientId);
    expect(captured[0]!.body.get("client_secret")).toBe(OPTS.clientSecret);
    expect(captured[0]!.body.get("refresh_token")).toBe("rt-1");
  });

  test("persists a rotated refresh token to the token file", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ access_token: "acc-2", expires_in: 3600, refresh_token: "rt-rotated" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const file = tokenFile("t2.json");
    const auth = new OAuth2UserAuth({ ...OPTS, tokenFile: file, refreshToken: "rt-original" });
    await auth.getAccessToken();

    const stored = JSON.parse(readFileSync(file, "utf8")) as { refreshToken?: string };
    expect(stored.refreshToken).toBe("rt-rotated");

    // A fresh instance picks the token up from the file (no env token needed).
    const auth2 = new OAuth2UserAuth({ ...OPTS, tokenFile: file });
    expect(await auth2.getAccessToken()).toBe("acc-2");
  });

  test("on invalid_grant it clears the stored token and explains re-authorization", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const file = tokenFile("t3.json");
    const auth = new OAuth2UserAuth({ ...OPTS, tokenFile: file, refreshToken: "rt-dead" });

    await expect(auth.getAccessToken()).rejects.toThrow(/invalid or revoked/);
    expect(existsSync(file)).toBe(false); // stale token cleaned up
  });

  test("loads the refresh token from the file when no env token is given", async () => {
    const file = tokenFile("t4.json");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(file, JSON.stringify({ refreshToken: "rt-from-file" }), "utf8");

    let receivedRefreshToken = "";
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      receivedRefreshToken = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
      return new Response(JSON.stringify({ access_token: "acc-4", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const auth = new OAuth2UserAuth({ ...OPTS, tokenFile: file });
    expect(await auth.getAccessToken()).toBe("acc-4");
    expect(receivedRefreshToken).toBe("rt-from-file");
  });
});
