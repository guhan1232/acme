# ACME 聚合网关

用一个域名提供多个 ACME CA 的目录。`/directory` 选择 `config.json` 中的 `default_ca`，`/acme/<名称>/directory` 固定 CA，`/providers` 返回可用地址。

| 名称 | CA |
| --- | --- |
| `le-staging` | Let’s Encrypt 测试环境（默认） |
| `le` | Let’s Encrypt 正式环境 |
| `zerossl` | ZeroSSL |
| `google` | Google Trust Services |
| `litessl` | LiteSSL（TrustAsia） |
| `actalis` | Actalis（支持单域名 90 天 DV） |

添加 CA 时，在 `providers` 中填写名称和 HTTPS 目录 URL，重启服务即可。客户端续期时应使用原来的 CA 入口。切换签发 CA 时应为对应 CA 注册账户，按该 CA 的要求在客户端提供 EAB 凭据。

LiteSSL 的网关入口是 `/acme/litessl/directory`。首次注册账户时，在 FreeSSL「证书自动化 → ACME 账户管理」获取 EAB KID 和 HMAC Key，再将它们填入 ACME 客户端。

Actalis 的网关入口是 `/acme/actalis/directory`。在 Actalis 客户区打开「Manage with ACME → ACME Credentials」，取对应证书方案的 Key ID 和 HMAC Key。

LiteSSL 和 Actalis 的 EAB 凭据分别在客户端注册对应 CA 的账户时填写。以 Certbot 为例，在权限受限的客户端配置文件中填入对应的一组凭据。将地址换成你的网关域名和所选 CA 的目录，使用 Actalis 时将 `litessl` 改为 `actalis`。

```ini
server = https://acme.example.com/acme/litessl/directory
eab-kid = YOUR_EAB_KID
eab-hmac-key = YOUR_EAB_HMAC_KEY
```

注册时执行 `certbot register --config /path/to/ca-eab.ini --email you@example.com --agree-tos`。注册后使用同一个目录地址申请和续期证书。

服务原样返回 CA 的 directory JSON，其中账户、nonce、订单等 URL 仍指向各自 CA。只配置 directory 地址时，后续 ACME 请求会由客户端直接访问 CA。

如需让 ACME 客户端的注册、nonce、订单创建与轮询、签发和撤销请求都经过服务器节点，在客户端设置 `HTTPS_PROXY`。CONNECT 将这些 HTTPS 请求经服务器转发给 CA，保留客户端到 CA 的 TLS 会话，CA 响应沿同一连接返回。EAB 账户注册请求也由该通道传输。

HTTP-01、DNS-01 等域名控制验证由 CA 按挑战方式访问域名或 DNS 服务，不经过 ACME 客户端的 HTTPS 代理。

## 本地启动

需要 Go 1.22 或更高版本，无第三方依赖。在项目目录中执行：

```powershell
go test ./...
go build -trimpath -o acme-relay.exe .
.\acme-relay.exe -config .\config.json
```

在另一个终端检查：

```powershell
curl.exe -i http://127.0.0.1:8080/healthz
curl.exe -fsS http://127.0.0.1:8080/providers
curl.exe -fsS http://127.0.0.1:8080/directory
```

## HTTPS 部署

准备域名和对应的 PEM 证书链及私钥，配置 DNS 和入站 TCP 443。可用 Go 的 TLS 监听直接提供服务：

```powershell
.\acme-relay.exe -config .\config.json -listen ':443' -tls-cert .\fullchain.pem -tls-key .\privkey.pem
```

Linux 构建执行 `go build -trimpath -o acme-relay .`，启动执行 `./acme-relay -config config.json -listen :443 -tls-cert fullchain.pem -tls-key privkey.pem`。

客户端将目录设为 `https://acme.example.com/directory`。固定使用正式 Let’s Encrypt 时设为 `https://acme.example.com/acme/le/directory`，并将示例域名替换为部署域名。CA 要求的账户及验证参数仍由客户端提供。

## 通过网关中转签发流量

默认只转发目录。在服务端启动前设置 `ACME_PROXY_PASSWORD` 可启用 CONNECT，用户名为 `acme`，目标限制为 CA 目录主机和 `extra_targets` 中的 `主机:443`。如果 CA 的账户、签发或续期信息接口使用另一个主机，将它加入 `extra_targets`。

对外开启 CONNECT 时使用程序自带的 HTTPS 监听。在 ACME 客户端所在机器设置 `HTTPS_PROXY=https://acme:<URL 编码后的代理密码>@acme.example.com:443`，将示例域名和密码换成实际值，再配置 LiteSSL 或 Actalis 的网关目录。上游 TLS 在客户端与 CA 之间建立，服务器转发 TLS 数据并将 CA 响应返回客户端。

## Cloudflare Workers 和 Pages

Worker 统一入口为 `https://acme.hanyuxin.cv`。备用 Workers 地址为 `https://acme-relay-worker.3310169446.workers.dev`，Pages 地址为 `https://acme-relay-pages.pages.dev`。

`cloudflare` 目录提供 Workers 和 Pages 两种部署入口，共用 CA 目录和受认证的 HTTP 转发实现。目录地址返回 CA 原始 JSON，账户、nonce、订单等端点继续使用 CA 的原始 HTTPS URL。Go 客户端适配器将这些请求发给 Cloudflare 边缘，再由边缘访问 CA 并返回 CA 的状态码、正文及 ACME 响应头。

部署前需要 Node.js。在项目目录执行：

```powershell
cd cloudflare
npm install
```

登录 Cloudflare 后，可以确认当前账号：

```powershell
npx wrangler login
npx wrangler whoami
```

部署 Workers 并设置转发密钥：

```powershell
npm run deploy:worker
npx wrangler secret put RELAY_TOKEN --config wrangler.worker.jsonc
```

部署 Pages 前，使用 Wrangler 登录 Cloudflare 并创建 Pages 项目：

```powershell
npx wrangler pages project create acme-relay-pages --production-branch main --force
npm run deploy:pages
npx wrangler pages secret put RELAY_TOKEN --project-name acme-relay-pages
```

为部署绑定自定义域名后，Workers 在项目设置中配置环境变量，Pages 在项目的 Settings → Variables and Secrets 中配置。`RELAY_TOKEN` 必须设为 Secret。只有 CA 另有 ACME API 主机时才配置 `EXTRA_CA_ORIGINS`，值为逗号分隔的 HTTPS origin，例如 `https://api.example-ca.com`。

Pages 目录和 HTTP 转发端点都运行在 Cloudflare 上，不需要部署 Go 服务。Go 程序使用 `cloudflare.Transport` 时，把目录 URL 指向 Pages 地址，并将适配器交给 ACME 客户端使用的 `http.Client`。`AllowedOrigins` 需要按所选 CA 的目录响应配置：

```go
relay := &cloudflare.Transport{
    RelayURL: os.Getenv("ACME_RELAY_URL"),
    Token:    os.Getenv("ACME_RELAY_TOKEN"),
    AllowedOrigins: []string{
        "https://acme.litessl.com",
    },
}
httpClient := &http.Client{Transport: relay}
directoryURL := os.Getenv("ACME_RELAY_URL") + "/acme/litessl/directory"
```

适配器包路径为 `acme-relay/cloudflare/client`，可在 Go 源码中用 `cloudflare` 名称导入。ACME 库需支持注入自定义 `http.Client` 或 `http.RoundTripper`，并使用原始 CA URL 生成 JWS 签名。只支持 `HTTPS_PROXY` 的 Certbot 等客户端不能直接使用 Cloudflare HTTP 转发端点，可继续使用上面的 Go CONNECT 网关。LiteSSL 和 Actalis 的 EAB 凭据只在客户端注册账户时配置，不要写入 Workers/Pages 代码或环境变量。

Workers 入口还包含 Spectrum TCP `connect()` 处理器，可让兼容的 ACME 客户端继续使用标准 HTTPS 代理。部署 Worker 后，在 Cloudflare Dashboard 的 Spectrum 中创建 TCP Worker-origin 应用，将应用绑定到该 Worker。要使用 `HTTPS_PROXY=https://acme:<URL 编码后的转发密钥>@proxy.example.com:443`，Spectrum 必须启用 TLS edge termination，并让代理域名使用可供该功能使用的证书。Spectrum 关闭 TLS termination 时，CONNECT 代理认证信息会以明文到达边缘，不要用该方式承载代理密码。Spectrum 没有开启 TLS termination 时，请使用上面的 HTTP 转发适配器。Spectrum Worker-origin 目前为 Public Beta，且受账户套餐、区域和应用数量限制。

Workers 的 HTTP 目录地址和 Spectrum TCP 代理可以使用不同域名。目录仍设为 `https://<Worker 域名>/acme/litessl/directory`，Spectrum 代理单独设为 `proxy.example.com:443`。Pages 仅提供 HTTP 转发，需要 ACME 客户端支持自定义 Go transport。

HTTP-01、DNS-01 等域名验证仍由 CA 直接访问挑战地址或 DNS 记录。Workers/Pages 转发 ACME API 请求，不代理 CA 对申请域名的验证访问。
