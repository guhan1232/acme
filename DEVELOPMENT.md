# ACME 网关开发与签发流程

本文说明本仓库的 Go 网关、Cloudflare Worker/Pages、ACME 客户端转发适配器，以及在产品「SSL 证书」页面使用 Google Trust Services 签发证书的完整流程。

## 1. 架构与请求流程

本项目提供 CA 独立目录地址，例如：

| CA | 目录地址 |
| --- | --- |
| Google Trust Services | `https://acme.hanyuxin.cv/google` |
| Let’s Encrypt 正式环境 | `https://acme.hanyuxin.cv/le` |
| Let’s Encrypt 测试环境 | `https://acme.hanyuxin.cv/le-staging` |
| ZeroSSL | `https://acme.hanyuxin.cv/zerossl` |
| LiteSSL | `https://acme.hanyuxin.cv/litessl` |
| Actalis | `https://acme.hanyuxin.cv/actalis` |

`GET /providers` 可查询当前部署公布的 CA 列表。旧式 `/acme/<CA>/directory` 路径仍保留兼容。各目录返回 CA 自己的 ACME URL；账户、nonce、订单和授权地址因此仍是 CA 的域名。

签发请求的顺序如下：

1. 签发端从产品「SSL 证书」页面取得目录地址、该 CA 的 EAB 凭据和网关令牌。
2. ACME 客户端 GET 网关目录，例如 `/google`，取得 Google 的 ACME directory JSON。
3. 客户端按该 JSON 请求 CA 的 nonce、注册账户、创建订单和轮询授权。应用后端必须通过本仓库的 Cloudflare HTTP transport，将这些请求发到 Worker 的 `/relay`；transport 保留 ACME 请求原本指向 CA 的 URL，让 JWS 签名与目标地址一致。
4. Worker 用 `RELAY_TOKEN` 验证请求，检查目标 CA 是否允许，再向 CA 转发 HTTP 方法、正文及 ACME 所需响应头。
5. CA 仍会直接访问申请域名或 DNS 记录完成 HTTP-01、DNS-01 等域名控制验证。ACME API 经网关转发不代表域名挑战也由网关代办。

只把目录地址改为网关地址不够：directory JSON 内的绝对 URL 会使后续请求直连 CA。如果日志仍显示签发端在解析或连接 `dv.acme-v02.api.pki.goog` 时超时，检查应用是否对整个 ACME `http.Client` 使用了 `cloudflare.Transport`，不能只验证 `/google` 能否打开。

## 2. 仓库模块

| 路径 | 用途 |
| --- | --- |
| `main.go`、`config.json` | 独立 Go 目录网关；支持 HTTPS 和受限的 CONNECT 代理 |
| `cloudflare/src/handler.js` | CA 目录、`/relay` 认证及目标源限制 |
| `cloudflare/src/worker.js` | Cloudflare Worker HTTP 处理及 TCP `connect()` 代理入口 |
| `cloudflare/src/pages.js` | Cloudflare Pages HTTP 处理入口 |
| `cloudflare/client/transport.go` | Go `http.RoundTripper`，把 CA 后续 ACME 请求转成受认证的 `/relay` 请求 |
| `main_test.go`、`cloudflare/src/handler.test.mjs`、`cloudflare/client/transport_test.go` | Go 和 Worker 相关测试 |

产品 SSL 证书页面的 UI 和其存储实现不在本仓库中。产品端应将页面提交的网关令牌安全地交给签发流程，并将 Google EAB 仅用于 Google ACME 账户注册。

## 3. 本地开发与检查

### Go 网关和 transport

需要 Go 1.22 或更高版本。在仓库根目录执行：

```powershell
go test ./...
go build -trimpath -o acme-relay.exe .
```

运行本地目录网关：

```powershell
.\acme-relay.exe -config .\config.json
```

默认监听 `127.0.0.1:8080`。另开终端检查：

```powershell
curl.exe -i http://127.0.0.1:8080/healthz
curl.exe -fsS http://127.0.0.1:8080/providers
curl.exe -fsS http://127.0.0.1:8080/google
```

本地配置通过 `config.json` 的 `providers` 增删 CA，并确认 `default_ca` 指向有效名称。CONNECT 代理只允许目录中配置的 CA 主机和 `extra_targets` 中列出的 `host:443`。

### Cloudflare Worker 和 Pages

需要 Node.js 和 npm。在 `cloudflare` 目录执行：

```powershell
npm ci
npm test
npm run build:pages
```

本地调试入口：

```powershell
npm run dev:worker
npm run dev:pages
```

本地测试 Worker relay 时，可以使用被仓库 `.gitignore` 忽略的 `cloudflare/.dev.vars` 提供测试用 `RELAY_TOKEN`。不要把生产令牌或 EAB 凭据提交到仓库。

## 4. Cloudflare Worker 部署

生产 Worker 配置位于 `cloudflare/wrangler.worker.jsonc`，Worker 名称为 `acme-relay-worker`，自定义域名为 `acme.hanyuxin.cv`。Pages 是另一个可选部署目标，使用 `cloudflare/wrangler.jsonc` 和独立项目 `acme-relay-pages`。

先登录并确认 Cloudflare 账号及项目目录：

```powershell
cd cloudflare
npx wrangler login
npx wrangler whoami
```

部署 Worker 代码：

```powershell
npm run deploy:worker
```

在提示中设置 Worker Secret。Secret 名称必须为 `RELAY_TOKEN`，其值必须与产品「SSL 证书」页面里填写的网关令牌完全一致：

```powershell
npx wrangler secret put RELAY_TOKEN --config wrangler.worker.jsonc
```

Cloudflare 端的 `RELAY_TOKEN` 是 Worker 用来验证入站 relay 请求的 Secret；签发时使用的同一令牌在产品页面的「网关令牌」栏填写。轮换令牌时，Worker 和产品页面必须同步更新；旧值会立即无法通过认证。Google EAB KeyID/HMAC 与网关令牌用途不同，不要设置成 Worker Secret。

Pages 仅在需要部署备用 HTTP relay 时使用。先在 Cloudflare 创建项目，再部署 Pages 和设置同名 Secret：

```powershell
npx wrangler pages project create acme-relay-pages --production-branch main
npm run deploy:pages
npx wrangler pages secret put RELAY_TOKEN --project-name acme-relay-pages
```

部署后做不含秘密的连通性检查：

```powershell
curl.exe -i https://acme.hanyuxin.cv/healthz
curl.exe -fsS https://acme.hanyuxin.cv/providers
curl.exe -i https://acme.hanyuxin.cv/google
```

预期 `/healthz` 为 204、`/providers` 与 `/google` 为 200。目录可访问仅代表目录请求成功，不代表签发端的认证 relay 和 CA nonce 请求已经成功；最终还需从 SSL 证书页面完成 ACME 账户注册及域名挑战。

## 5. Google EAB 和 SSL 页面签发

Google EAB 包含两个值：`keyId`（EAB KeyID）与 `b64MacKey`（EAB HMAC Key）。它们来自 Google Cloud 项目，不是 Cloudflare 令牌。创建生产 EAB 前，在 Google Cloud CLI 或 Cloud Shell 选中目标项目，并确保账号有 `roles/publicca.externalAccountKeyCreator` 权限及启用 Public CA API 的权限：

```bash
gcloud config set project PROJECT_ID
gcloud services enable publicca.googleapis.com
gcloud publicca external-account-keys create
```

从命令输出中分别复制 `keyId` 和 `b64MacKey`。每个 EAB 只能注册一个 ACME 账户，须在生成后 7 天内使用；若需要另一个 Google ACME 账户，应为该账户单独创建 EAB。参考：[Google Public CA 官方教程](https://docs.cloud.google.com/certificate-manager/docs/public-ca-tutorial) 与 [gcloud EAB 创建命令](https://docs.cloud.google.com/sdk/gcloud/reference/publicca/external-account-keys/create)。

在产品「SSL 证书」页面填写并提交：

| 页面字段 | 填写内容 |
| --- | --- |
| ACME 目录 | `https://acme.hanyuxin.cv/google` |
| EAB KeyID | Google 输出的 `keyId` |
| EAB HMAC Key | Google 输出的 `b64MacKey` 原值 |
| 网关令牌 | Cloudflare Worker `RELAY_TOKEN` 当前值 |

HMAC 字段要粘贴 `b64MacKey` 的值本身，不要包含字段名、引号、空格、换行、`base64:` 前缀或 UI 脱敏星号，也不要转成十六进制或再做一次 Base64 编码。Google 文档说明其 HMAC 值采用 Base64 URL 编码。

提交后，先确认 ACME 账户注册成功，再完成页面要求的 HTTP-01 或 DNS-01 验证。续期时沿用原 CA 和 ACME 账户；更换 CA 或账户时，需按新 CA 的要求重新提供 EAB。

## 6. 常见错误定位

| 错误/现象 | 检查项 |
| --- | --- |
| `get directory at ... timeout awaiting response headers` | 网关目录请求等待 CA 上游响应超过了签发端 HTTP 客户端超时（常见于 Actalis 短暂变慢）。Worker 会立即返回缓存的目录并在后台刷新；若仍超时，检查签发端到 Cloudflare 边缘的网络。 |
| HMAC `illegal base64 data at input byte 0` | SSL 页面 HMAC 栏是否误填了 KeyID、字段名、引号、`base64:` 前缀、掩码内容或经过再次编码的值；应重新复制 Google 输出的 `b64MacKey`。 |
| `ACME_RELAY_TOKEN 未配置` | 在 SSL 证书签发页填写「网关令牌」并保存后重试；确认签发流程从该页面保存配置读取令牌。不要把 Google EAB 当作网关令牌。 |
| relay 返回 401 | 产品页面所存令牌与 Cloudflare Worker Secret `RELAY_TOKEN` 不一致，或 Secret 尚未设置。 |
| relay 返回 403 | 请求目标 CA origin 不在 Worker 允许列表；检查 `cloudflare/src/handler.js` 的 CA provider 和 origin 限制。 |
| `/google` 正常但 nonce、账户或订单请求直连 CA 超时，或 DNS 报 `no such host`（如 `lookup acme-api.actalis.com ... no such host`） | 签发 transport 没有代理整个 ACME HTTP 客户端；目录 GET 成功不等于后续 ACME 请求经过 relay。将 `cloudflare.Transport` 设为 lego `Config.HTTPClient` 的 Transport，`AllowedOrigins` 按所选 CA 填（Actalis 为 `https://acme-api.actalis.com`）。lego 的 nonce HEAD 走同一 Doer，会自动经过该 Transport。 |
| ACME API 成功但域名验证失败 | 单独检查域名 DNS、HTTP-01 的公网 80 端口或 DNS-01 的 DNS API 权限；这些挑战由 CA 对申请域名直接验证。 |

## 7. CNB 自动测试与发版

产品发版按现有 CNB 自动测试、自动发版流程进行：完成代码和本地检查后，将提交推送到 CNB 配置监听的仓库及分支，由 CNB 执行流水线并生成发布结果。不要手工指定产品版本号或在本地代替 CNB 发布。

本仓库当前没有提交 CNB 流水线配置文件；具体监听分支、自动测试步骤和发版触发条件以 CNB 项目配置为准。Cloudflare Worker 是独立服务，使用本章 Wrangler 命令部署；它不等同于产品仓库的 CNB 发版，也不应因此手工创建产品版本。
