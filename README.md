# seo-api-mcp

一个给 AI agent 用的 [MCP](https://modelcontextprotocol.io)（Model Context Protocol）服务器，把 SEO 相关的 API 能力暴露给 Claude、Cursor、以及任何支持 MCP 的 agent。

**当前功能（v0.2）**：通过 Google Cloud API 查询你的 **Google Search Console** 和 **Google Analytics 4 (GA4)** 数据。

Search Console 工具：

- `gsc_list_sites` — 列出凭据能访问的所有 Search Console 站点属性
- `gsc_search_analytics` — 查询核心表现数据（点击、展示、CTR、排名），支持按维度分组、按条件过滤、分页导出
- `gsc_sitemaps_list` — 查看已提交的 sitemap 及其收录状态
- `gsc_url_inspect` — 检查单个页面的索引状态（是否收录、抓取状态、规范页、sitemap 归属等）

Google Analytics 4 工具（与 Search Console 共用同一套凭据，无需额外授权）：

- `ga4_list_properties` — 列出凭据能访问的所有 GA4 账号/媒体资源（property）
- `ga4_run_report` — 查询 GA4 数据（会话、用户、页面浏览量、互动、转化、收入等），支持按维度分组、过滤、排序、分页
- `ga4_get_metadata` — 查看某个媒体资源可用的维度/指标名称（供 agent 查询前参考）

后续计划：PageSpeed Insights、Google Indexing API 等。

---

## 关于认证：两种方案，按你的组织环境选

Google Search Console API **没有**"粘贴即用的长期 API token"，只接受 OAuth2。本项目支持两种策略：

| 方案 | 长期有效性 | 需要浏览器授权 | 适用场景 |
| --- | --- | --- | --- |
| **A. Service Account**（默认） | ✅ 私钥文件永不过期 | ❌ 不需要 | 服务器 / CI / 无人值守；**前提是组织允许创建服务账号密钥** |
| **B. OAuth2 用户授权** | ✅ refresh token 长期有效（可被吊销，或长期不用后被 Google 收回） | ✅ 仅第一次 | 组织禁止创建 SA 密钥（见下），或个人账号授权更合适 |

### 如果组织阻止了 Service Account 密钥（`iam.disableServiceAccountKeyCreation`）

这是常见的组织安全策略。两条路：

1. **让组织管理员处理**：修改该 org policy（需 `Organization Policy Administrator` 角色）。控制台：<https://console.cloud.google.com/iam-admin/orgpolicies> → 搜索 `iam.disableServiceAccountKeyCreation` → Edit → Off。更稳妥的做法是只对你所在的项目覆盖（继承规则允许子级覆盖父级），而不是全局关闭。gcloud 方式：

   ```bash
   # policy.yaml
   # name: projects/YOUR_PROJECT_ID/policies/iam.disableServiceAccountKeyCreation
   # constraint: constraints/iam.disableServiceAccountKeyCreation
   # booleanPolicy:
   #   enforced: false
   gcloud org-policies set-policy policy.yaml --project=YOUR_PROJECT_ID
   ```

2. **直接用方案 B（推荐，不依赖任何人）**：不需要任何密钥，用你自己的 Google 账号授权一次即可。步骤见下。

### 方案 B：OAuth2 用户授权（`GSC_AUTH=oauth2`）

1. **启用 Search Console API**（同上：APIs & Services → Library → Search Console API → Enable）。
2. **配置 OAuth 同意屏幕**：APIs & Services → **OAuth consent screen** → 选择 **External**，填应用名称和你的邮箱，保存。
   - ⚠️ **重要**：保持 Testing 状态时，Google 对敏感 scope 的 refresh token 只有 **约 7 天有效期**（参考 [gogcli 的 7 天过期问题](https://github.com/openclaw/gogcli/issues/121)）。**设置完成后把发布状态切到 **In production**（Publishing status）**——个人使用无需通过 Google 审核，只是授权页会显示"未验证"警告，点 Advanced 继续即可。这样 refresh token 才能长期有效（[相关讨论](https://github.com/open-cli-collective/google-readonly/issues/90)）。
   - 如果保持 Testing，需要把你自己的邮箱加进 **Test users** 列表，否则授权会直接报错。
3. **创建 OAuth Client**：APIs & Services → **Credentials** → Create Credentials → **OAuth client ID** → 应用类型选 **Desktop app** → 创建后复制 `Client ID` 和 `Client Secret`。（Desktop app 类型无需配置回调地址，走 loopback。）
4. **配置 `.env`**：

   ```bash
   GSC_AUTH=oauth2
   GOOGLE_CLIENT_ID=xxxx.apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=GOCSPX-xxxx
   # 可选：GSC_DEFAULT_SITE=sc-domain:example.com
   ```

5. **首次启动**：运行 `bun run dev`（或二进制），会自动打开浏览器 → 用你的 Google 账号授权 → 授权完成后 refresh token 保存到 `~/.seo-api-mcp/tokens.json`（0600 权限，**不要提交到 git**）。之后每次启动都无需再授权。
6. **把授权的 Google 账号加入你的 Search Console 站点**：<https://search.google.com/search-console/users> → Settings → Users and permissions → Add user → 填入你的 Google 邮箱，权限选 Full 或 Restricted（只读查询 Restricted 足够）。⚠️ 权限更新可能需要几小时才生效。

   之后如果 refresh token 失效（被吊销、或 Testing 状态过期），工具调用会报 `invalid_grant`，删除 token 文件重新授权一次即可。

## 快速开始

```bash
# 1. 安装依赖
bun install

# 2. 配置凭据（先完成下面的 GCP 设置）
cp .env.example .env
# 方案 A（服务账号）：GOOGLE_SERVICE_ACCOUNT_KEY=...
# 方案 B（OAuth2，组织禁止 SA 密钥时用）：GSC_AUTH=oauth2 + GOOGLE_CLIENT_ID/SECRET

# 3. 开发模式运行（stdio）
bun run dev

# 4. 编译成单文件二进制（默认 arm64 macOS）
bun run build            # → dist/seo-api-mcp（62MB，自带运行时，可拷到别的机器跑）
bun run build:linux-x64  # → Linux x64 版本
```

## Google Cloud 设置步骤（约 10 分钟，一次性）

> 需要：一个 Google 账号。Search Console 里已经能访问你想查询的站点。
> **方案 A（Service Account）走下面的步骤 1–5；方案 B（OAuth2）走步骤 1–2 后按上方"方案 B"小节操作。**

1. **创建 GCP 项目**
   打开 <https://console.cloud.google.com/projectcreate>，起个名字（如 `seo-api`），创建。

2. **启用 Search Console API**
   在项目里进入 **APIs & Services → Library**，搜索 **Search Console API**（全称 *Google Search Console API*），点击 **Enable**。

3. **创建 Service Account 并下载密钥**（仅方案 A；被组织策略阻止时跳到方案 B）
   **APIs & Services → Credentials → Create Credentials → Service Account**：
   - 名称随意（如 `seo-mcp-bot`），角色不用选（保持无角色即可），点 Done。
   - 在服务账号列表点击刚创建的账号 → **Keys 标签页 → Add Key → Create new key → JSON**，会下载一个 `xxx.json` 文件。**这个文件就是长期凭证，妥善保管，不要提交到 git。**

4. **把服务账号邮箱加入你的 Search Console 站点**（仅方案 A）
   打开 <https://search.google.com/search-console/users>：
   - 选择你的站点属性（如果没有，先添加属性：<https://search.google.com/search-console> → 添加资源）
   - **Settings（设置）→ Users and permissions（用户和权限）→ Add user**
   - 填入服务账号的邮箱（`seo-mcp-bot@your-project.iam.gserviceaccount.com`），权限选 **Full（完整）** 或 **Restricted（受限）** 均可（只读查询用 Restricted 足够）。
   - ⚠️ 权限更新可能需要几小时才生效，属正常现象。

5. **配置并启动**（仅方案 A）
   把下载的 JSON 路径填进 `.env`：

   ```bash
   GOOGLE_SERVICE_ACCOUNT_KEY=/absolute/path/to/your-key.json
   # 可选：设置默认站点，之后调用工具时可以省略 siteUrl
   GSC_DEFAULT_SITE=sc-domain:example.com
   ```

   验证：`bun run dev` 后，用任意 MCP 客户端调用 `gsc_list_sites`，应能看到你的站点属性。

## 接入 Google Analytics 4（GA4）

GA4 工具复用**同一套凭据**（服务账号或 OAuth2），token 会自动带上 `analytics.readonly` scope，不需要额外授权流程。唯一要做的是把凭据加到 GA4 媒体资源的访问列表：

1. **确认你已有 GA4 媒体资源**：<https://analytics.google.com> → 左下角 Admin → 如果没有，先创建（Create property）。
2. **给凭据授权访问**：Admin → **Property access management（媒体资源访问管理）** → 右上角 **+** → Add users：
   - 方案 A（服务账号）：填入服务账号邮箱（`seo-mcp-bot@your-project.iam.gserviceaccount.com`），角色选 **Viewer（查看者）** 即可；
   - 方案 B（OAuth2）：填入你的 Google 账号邮箱（就是授权登录的那个账号，一般本来就有权限）。
3. **配置 `.env`**（可选）：

   ```bash
   # 默认媒体资源，之后调用 GA4 工具时可以省略 property
   GA4_DEFAULT_PROPERTY=properties/123456789
   ```

4. 验证：`bun run dev` 后调用 `ga4_list_properties`，应能看到你的媒体资源（含资源名如 `properties/123456789`）。

> ⚠️ 权限更新可能需要几分钟到几小时才生效。另外 `ga4_run_report` 的数据一般延迟 24–48 小时（与 GA4 界面一致），查最近 1–2 天可能数据不全。

## 配置项

| 环境变量 | 必填 | 说明 |
| --- | --- | --- |
| `GOOGLE_SERVICE_ACCOUNT_KEY` | 方案 A 二选一 | Service Account JSON 文件的路径 |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | 方案 A 二选一 | 直接把 JSON 内容作为字符串（适合不想落盘的环境） |
| `GSC_AUTH` | 否 | `service-account`（默认）/ `oauth2` / `auto`（自动探测） |
| `GOOGLE_CLIENT_ID` | 方案 B 必填 | OAuth Client ID（Desktop app 类型） |
| `GOOGLE_CLIENT_SECRET` | 方案 B 必填 | OAuth Client Secret |
| `GOOGLE_REFRESH_TOKEN` | 方案 B 否 | 预置 refresh token，跳过首次浏览器授权（可从 token 文件获取） |
| `GSC_OAUTH_TOKEN_FILE` | 否 | refresh token 保存位置（默认 `~/.seo-api-mcp/tokens.json`） |
| `GSC_OAUTH_PORT` | 否 | 浏览器授权回调的 loopback 端口（默认 8932） |
| `GSC_DEFAULT_SITE` | 否 | 默认站点属性，如 `sc-domain:example.com`，调用工具时可省略 siteUrl |
| `GSC_API_BASE` | 否 | API 地址覆盖（默认 `https://www.googleapis.com/webmasters/v3`） |
| `GSC_PROXY` | 否 | 出站代理（如 `http://127.0.0.1:7897`）。**中国大陆网络必须配**（Google 直连不通），否则自动回退 `HTTPS_PROXY`/`ALL_PROXY` |
| `GSC_OAUTH_TOKEN_ENDPOINT` | 否 | OAuth token 端点覆盖（测试/代理用，默认 Google 官方） |
| `GA4_DEFAULT_PROPERTY` | 否 | 默认 GA4 媒体资源，如 `properties/123456789`，调用工具时可省略 property |
| `GA4_API_BASE` | 否 | GA4 Data API 地址覆盖（默认 `https://analyticsdata.googleapis.com/v1beta`） |
| `GA4_ADMIN_API_BASE` | 否 | GA4 Admin API 地址覆盖（默认 `https://analyticsadmin.googleapis.com/v1beta`） |
| `GA_SCOPE` | 否 | GA4 读取 scope（默认 `https://www.googleapis.com/auth/analytics.readonly`，自动与 GSC scope 合并进同一个 token） |
| `PORT` | 否 | HTTP 模式端口（默认 8931） |

## 接入 MCP 客户端

### Claude Desktop（`claude_desktop_config.json`）

```json
{
  "mcpServers": {
    "seo-api": {
      "command": "/absolute/path/to/dist/seo-api-mcp",
      "env": {
        "GOOGLE_SERVICE_ACCOUNT_KEY": "/absolute/path/to/your-key.json",
        "GSC_DEFAULT_SITE": "sc-domain:example.com"
      }
    }
  }
}
```

方案 B（OAuth2）时，把 `env` 换成：

```json
"env": {
  "GSC_AUTH": "oauth2",
  "GOOGLE_CLIENT_ID": "xxxx.apps.googleusercontent.com",
  "GOOGLE_CLIENT_SECRET": "GOCSPX-xxxx",
  "GSC_DEFAULT_SITE": "sc-domain:example.com"
}
```

首次启动时终端会打印授权链接（或自动打开浏览器），授权一次后 refresh token 持久化在 `~/.seo-api-mcp/tokens.json`。

### Cursor / 其他支持 stdio 的客户端

`mcp.json`（Cursor）或等价配置：

```json
{
  "mcpServers": {
    "seo-api": {
      "command": "/absolute/path/to/dist/seo-api-mcp",
      "env": {
        "GOOGLE_SERVICE_ACCOUNT_KEY": "/absolute/path/to/your-key.json"
      }
    }
  }
}
```

### HTTP 模式（远程 agent / 多客户端共享）

```bash
./dist/seo-api-mcp --http --port 8931
```

客户端配置 `url: "http://127.0.0.1:8931/mcp"` 即可。协议为 MCP Streamable HTTP。

## 工具详解

### `gsc_search_analytics`（核心）

查询 Search Console 表现数据。参数：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `startDate` / `endDate` | ✅ | `YYYY-MM-DD`，跨度最大 16 个月 |
| `siteUrl` | 视情况 | **任意** `gsc_list_sites` 返回的属性（不限于默认站点）；不传时用 `GSC_DEFAULT_SITE` |
| `dimensions` | 否 | `date` / `query` / `page` / `country` / `device` / `searchAppearance`，最多 6 个 |
| `dimensionFilterGroups` | 否 | 过滤，如"只保留包含 'seo' 的 query"；组间 OR、组内 AND |
| `type` | 否 | `web`（默认）/ `image` / `video` / `discover` / `news` / `googleNews` |
| `aggregationType` | 否 | `AUTO`（默认）/ `BY_PAGE` / `BY_PROPERTY` / `BY_DATE` / `BY_DATE_AND_PROPERTY` |
| `dataState` | 否 | `FINAL`（默认）/ `ALL` |
| `rowLimit` | 否 | 默认 10，最大 25000（全量导出用） |
| `startRow` | 否 | 分页偏移 |

示例（agent 视角的调用）：

```
gsc_search_analytics(
  siteUrl: "sc-domain:example.com",
  startDate: "2025-07-01",
  endDate: "2025-07-31",
  dimensions: ["query", "device"],
  dimensionFilterGroups: [{ filters: [{ dimension: "query", operator: "contains", expression: "seo" }] }],
  rowLimit: 20
)
```

返回：汇总行 + JSON 数组，每行含 `keys`（维度值）、`clicks`、`impressions`、`ctr`、`position`。

### `gsc_url_inspect`

检查单个 URL 在 Google 索引中的状态。参数：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `inspectionUrl` | ✅ | 完整 URL，如 `https://example.com/items/gum/` |
| `siteUrl` | 视情况 | 默认 `GSC_DEFAULT_SITE`；domain 属性下可查域名内任意 URL |

返回：整体判定（PASS/PARTIAL/NEUTRAL/FAIL）、索引状态（如 *Submitted and indexed* / *Discovered - currently not indexed*）、robots.txt 状态、抓取状态、上次抓取时间、Google 选择的规范页、所在 sitemap、富结果。

⚠️ 注意：这是**只读状态检查**，不会触发抓取或收录。UI 里的 "Request Indexing" 按钮没有公开 API 对应物（Indexing API 仅限招聘/直播类内容，滥用有封禁风险）。

### `ga4_run_report`（GA4 核心）

查询 Google Analytics 4 数据。参数：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `property` | 视情况 | GA4 媒体资源，`properties/123456789` 或裸 id `123456789`；不传时用 `GA4_DEFAULT_PROPERTY` |
| `startDate` / `endDate` | ✅ | `YYYY-MM-DD`，或相对日期如 `30daysAgo` / `yesterday` / `today` |
| `dimensions` | 否 | 最多 9 个，如 `date`、`sessionDefaultChannelGroup`、`country`、`deviceCategory`、`pagePath`、`sourceMedium`、`landingPage`（完整列表见 `ga4_get_metadata`） |
| `metrics` | ✅ | 至少 1 个，如 `sessions`、`totalUsers`、`activeUsers`、`screenPageViews`、`engagementRate`、`conversions`、`totalRevenue`；支持 `{name, expression}` 计算指标 |
| `dimensionFilter` / `metricFilter` | 否 | 简化过滤条件 `{fieldName, operator, value}`，自动转换为 GA4 FilterExpression；多条条件之间 AND |
| `orderBys` | 否 | 排序，如 `[{fieldName: "sessions", desc: true}]`（取 top 页面） |
| `limit` | 否 | 默认 10，最大 250000（全量导出用） |
| `offset` | 否 | 分页偏移 |
| `keepEmptyRows` | 否 | 是否保留指标全为 0 的行 |

过滤条件的 `operator` 支持：`equals` / `notEquals` / `contains` / `notContains` / `inList`（逗号分隔值）/ `notInList` / `between`（配 `valueTo`）/ `isNull`。

示例（agent 视角的调用）：

```
ga4_run_report(
  property: "properties/123456789",
  startDate: "30daysAgo",
  endDate: "yesterday",
  dimensions: ["sessionDefaultChannelGroup"],
  metrics: ["sessions", "totalUsers", "engagementRate"],
  orderBys: [{ fieldName: "sessions", desc: true }],
  limit: 20
)
```

返回：汇总行（totals）+ 每行一个对象（维度名/指标名为 key，值为字符串，按需转数字）。

### `ga4_list_properties`

列出凭据能访问的所有 GA4 账号与媒体资源（含资源名 `properties/xxxx`、显示名、类型）。没有参数。返回的资源名直接作为 `ga4_run_report` / `ga4_get_metadata` 的 `property` 传入。

### `ga4_get_metadata`

查看某个媒体资源可用的**维度/指标**列表（`apiName`、`uiName`、`category`），可选参数：

| 参数 | 说明 |
| --- | --- |
| `property` | 同 `ga4_run_report` |
| `kind` | `dimensions` / `metrics` / `all`（默认 all） |
| `category` | 按分类过滤，如 `Web`、`Traffic source`、`Ecommerce` |

agent 在写 `ga4_run_report` 之前可以先调它确认维度/指标名，避免拼写错误。

## 开发

```bash
bun run typecheck  # TypeScript 类型检查
bun test           # 单元测试（mock 网络）+ stdio 端到端测试
bun run build      # 编译单文件二进制
```

## 项目结构

```
src/
  index.ts          # 入口：参数解析、配置加载、认证选择、启动
  config.ts         # 环境变量 → 配置（两种认证模式 + GA4 设置）
  auth.ts           # 方案 A：Service Account JWT；方案 B：OAuth2 用户授权（loopback 回调 + refresh token 持久化）
  searchconsole.ts  # Search Console API v3 客户端 + URL Inspection v1（sites / searchAnalytics / sitemaps / inspect）
  analytics.ts      # Google Analytics Data API v1beta 客户端（accountSummaries / runReport / metadata）
  tools.ts          # Search Console MCP 工具定义（zod schema + handler + 结果格式化）
  analyticsTools.ts # GA4 MCP 工具定义（ga4_list_properties / ga4_run_report / ga4_get_metadata）
  server.ts         # McpServer 组装
  transport.ts      # stdio / streamable HTTP 两种传输
tests/
  auth.test.ts      # Service Account 认证单测
  oauth2.test.ts    # OAuth2 认证单测（refresh token 交换/持久化/失效处理）
  searchconsole.test.ts  # Search Console 客户端单测
  analytics.test.ts # GA4 客户端单测
  e2e.test.ts       # 真实进程 + mock Google API 的端到端测试（SA 和 OAuth2 两种模式）
```
