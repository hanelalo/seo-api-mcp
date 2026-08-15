/**
 * Minimal typed client for the Google Analytics Data API (GA4) v1beta and the
 * Analytics Admin API v1beta, sharing the same OAuth access token as the
 * Search Console client.
 *
 * Covers what the MCP tools need:
 *  - GET  accountSummaries                      (Admin API — discover properties)
 *  - POST properties/{property}:runReport       (Data API — the core query)
 *  - GET  properties/{property}/metadata        (Data API — discover dimensions/metrics)
 *
 * API reference: https://developers.google.com/analytics/devguides/reporting/data/v1
 */

import type { AuthProvider } from "./auth";

// ---------------------------------------------------------------------------
// Types (mirroring the GA4 Data API request/response)
// ---------------------------------------------------------------------------

export interface GaDateRange {
  /** "YYYY-MM-DD", "yesterday", "today", "NdaysAgo", "NweeksAgo", "NmonthsAgo", "NyearsAgo". */
  startDate: string;
  endDate: string;
}

export interface GaDimension {
  /** e.g. "date", "sessionDefaultChannelGroup", "country", "deviceCategory", "pagePath". */
  name: string;
}

export interface GaMetric {
  /** e.g. "sessions", "totalUsers", "activeUsers", "screenPageViews", "engagementRate". */
  name: string;
  /** Optional expression for computed metrics, e.g. "sessions / totalUsers". */
  expression?: string;
  invisible?: boolean;
}

export type GaStringFilterMatchType =
  | "EXACT"
  | "BEGINS_WITH"
  | "ENDS_WITH"
  | "CONTAINS"
  | "FULL_REGEXP"
  | "PARTIAL_REGEXP";

export interface GaStringFilter {
  matchType: GaStringFilterMatchType;
  value: string;
  caseSensitive?: boolean;
}

export interface GaInListFilter {
  values: string[];
  caseSensitive?: boolean;
}

export type GaNumericFilterOperation =
  | "OPERATION_UNSPECIFIED"
  | "EQUAL"
  | "LESS_THAN"
  | "LESS_THAN_OR_EQUAL"
  | "GREATER_THAN"
  | "GREATER_THAN_OR_EQUAL";

export interface GaNumericFilter {
  operation: GaNumericFilterOperation;
  value: { int64Value?: string; doubleValue?: number };
}

export interface GaBetweenFilter {
  fromValue: { int64Value?: string; doubleValue?: number };
  toValue: { int64Value?: string; doubleValue?: number };
}

export interface GaFilter {
  fieldName: string;
  stringFilter?: GaStringFilter;
  inListFilter?: GaInListFilter;
  numericFilter?: GaNumericFilter;
  betweenFilter?: GaBetweenFilter;
  /** Presence means "is null". */
  nullFilter?: Record<string, never>;
}

export interface GaFilterExpression {
  andGroup?: { expressions: GaFilterExpression[] };
  orGroup?: { expressions: GaFilterExpression[] };
  notExpression?: GaFilterExpression;
  filter?: GaFilter;
}

export type GaOrderType =
  | "ORDER_TYPE_UNSPECIFIED"
  | "ALPHANUMERIC"
  | "CASE_INSENSITIVE_ALPHANUMERIC"
  | "NUMERIC";

export interface GaOrderBy {
  metric?: { metricName: string };
  dimension?: { dimensionName: string; orderType?: GaOrderType };
  desc?: boolean;
}

export interface GaRunReportRequest {
  dateRanges: GaDateRange[];
  dimensions?: GaDimension[];
  metrics?: GaMetric[];
  dimensionFilter?: GaFilterExpression;
  metricFilter?: GaFilterExpression;
  orderBys?: GaOrderBy[];
  /** Max rows to return (1–250000). Defaults to 10 in the tools. */
  limit?: number;
  offset?: number;
  keepEmptyRows?: boolean;
  returnPropertyQuota?: boolean;
}

export interface GaReportRow {
  dimensionValues: { value?: string }[];
  metricValues: { value?: string }[];
}

export interface GaRunReportResponse {
  dimensionHeaders?: { name: string }[];
  metricHeaders?: { name: string; type: string }[];
  rows: GaReportRow[];
  rowCount: number;
  metadata?: { currencyCode?: string; timeZone?: string };
  totals?: GaReportRow[];
  maximums?: GaReportRow[];
  minimums?: GaReportRow[];
}

export interface GaAccountSummary {
  account: string;
  displayName: string;
  propertySummaries?: {
    property: string;
    displayName: string;
    propertyType?: string;
    parent?: string;
  }[];
}

export interface GaMetadataEntry {
  apiName: string;
  uiName: string;
  description: string;
  category: string;
}

export interface GaMetadata {
  dimensions: GaMetadataEntry[];
  metrics: GaMetadataEntry[];
}

export class AnalyticsApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly apiStatus?: string,
  ) {
    super(message);
    this.name = "AnalyticsApiError";
  }
}

/** The account summaries endpoint lives on the Admin API host (v1beta). */
export const DEFAULT_ADMIN_BASE = "https://analyticsadmin.googleapis.com/v1beta";

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class AnalyticsDataClient {
  constructor(
    private readonly auth: AuthProvider,
    private readonly baseUrl: string,
    private readonly opts: { proxy?: string | null; adminBaseUrl?: string } = {},
  ) {}

  /** GET /accountSummaries — every GA4 account/property the credential can see. */
  async listAccountSummaries(): Promise<GaAccountSummary[]> {
    const base = this.opts.adminBaseUrl ?? DEFAULT_ADMIN_BASE;
    const data = await this.request("GET", "/accountSummaries", undefined, base);
    return (data.accountSummaries ?? []) as GaAccountSummary[];
  }

  /** POST /properties/{property}:runReport — the core report query. */
  async runReport(property: string, request: GaRunReportRequest): Promise<GaRunReportResponse> {
    const path = `/properties/${propertyId(property)}:runReport`;
    const data = await this.request("POST", path, request);
    return data as GaRunReportResponse;
  }

  /** GET /properties/{property}/metadata — dimensions & metrics available. */
  async getMetadata(property: string): Promise<GaMetadata> {
    const path = `/properties/${propertyId(property)}/metadata`;
    const data = await this.request("GET", path);
    return data as GaMetadata;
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

    const doFetch = async (authHeaders: Record<string, string>): Promise<Response> =>
      fetch(url, {
        method,
        headers: authHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        ...(this.opts.proxy ? { proxy: this.opts.proxy } : {}),
      });

    let response = await doFetch(headers);
    if (response.status === 401) {
      // Token may have been revoked/rotated — refresh once and retry.
      this.auth.invalidate();
      response = await doFetch({
        ...headers,
        Authorization: `Bearer ${await this.auth.getAccessToken()}`,
      });
    }

    if (!response.ok) throw await toApiError(response);
    return response.json();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Accepts a bare property id ("123456789") or a full resource name
 * ("properties/123456789") and returns the resource form
 * ("properties/123456789"). Used for display.
 */
export function normalizeProperty(property: string): string {
  const trimmed = property.trim().replace(/^\/+|\/+$/g, "");
  return trimmed.startsWith("properties/") ? trimmed : `properties/${trimmed}`;
}

/** The bare id part ("123456789") used in API path segments. */
function propertyId(property: string): string {
  return normalizeProperty(property).replace(/^properties\//, "");
}

async function toApiError(response: Response): Promise<AnalyticsApiError> {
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
      " Permission denied — for service accounts, add the service account email as a Viewer of the GA4 property " +
      "(GA4 Admin → Property access management → Add users). For OAuth2, the authorized Google account needs access to the property.";
  } else if (response.status === 404) {
    hint = " The property does not exist, or the credential has no access to it. Run ga4_list_properties to see accessible ones.";
  } else if (response.status === 429) {
    hint = " Quota exceeded — retry later or reduce limit.";
  }

  return new AnalyticsApiError(
    `Google Analytics API error (HTTP ${response.status})${hint}: ${message}`,
    response.status,
    apiStatus,
  );
}
