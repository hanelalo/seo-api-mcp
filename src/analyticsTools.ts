/**
 * MCP tool definitions for Google Analytics 4 (GA4) via the Data API.
 *
 * Tools:
 *  - ga4_list_properties — discover the GA4 properties the credential can access
 *  - ga4_run_report      — the core report query (dimensions, metrics, filters, order)
 *  - ga4_get_metadata    — list the dimension/metric names available for a property
 *
 * Filter conditions are expressed in a simplified flat form
 * ({fieldName, operator, value}) and converted to the GA4 FilterExpression
 * JSON before being sent — agents do not need to hand-write the nested form.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppConfig } from "./config";
import type {
  AnalyticsDataClient,
  GaFilterExpression,
  GaMetadata,
  GaMetadataEntry,
  GaOrderBy,
  GaOrderType,
  GaRunReportRequest,
  GaRunReportResponse,
} from "./analytics";
import { normalizeProperty } from "./analytics";
import { toText } from "./tools";

// ---------------------------------------------------------------------------
// Shared schemas
// ---------------------------------------------------------------------------

const gaPropertySchema = z
  .string()
  .min(1)
  .describe(
    'GA4 property id or resource name, e.g. "123456789" or "properties/123456789". ' +
      "Run ga4_list_properties first to see the properties the credential can access. " +
      "Omitted → falls back to the GA4_DEFAULT_PROPERTY env var.",
  );

const gaDateSchema = z
  .string()
  .describe(
    'Date in "YYYY-MM-DD" form, or a relative expression like "30daysAgo", "7daysAgo", "yesterday", "today".',
  );

const gaFilterSchema = z.object({
  fieldName: z
    .string()
    .min(1)
    .describe(
      "The dimension or metric name to filter on, e.g. 'sessionDefaultChannelGroup', 'country', 'deviceCategory', 'sessions'. " +
        "It must also be requested in dimensions/metrics (for dimensions, a filter on an unrequested dimension is allowed in GA4, " +
        "but requesting it is the common case).",
    ),
  operator: z
    .enum(["equals", "notEquals", "contains", "notContains", "inList", "notInList", "between", "isNull"])
    .describe(
      "How to match. For strings: equals/notEquals/contains/notContains/inList/notInList/isNull. " +
        "For numbers: equals/notEquals/between. 'isNull' matches missing values.",
    ),
  value: z
    .union([z.string(), z.number()])
    .describe(
      "The value to match — a string for dimensions, a number for metrics. " +
        "For 'inList'/'notInList' pass comma-separated values, e.g. 'US,GB,CA'.",
    ),
  valueTo: z
    .number()
    .optional()
    .describe("Required for 'between' — the upper bound of the (inclusive) numeric range."),
});

type GaSimpleFilter = z.infer<typeof gaFilterSchema>;

// ---------------------------------------------------------------------------
// ga4_list_properties
// ---------------------------------------------------------------------------

async function listPropertiesHandler(client: AnalyticsDataClient): Promise<string> {
  const summaries = await client.listAccountSummaries();
  const properties = summaries.flatMap((s) =>
    (s.propertySummaries ?? []).map((p) => ({
      account: s.displayName,
      accountResource: s.account,
      property: p.property,
      displayName: p.displayName,
      propertyType: p.propertyType ?? "PROPERTY_TYPE_UNSPECIFIED",
    })),
  );

  const lines = [
    `Google Analytics 4 properties (${properties.length} total):`,
    "",
    JSON.stringify(properties, null, 2),
    "",
    properties.length === 0
      ? "No properties found. Add the service account email (or your Google account for OAuth2) as a viewer " +
        "of the GA4 property first: Admin → Property access management."
      : "Pass the 'property' value (e.g. properties/123456789) to ga4_run_report.",
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// ga4_run_report
// ---------------------------------------------------------------------------

const runReportInputSchema = z.object({
  property: gaPropertySchema.optional().describe("Defaults to the GA4_DEFAULT_PROPERTY env var when set."),
  startDate: gaDateSchema.describe("Start of the date range (inclusive)."),
  endDate: gaDateSchema.describe("End of the date range (inclusive)."),
  dimensions: z
    .array(z.string().min(1))
    .min(1)
    .max(9)
    .optional()
    .describe(
      "Dimensions to break the data down by, e.g. 'date', 'sessionDefaultChannelGroup', 'country', 'deviceCategory', " +
        "'pagePath', 'sourceMedium', 'landingPage'. Run ga4_get_metadata for the full list. " +
        "Omit to get one row per date range total.",
    ),
  metrics: z
    .array(
      z.union([
        z.string().min(1),
        z.object({
          name: z.string().min(1),
          expression: z.string().optional().describe("Computed metric expression, e.g. 'sessions / totalUsers'."),
        }),
      ]),
    )
    .min(1)
    .max(20)
    .describe(
      "Metrics to compute, e.g. 'sessions', 'totalUsers', 'activeUsers', 'screenPageViews', 'engagementRate', " +
        "'conversions', 'totalRevenue', 'averageSessionDuration'. Run ga4_get_metadata for the full list.",
    ),
  dimensionFilter: z
    .array(gaFilterSchema)
    .optional()
    .describe("Filters on dimension values. Multiple conditions are AND-ed together."),
  metricFilter: z
    .array(gaFilterSchema)
    .optional()
    .describe("Filters on metric values (e.g. sessions > 100). Multiple conditions are AND-ed together."),
  orderBys: z
    .array(
      z.object({
        fieldName: z
          .string()
          .min(1)
          .describe("Dimension or metric name to sort by — it must also be requested in dimensions/metrics."),
        desc: z.boolean().optional().describe("Sort descending. Defaults to false (ascending)."),
        orderType: z
          .enum(["ALPHANUMERIC", "CASE_INSENSITIVE_ALPHANUMERIC", "NUMERIC"])
          .optional()
          .describe("How to order dimension values. Defaults to ALPHANUMERIC. Only applies to dimension sorts."),
      }),
    )
    .optional()
    .describe("Sort order. E.g. [{fieldName: 'sessions', desc: true}] for top pages by sessions."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(250000)
    .optional()
    .describe("Maximum rows to return. Defaults to 10; use up to 250000 for full exports."),
  offset: z.number().int().min(0).optional().describe("Row offset for pagination. Defaults to 0."),
  keepEmptyRows: z
    .boolean()
    .optional()
    .describe("Whether to include rows where all requested metrics are zero. Defaults to false."),
});

type RunReportArgs = z.infer<typeof runReportInputSchema>;

async function runReportHandler(
  client: AnalyticsDataClient,
  config: AppConfig,
  args: RunReportArgs,
): Promise<string> {
  const property = args.property ?? config.ga4.defaultProperty;
  if (!property) {
    throw new Error(
      "property is required (either pass it, or set GA4_DEFAULT_PROPERTY in the server environment).",
    );
  }

  const request = buildRunReportRequest(args);
  const result = await client.runReport(property, request);
  return formatRunReport(property, request, result);
}

function buildRunReportRequest(args: RunReportArgs): GaRunReportRequest {
  const dimensionNames = new Set(args.dimensions ?? []);
  const metricNames = new Set(
    (args.metrics ?? []).map((m) => (typeof m === "string" ? m : m.name)),
  );

  const request: GaRunReportRequest = {
    dateRanges: [{ startDate: args.startDate, endDate: args.endDate }],
    dimensions: args.dimensions?.map((name) => ({ name })),
    metrics: (args.metrics ?? []).map((m) => (typeof m === "string" ? { name: m } : m)),
    dimensionFilter: args.dimensionFilter ? buildFilterExpression(args.dimensionFilter) : undefined,
    metricFilter: args.metricFilter ? buildFilterExpression(args.metricFilter) : undefined,
    orderBys: args.orderBys
      ? buildOrderBys(args.orderBys, dimensionNames, metricNames)
      : undefined,
    limit: args.limit ?? 10,
    offset: args.offset,
    keepEmptyRows: args.keepEmptyRows,
  };
  return request;
}

/** Converts the simplified flat filters into a GA4 FilterExpression (AND-ed). */
function buildFilterExpression(filters: GaSimpleFilter[]): GaFilterExpression {
  const expressions = filters.map(toFilterExpression);
  if (expressions.length === 1) return expressions[0]!;
  return { andGroup: { expressions } };
}

function toFilterExpression(f: GaSimpleFilter): GaFilterExpression {
  const inner = makeInnerFilter(f);
  if (f.operator === "notEquals" || f.operator === "notContains" || f.operator === "notInList") {
    return { notExpression: inner };
  }
  return inner;
}

function makeInnerFilter(f: GaSimpleFilter): GaFilterExpression {
  switch (f.operator) {
    case "equals": {
      const filter: { fieldName: string; stringFilter?: { matchType: "EXACT"; value: string }; numericFilter?: { operation: "EQUAL"; value: { doubleValue: number } } } = {
        fieldName: f.fieldName,
      };
      if (typeof f.value === "number") {
        filter.numericFilter = { operation: "EQUAL", value: { doubleValue: f.value } };
      } else {
        filter.stringFilter = { matchType: "EXACT", value: f.value };
      }
      return { filter };
    }
    case "contains":
      return { filter: { fieldName: f.fieldName, stringFilter: { matchType: "CONTAINS", value: String(f.value) } } };
    case "inList":
      return {
        filter: {
          fieldName: f.fieldName,
          inListFilter: { values: splitList(String(f.value)) },
        },
      };
    case "between":
      if (f.valueTo === undefined) {
        throw new Error("operator 'between' requires valueTo (the upper bound).");
      }
      return {
        filter: {
          fieldName: f.fieldName,
          betweenFilter: {
            fromValue: { doubleValue: Number(f.value) },
            toValue: { doubleValue: f.valueTo },
          },
        },
      };
    case "isNull":
      return { filter: { fieldName: f.fieldName, nullFilter: {} } };
    default:
      // notEquals / notContains / notInList are handled by the caller via notExpression.
      throw new Error(`Unsupported filter operator: ${f.operator}`);
  }
}

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

function buildOrderBys(
  orderBys: NonNullable<RunReportArgs["orderBys"]>,
  dimensionNames: Set<string>,
  metricNames: Set<string>,
): GaOrderBy[] {
  return orderBys.map((o) => {
    if (dimensionNames.has(o.fieldName)) {
      const by: GaOrderBy = {
        dimension: { dimensionName: o.fieldName, orderType: (o.orderType as GaOrderType | undefined) },
        desc: o.desc,
      };
      return by;
    }
    if (!metricNames.has(o.fieldName)) {
      throw new Error(
        `orderBys.fieldName "${o.fieldName}" is neither a requested dimension nor a requested metric. ` +
          "Add it to dimensions/metrics first.",
      );
    }
    return { metric: { metricName: o.fieldName }, desc: o.desc };
  });
}

function formatRunReport(property: string, request: GaRunReportRequest, result: GaRunReportResponse): string {
  const dimHeaders = (result.dimensionHeaders ?? []).map((h) => h.name);
  const metHeaders = (result.metricHeaders ?? []).map((h) => h.name);
  const range = request.dateRanges[0]!;

  const lines = [
    `Google Analytics 4 report for ${normalizeProperty(property)}`,
    `Range: ${range.startDate} → ${range.endDate} · dimensions: ${dimHeaders.length ? `[${dimHeaders.join(", ")}]` : "none (totals)"} · metrics: [${metHeaders.join(", ")}]`,
    `Rows: ${result.rowCount} (returned ${result.rows.length}) · currency: ${result.metadata?.currencyCode ?? "n/a"} · timezone: ${result.metadata?.timeZone ?? "n/a"}`,
    "",
  ];

  const totals = result.totals?.[0];
  if (totals) {
    const totalSummary = metHeaders
      .map((m, i) => `${m}=${totals.metricValues[i]?.value ?? "-"}`)
      .join(", ");
    lines.push(`Totals: ${totalSummary}`);
  }

  const rows = result.rows.map((r) => {
    const obj: Record<string, string> = {};
    dimHeaders.forEach((d, i) => {
      const v = r.dimensionValues[i]?.value;
      if (v !== undefined) obj[d] = v;
    });
    metHeaders.forEach((m, i) => {
      obj[m] = r.metricValues[i]?.value ?? "0";
    });
    return obj;
  });

  if (rows.length === 0) {
    lines.push("No rows returned — widen the date range or relax filters.");
  } else {
    lines.push("", "Rows:", JSON.stringify(rows, null, 2));
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// ga4_get_metadata
// ---------------------------------------------------------------------------

const getMetadataInputSchema = z.object({
  property: gaPropertySchema.optional().describe("Defaults to the GA4_DEFAULT_PROPERTY env var when set."),
  kind: z
    .enum(["dimensions", "metrics", "all"])
    .optional()
    .describe("Which list to return. Defaults to 'all'."),
  category: z
    .string()
    .optional()
    .describe(
      "Optional filter on the metadata category, e.g. 'Web', 'User', 'Session', 'Traffic source', 'Ecommerce'. " +
        "Run without category first to see the available categories.",
    ),
});

type GetMetadataArgs = z.infer<typeof getMetadataInputSchema>;

async function getMetadataHandler(
  client: AnalyticsDataClient,
  config: AppConfig,
  args: GetMetadataArgs,
): Promise<string> {
  const property = args.property ?? config.ga4.defaultProperty;
  if (!property) {
    throw new Error(
      "property is required (either pass it, or set GA4_DEFAULT_PROPERTY in the server environment).",
    );
  }

  const metadata = await client.getMetadata(property);
  return formatMetadata(property, metadata, args);
}

function formatMetadata(property: string, metadata: GaMetadata, args: GetMetadataArgs): string {
  const kind = args.kind ?? "all";
  const category = args.category?.trim().toLowerCase();

  const pick = (list: GaMetadataEntry[]) =>
    list
      .filter((e) => !category || e.category.toLowerCase().includes(category!))
      .map((e) => ({ apiName: e.apiName, uiName: e.uiName, category: e.category }));

  const dims = kind === "all" || kind === "dimensions" ? pick(metadata.dimensions) : [];
  const metrics = kind === "all" || kind === "metrics" ? pick(metadata.metrics) : [];

  const lines = [
    `Google Analytics 4 metadata for ${normalizeProperty(property)}`,
    `Dimensions: ${dims.length} · Metrics: ${metrics.length}${category ? ` (category filter: "${args.category}")` : ""}`,
    "",
  ];
  if (kind === "all" || kind === "dimensions") {
    lines.push("DIMENSIONS:", JSON.stringify(dims, null, 2), "");
  }
  if (kind === "all" || kind === "metrics") {
    lines.push("METRICS:", JSON.stringify(metrics, null, 2));
  }
  if (dims.length === 0 && metrics.length === 0) {
    lines.push("Nothing matched — check the category spelling (run without category to list them).");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerAnalyticsTools(
  server: McpServer,
  client: AnalyticsDataClient,
  config: AppConfig,
): void {
  server.registerTool(
    "ga4_list_properties",
    {
      title: "List Google Analytics 4 properties",
      description:
        "Lists every GA4 account/property the configured credential can access, with the resource name and " +
        "display name. Run this FIRST to discover the available property values, then pass one as the property " +
        "argument to ga4_run_report / ga4_get_metadata. " +
        "Note: the credential must be granted access to the GA4 property (Admin → Property access management) — " +
        "for service accounts, add the service account email as a Viewer.",
      inputSchema: z.object({}),
    },
    async () => toText(await listPropertiesHandler(client)),
  );

  server.registerTool(
    "ga4_run_report",
    {
      title: "Run a Google Analytics 4 report",
      description:
        "Queries Google Analytics 4 (GA4) data via the Data API: sessions, users, page views, engagement, conversions, " +
        "revenue, etc., over a date range, optionally broken down by dimensions (date, channel, country, device, page, " +
        "source/medium…) and filtered (e.g. only Organic Search traffic, or sessions > 100). " +
        "Filter conditions use a simple {fieldName, operator, value} form and are converted to GA4 FilterExpressions " +
        "internally. Sort with orderBys (e.g. top pages by sessions), paginate with limit/offset. " +
        "Run ga4_get_metadata first to discover valid dimension/metric names.",
      inputSchema: runReportInputSchema,
    },
    async (args) => toText(await runReportHandler(client, config, args)),
  );

  server.registerTool(
    "ga4_get_metadata",
    {
      title: "Get GA4 dimension and metric metadata",
      description:
        "Returns the dimensions and metrics available for a GA4 property (apiName, uiName, category), optionally " +
        "filtered by kind (dimensions/metrics) and category (e.g. 'Web', 'Traffic source', 'Ecommerce'). " +
        "Use this to discover valid names before calling ga4_run_report.",
      inputSchema: getMetadataInputSchema,
    },
    async (args) => toText(await getMetadataHandler(client, config, args)),
  );
}
