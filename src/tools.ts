/**
 * MCP tool definitions for Google Search Console.
 *
 * Tool handlers receive already-validated arguments and return MCP
 * `CallToolResult` content. Results are returned as text: a one-line summary
 * followed by the full JSON payload, which agents can parse reliably.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppConfig } from "./config";
import type {
  SearchConsoleClient,
  SearchAnalyticsResult,
  SitemapEntry,
  SearchAnalyticsQuery,
  UrlInspectionResult,
} from "./searchconsole";

// ---------------------------------------------------------------------------
// Shared schemas
// ---------------------------------------------------------------------------

const siteUrlSchema = z
  .string()
  .min(1)
  .describe(
    "The Search Console property to query — ANY property the credential can access, e.g. \"sc-domain:example.com\" " +
      "or \"https://www.example.com/\". Run gsc_list_sites first to see all available properties and pick one. " +
      "Omitted → falls back to the GSC_DEFAULT_SITE env var.",
  );

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
  .describe("Date in YYYY-MM-DD format.");

const dimensionSchema = z.enum([
  "date",
  "query",
  "page",
  "country",
  "device",
  "searchAppearance",
]);

const dimensionFilterSchema = z.object({
  dimension: dimensionSchema.exclude(["date"]).describe("The dimension to filter on (cannot be 'date')."),
  operator: z
    .enum([
      "equals",
      "notEquals",
      "contains",
      "notContains",
      "includingRegex",
      "excludingRegex",
      "inList",
      "notInList",
    ])
    .describe("Filter operator. For 'inList'/'notInList', separate values with commas."),
  expression: z.string().describe("The value to match, e.g. a query string, country code, or device name."),
});

// ---------------------------------------------------------------------------
// gsc_list_sites
// ---------------------------------------------------------------------------

async function listSitesHandler(client: SearchConsoleClient): Promise<string> {
  const sites = await client.listSites();
  const lines = [
    `Google Search Console properties (${sites.length} total):`,
    "",
    JSON.stringify(sites, null, 2),
    "",
    sites.length === 0
      ? "No properties found. Add the service account email as a user of your Search Console property first."
      : "Pass one of these siteUrl values to gsc_search_analytics / gsc_sitemaps_list.",
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// gsc_search_analytics
// ---------------------------------------------------------------------------

const searchAnalyticsInputSchema = z.object({
  siteUrl: siteUrlSchema.optional().describe("Defaults to the GSC_DEFAULT_SITE env var when set."),
  startDate: dateSchema.describe("Start of the date range (inclusive)."),
  endDate: dateSchema.describe("End of the date range (inclusive). Maximum range is 16 months."),
  dimensions: z
    .array(dimensionSchema)
    .min(1)
    .max(6)
    .optional()
    .describe(
      "Group results by these dimensions. Omit to get one row per date range total. " +
        "A dimension used here cannot also be filtered on (the filter would be ignored).",
    ),
  dimensionFilterGroups: z
    .array(
      z.object({
        groupType: z.enum(["and", "or"]).optional().describe("Defaults to 'and'."),
        filters: z.array(dimensionFilterSchema).min(1),
      }),
    )
    .min(1)
    .optional()
    .describe("Filter rows (e.g. only queries containing 'seo'). Groups are OR-ed, filters within a group are AND-ed."),
  type: z
    .enum(["web", "image", "video", "discover", "news", "googleNews"])
    .optional()
    .describe("Search type to query. Defaults to 'web'."),
  aggregationType: z
    .enum(["AUTO", "BY_PAGE", "BY_PROPERTY", "BY_DATE", "BY_DATE_AND_PROPERTY"])
    .optional()
    .describe("How clicks/impressions are aggregated when pages or queries repeat. Defaults to AUTO."),
  dataState: z
    .enum(["FINAL", "ALL"])
    .optional()
    .describe(
      "'FINAL' (default) returns only finalized data — the most recent 1-2 days are usually missing. " +
        "Use 'ALL' to also include in-progress data for the last 24-48h, matching what the Search Console UI shows " +
        "(those numbers are partial and may change once finalized).",
    ),
  rowLimit: z
    .number()
    .int()
    .min(1)
    .max(25000)
    .optional()
    .describe("Maximum number of rows to return. Defaults to 10; use up to 25000 for full exports."),
  startRow: z.number().int().min(0).optional().describe("Row offset for pagination. Defaults to 0."),
});

type SearchAnalyticsArgs = z.infer<typeof searchAnalyticsInputSchema>;

async function searchAnalyticsHandler(
  client: SearchConsoleClient,
  config: AppConfig,
  args: SearchAnalyticsArgs,
): Promise<string> {
  const siteUrl = args.siteUrl ?? config.defaultSiteUrl;
  if (!siteUrl) {
    throw new Error(
      "siteUrl is required (either pass it, or set GSC_DEFAULT_SITE in the server environment).",
    );
  }

  const query: SearchAnalyticsQuery = {
    startDate: args.startDate,
    endDate: args.endDate,
    dimensions: args.dimensions,
    dimensionFilterGroups: args.dimensionFilterGroups,
    type: args.type ?? "web",
    aggregationType: args.aggregationType,
    dataState: args.dataState,
    rowLimit: args.rowLimit ?? 10,
    startRow: args.startRow,
  };

  const result = await client.searchAnalytics(siteUrl, query);
  return formatSearchAnalytics(siteUrl, query, result);
}

function formatSearchAnalytics(siteUrl: string, query: SearchAnalyticsQuery, result: SearchAnalyticsResult): string {
  const dims = query.dimensions?.length ? `, dimensions: [${query.dimensions.join(", ")}]` : ", aggregate totals";
  const header = [
    `Google Search Console search analytics for ${siteUrl}`,
    `Range: ${query.startDate} → ${query.endDate} · type: ${query.type ?? "web"}${dims}`,
    `Rows: ${result.rows.length} · aggregation: ${result.responseAggregationType ?? "AUTO"}`,
    "",
  ].join("\n");

  const totals = result.rows.reduce(
    (acc, r) => {
      acc.clicks += r.clicks;
      acc.impressions += r.impressions;
      return acc;
    },
    { clicks: 0, impressions: 0 },
  );
  const summary =
    result.rows.length > 0
      ? `Totals across returned rows: ${totals.clicks} clicks, ${totals.impressions} impressions.\n`
      : "No rows returned for this query — try widening the date range or removing filters.\n";

  return [header, summary, JSON.stringify(result.rows, null, 2)].join("\n");
}

// ---------------------------------------------------------------------------
// gsc_sitemaps_list
// ---------------------------------------------------------------------------

const sitemapsInputSchema = z.object({
  siteUrl: siteUrlSchema.optional().describe("Defaults to the GSC_DEFAULT_SITE env var when set."),
  sitemapPath: z
    .string()
    .optional()
    .describe("Optional path of a specific sitemap to inspect (e.g. 'sitemap.xml'). Omit to list all."),
});

type SitemapsArgs = z.infer<typeof sitemapsInputSchema>;

async function sitemapsHandler(
  client: SearchConsoleClient,
  config: AppConfig,
  args: SitemapsArgs,
): Promise<string> {
  const siteUrl = args.siteUrl ?? config.defaultSiteUrl;
  if (!siteUrl) {
    throw new Error("siteUrl is required (either pass it, or set GSC_DEFAULT_SITE in the server environment).");
  }

  const sitemaps = await client.listSitemaps(siteUrl, args.sitemapPath);
  return formatSitemaps(siteUrl, sitemaps);
}

function formatSitemaps(siteUrl: string, sitemaps: SitemapEntry[]): string {
  const lines = [
    `Google Search Console sitemaps for ${siteUrl} (${sitemaps.length} total):`,
    "",
    JSON.stringify(sitemaps, null, 2),
    "",
    sitemaps.length === 0
      ? "No sitemaps found. Submit one in Search Console (Sitemaps tab), or check the siteUrl value."
      : "Note: errors/warnings fields are strings like \"0\" when the count is zero — parse them as numbers.",
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// gsc_url_inspect
// ---------------------------------------------------------------------------

const urlInspectInputSchema = z.object({
  siteUrl: siteUrlSchema.optional().describe("Defaults to the GSC_DEFAULT_SITE env var when set."),
  inspectionUrl: z
    .string()
    .url()
    .describe(
      "The full URL to inspect, e.g. \"https://example.com/items/gum/\". " +
        "For URL-prefix properties it must be within the property; for domain properties (sc-domain:) any URL under the domain.",
    ),
});

type UrlInspectArgs = z.infer<typeof urlInspectInputSchema>;

async function urlInspectHandler(
  client: SearchConsoleClient,
  config: AppConfig,
  args: UrlInspectArgs,
): Promise<string> {
  const siteUrl = args.siteUrl ?? config.defaultSiteUrl;
  if (!siteUrl) {
    throw new Error("siteUrl is required (either pass it, or set GSC_DEFAULT_SITE in the server environment).");
  }

  const result = await client.inspectUrl(siteUrl, args.inspectionUrl);
  return formatUrlInspection(args.inspectionUrl, siteUrl, result.inspectionResult ?? result);
}

function formatUrlInspection(inspectionUrl: string, siteUrl: string, result: UrlInspectionResult): string {
  const idx = result.indexStatusResult;
  const lines: string[] = [
    `Google URL Inspection for ${inspectionUrl}`,
    `Property: ${siteUrl}`,
    "",
  ];

  if (!idx) {
    lines.push(`No index status returned (overall verdict: ${result.verdict ?? "unknown"}).`);
    lines.push(JSON.stringify(result, null, 2));
    return lines.join("\n");
  }

  const verdictBadge: Record<string, string> = {
    PASS: "✅ PASS",
    PARTIAL: "⚠️ PARTIAL",
    NEUTRAL: "➖ NEUTRAL",
    FAIL: "❌ FAIL",
  };
  lines.push(`Overall verdict: ${verdictBadge[idx.verdict] ?? idx.verdict}`);
  lines.push(`Coverage state: ${idx.coverageState}`);
  lines.push(`Indexing allowed: ${idx.indexingState}`);
  lines.push(`robots.txt: ${idx.robotsTxtState}`);
  lines.push(`Page fetch: ${idx.pageFetchState}`);
  if (idx.lastCrawlTime) lines.push(`Last crawl: ${idx.lastCrawlTime}`);
  if (idx.googleCanonical) lines.push(`Google-chosen canonical: ${idx.googleCanonical}`);
  if (idx.userCanonical) lines.push(`Declared canonical: ${idx.userCanonical}`);
  if (idx.sitemap?.length) lines.push(`In sitemaps: ${idx.sitemap.join(", ")}`);
  if (idx.referringImagesCount) lines.push(`Referring images: ${idx.referringImagesCount}`);

  const rich = result.richResultsResult;
  if (rich) {
    const types = (rich.detectedItems ?? []).map((d) => d.richResultType).join(", ");
    lines.push(`Rich results verdict: ${rich.verdict}${types ? ` (detected: ${types})` : ""}`);
  }

  lines.push("", "Full inspection result:", JSON.stringify(result, null, 2));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerTools(server: McpServer, client: SearchConsoleClient, config: AppConfig): void {
  server.registerTool(
    "gsc_list_sites",
    {
      title: "List Google Search Console sites",
      description:
        "Lists every Search Console property (site) the configured credential can access, with the permission level. " +
        "Run this FIRST to discover the available siteUrl values, then pass the chosen one as siteUrl to " +
        "gsc_search_analytics / gsc_sitemaps_list — you are not limited to the default site.",
      inputSchema: z.object({}),
    },
    async () => toText(await listSitesHandler(client)),
  );

  server.registerTool(
    "gsc_search_analytics",
    {
      title: "Query Google Search Console search analytics",
      description:
        "Queries Google Search Console performance data (clicks, impressions, CTR, position) for a property over a date range, " +
        "optionally grouped by dimensions (query, page, country, device, search appearance, date) and filtered (e.g. only queries containing a keyword). " +
        "Returns a JSON array of rows; when grouped by 'date' or 'query', each row carries the corresponding key. " +
        "For full-data exports set rowLimit up to 25000 and page with startRow. " +
        "Pass siteUrl to query a SPECIFIC property (any property from gsc_list_sites); omit it to use the default site.",
      inputSchema: searchAnalyticsInputSchema,
    },
    async (args) => toText(await searchAnalyticsHandler(client, config, args)),
  );

  server.registerTool(
    "gsc_sitemaps_list",
    {
      title: "List Google Search Console sitemaps",
      description:
        "Lists the sitemaps submitted for a Search Console property, including submission/download dates, pending status, " +
        "and per-content-type submitted/indexed counts. Optionally inspect a single sitemap by path. " +
        "Pass siteUrl to inspect a SPECIFIC property (any property from gsc_list_sites); omit it to use the default site.",
      inputSchema: sitemapsInputSchema,
    },
    async (args) => toText(await sitemapsHandler(client, config, args)),
  );

  server.registerTool(
    "gsc_url_inspect",
    {
      title: "Inspect a URL's index status",
      description:
        "Checks how Google treats a single URL in the index: coverage state (indexed / not indexed / why), robots.txt state, " +
        "page fetch state, last crawl time, canonical URLs, and rich results. " +
        "This is a status check — it does NOT submit or re-crawl the URL (the UI's 'Request Indexing' button has no public API). " +
        "Note: URL Inspection may not be supported for domain (sc-domain:) properties in some configurations.",
      inputSchema: urlInspectInputSchema,
    },
    async (args) => toText(await urlInspectHandler(client, config, args)),
  );
}

export function toText(text: string) {
  return { content: [{ type: "text" as const, text }] };
}
