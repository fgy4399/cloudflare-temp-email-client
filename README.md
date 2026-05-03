# 指定子域名临时邮箱客户端

这是一个给已部署 `cloudflare_temp_email` 使用的小型 Web 客户端：

- 通过 `/admin/new_address` 创建指定子域名邮箱，例如 `project001@team.example.com`
- 使用创建接口返回的 Address JWT 调用 `/api/parsed_mails` 收件
- Admin 密码只放在本项目 Node 后端环境变量里，不暴露到浏览器
- 支持聚合多套 `cloudflare_temp_email` Worker，适合域名分散在不同 Cloudflare 账号的场景

## 前提

你的 `cloudflare_temp_email` Worker 需要已经启用指定子域名匹配：

```toml
ENABLE_CREATE_ADDRESS_SUBDOMAIN_MATCH = true
```

并且 Cloudflare Email Routing / DNS 已经能接收该子域名邮件。这个项目只调用 API，不会自动创建 Cloudflare 侧路由。

如果域名分散在不同 Cloudflare 账号，通常每个账号里需要各自部署一套 `cloudflare_temp_email`，并在对应账号/Zone 里把 Email Routing Catch-all 指到那套 Worker。这个项目作为聚合层，不接管 Cloudflare 邮件路由，只统一调用多套 API。

## 运行

```bash
npm install
cp .env.example .env
npm start
```

编辑 `.env`：

```env
MAIL_BACKENDS='[
  {
    "id": "account-a",
    "label": "Account A",
    "apiBase": "https://worker-a.example.com",
    "adminAuth": "admin-password-a",
    "customAuth": "",
    "domains": ["example.com", "team.example.com"]
  },
  {
    "id": "account-b",
    "label": "Account B",
    "apiBase": "https://worker-b.example.net",
    "adminAuth": "admin-password-b",
    "customAuth": "",
    "domains": ["example.net"]
  }
]'
PORT=3000
APP_ACCESS_TOKEN=change-this-long-random-token
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX=30
WORKER_FETCH_TIMEOUT_MS=15000
```

`domains` 用于自动路由。创建 `foo@dev.team.example.com` 时，如果某个后端配置了 `example.com` 或 `team.example.com`，系统会自动选中该后端。

`APP_ACCESS_TOKEN` 是这个聚合项目自己的访问令牌。页面里要填写同一个令牌后才能创建邮箱或刷新收件箱，避免公网部署时任何人都能借你的 Admin 凭据创建邮箱。请改成一串足够长的随机值。

如果只有一个 Worker，也可以继续使用旧配置：

```env
CLOUDFLARE_TEMP_EMAIL_API_BASE=https://your-worker.example.com
CLOUDFLARE_TEMP_EMAIL_ADMIN_AUTH=your-admin-password
CLOUDFLARE_TEMP_EMAIL_DOMAINS=example.com,team.example.com
CLOUDFLARE_TEMP_EMAIL_CUSTOM_AUTH=
PORT=3000
APP_ACCESS_TOKEN=change-this-long-random-token
```

然后打开：

```text
http://localhost:3000
```

## 使用

1. 在“访问令牌”填 `.env` 里的 `APP_ACCESS_TOKEN` 并保存
2. 在“邮箱名称”填 `project001`
3. 在“子域名”填 `team`，也可以留空
4. 在“域名”下拉框选择 `example.com`
5. 点击“创建邮箱”
6. 如果子域名为空，会创建 `project001@example.com`
7. 如果子域名为 `team`，会创建 `project001@team.example.com`
8. 向返回的邮箱地址发送邮件，再点击“刷新收件箱”

如果某个 Worker 开了站点访问密码，也就是需要 `x-custom-auth`，把它填到该后端的 `customAuth`。
