/**
 * Minimal typed client for the Google Search Console (Webmasters) API v3,
 * using plain fetch + the service-account auth. Covers the endpoints needed
 * by the MCP tools: sites.list, searchAnalytics.query, sitemaps.list.
 *
 * API reference: https://developers.google.com/webmaster-tools/v3/searchanalytics/query
 */

import type { AuthProvider } from "./auth";

// ---------------------------------------------------------------------------
// Types (mirroring the Search Console API)
// ---------------------------------------------------------------------------

export interface SiteListEntry {
  siteUrl: string;
  permissionLevel: "siteFullUser" | "siteRestrictedUser" | "siteOwner" | "siteUnverifiedUser";
}

export type SearchType = "web" | "image" | "video" | "discover" | "news" | "googleNews";
export type Dimension = "date" | "query" | "page" | "country" | "device" | "searchAppearance";
export type AggregationType = "AUTO" | "BY_PAGE" | "BY_PROPERTY" | "BY_DATE" | "BY_DATE_AND_PROPERTY";
export type DataState = "FINAL" | "ALL";
export type FilterOperator =
  | "equals"
  | "notEquals"
  | "contains"
  | "notContains"
  | "includingRegex"
  | "excludingRegex"
  | "inList"
  | "notInList";

export interface DimensionFilter {
  dimension: Exclude<Dimension, "date">;
  operator: FilterOperator;
  expression: string;
}

export interface DimensionFilterGroup {
  /** Defaults to "and". */
  groupType?: "and" | "or";
  filters: DimensionFilter[];
}

export interface SearchAnalyticsQuery {
  startDate: string;
  endDate: string;
  dimensions?: Dimension[];
  dimensionFilterGroups?: DimensionFilterGroup[];
  /** New-style search type; defaults to "web". */
  type?: SearchType;
  /** Max rows to return (1–25000). Default 10. */
  rowLimit?: number;
  /** Row offset for pagination. Default 0. */
  startRow?: number;
  aggregationType?: AggregationType;
  dataState?: DataState;
}

export interface SearchAnalyticsRow {
  keys: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  /** Present only when the property requires anonymized data. */
  isAnonymized?: boolean;
}

export interface SearchAnalyticsResult {
  rows: SearchAnalyticsRow[];
  responseAggregationType?: string;
}

export interface SitemapEntry {
  path: string;
  lastSubmitted?: string;
  lastDownloaded?: string;
  isPending?: boolean;
  isSitemapsIndex?: boolean;
  errors?: string;
  warnings?: string;
  contents?: {
    type: string;
    submitted?: string;
    indexed?: string;
  }[];
}

export class GscApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly apiStatus?: string,
  ) {
    super(message);
    this.name = "GscApiError";
  }
}

/** URL Inspection lives on a different host (searchconsole v1) than the webmasters v3 API. */
export const DEFAULT_INSPECT_BASE = "https://searchconsole.googleapis.com/v1";

/** Loose mirror of the URL Inspection API response (only what we format). */
export interface UrlInspectionResult {
  inspectionResultLink?: string;
  inspectionUrl?: string;
  siteUrl?: string;
  /** Overall verdict: PASS | PARTIAL | NEUTRAL | FAIL. */
  verdict?: string;
  indexStatusResult?: {
    verdict: string;
    coverageState: string;
    robotsTxtState: string;
    indexingState: string;
    lastCrawlTime?: string;
    pageFetchState: string;
    googleCanonical?: string;
    userCanonical?: string;
    referringAmpUrls?: string[];
    referringImagesCount?: string;
    sitemap?: string[];
    crawledAs?: string;
  };
  richResultsResult?: {
    verdict: string;
    items?: { name: string; issues?: { issueMessage: string; severity: string }[] }[];
    detectedItems?: { richResultType: string; items?: unknown[] }[];
  };
}

/** The raw API response wraps everything under `inspectionResult`. */
export interface UrlInspectionResponse {
  inspectionResult: UrlInspectionResult;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class SearchConsoleClient {
  constructor(
    private readonly auth: AuthProvider,
    private readonly baseUrl: string,
    private readonly opts: { proxy?: string | null; inspectBaseUrl?: string } = {},
  ) {}

  /** GET /sites — all properties the credential can access. */
  async listSites(): Promise<SiteListEntry[]> {
    const data = await this.request("GET", "/sites");
    return (data.siteEntry ?? []) as SiteListEntry[];
  }

  /** POST /sites/{siteUrl}/searchAnalytics/query — the core query endpoint. */
  async searchAnalytics(siteUrl: string, query: SearchAnalyticsQuery): Promise<SearchAnalyticsResult> {
    const path = `/sites/${encodeSiteUrl(siteUrl)}/searchAnalytics/query`;
    const data = await this.request("POST", path, query);
    return {
      rows: (data.rows ?? []) as SearchAnalyticsRow[],
      responseAggregationType: data.responseAggregationType,
    };
  }

  /** GET /sites/{siteUrl}/sitemaps — list submitted sitemaps (optionally one path). */
  async listSitemaps(siteUrl: string, sitemapPath?: string): Promise<SitemapEntry[]> {
    const path = `/sites/${encodeSiteUrl(siteUrl)}/sitemaps${sitemapPath ? `/${encodeSiteUrl(sitemapPath)}` : ""}`;
    const data = await this.request("GET", path);
    return (data.sitemap ?? []) as SitemapEntry[];
  }

  /**
   * POST /v1/urlInspection/index:inspect — index status of a single URL.
   * Uses the searchconsole.googleapis.com host (v1), which is different from
   * the webmasters v3 base. Returns the raw inspection result.
   */
  async inspectUrl(siteUrl: string, inspectionUrl: string): Promise<UrlInspectionResponse> {
    const base = this.opts.inspectBaseUrl ?? DEFAULT_INSPECT_BASE;
    const data = await this.request("POST", "/urlInspection/index:inspect", { inspectionUrl, siteUrl }, base);
    return data as UrlInspectionResponse;
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    base: string = this.baseUrl,
  ): Promise<any> {
    const url = `${base}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${await this.auth.getAccessToken()}`,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const response = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(this.opts.proxy ? { proxy: this.opts.proxy } : {}),
    });

    if (response.status === 401) {
      // Token may have been revoked/rotated — refresh once and retry.
      this.auth.invalidate();
      const retryHeaders = {
        ...headers,
        Authorization: `Bearer ${await this.auth.getAccessToken()}`,
      };
      const retry = await fetch(url, {
        method,
        headers: retryHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        ...(this.opts.proxy ? { proxy: this.opts.proxy } : {}),
      });
      if (retry.ok) return retry.json();
      throw await toApiError(retry);
    }

    if (!response.ok) throw await toApiError(response);
    return response.json();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The site URL is a path segment and must be percent-encoded (e.g. "sc-domain:example.com"). */
export function encodeSiteUrl(siteUrl: string): string {
  return encodeURIComponent(siteUrl);
}

async function toApiError(response: Response): Promise<GscApiError> {
  let apiStatus: string | undefined;
  let message = (await response.text().catch(() => "")) || response.statusText;

  try {
    const parsed = JSON.parse(message) as {
      error?: { message?: string; status?: string; code?: number };
    };
    if (parsed.error?.message) {
      message = parsed.error.message;
      apiStatus = parsed.error.status;
    }
  } catch {
    // Non-JSON error body — keep the raw text.
  }

  let hint = "";
  if (response.status === 403) {
    hint =
      " Permission denied — make sure the service account email has been added as a user of this Search Console property (Settings → Users and permissions).";
  } else if (response.status === 404) {
    hint = " The property may not exist, or the credential has no access to it.";
  } else if (response.status === 429) {
    hint = " Rate limit exceeded — retry later or reduce rowLimit.";
  }

  return new GscApiError(
    `Google Search Console API error (HTTP ${response.status})${hint}: ${message}`,
    response.status,
    apiStatus,
  );
}
