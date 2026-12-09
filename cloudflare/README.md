# EEEE：Cloudflare Workers + KV + Pages

本目录是一个独立的无服务器版本。它不会修改仓库原有的 Go、MySQL 或前端项目。Worker 负责创建链接和 302 跳转，Workers KV 保存 `eeee...` 到目标 URL 的映射，Pages 提供静态生成页面。

## 文件

```text
cloudflare/
├── worker.js
├── wrangler.toml
├── README.md
└── pages/
    ├── index.html
    ├── admin.html
    └── assets/
        ├── app.js
        ├── app.css
        ├── admin.css
        ├── qr.css
        ├── scene.js
        └── slider.css
        └── vendor/
            ├── vue.global.prod.js
            ├── three.min.js
            └── qrcode.min.js
```

Pages 页面复用了仓库 `public/` 中的完整 EEEE 前端，包括 Vue 3、Three.js 背景动画、中英文切换、粘贴清洗、长度滑块、二维码、复制和打开链接等交互。Cloudflare 版本的 `pages/assets/app.js` 将原来的 `FormData` 提交改为 JSON：

```json
{"target":"https://example.com","length":20}
```

请求发送到同源的 `/api/create`，因此 Pages 与 Worker 应按同一域名的路由方式部署。

首页依赖已固定为 Pages 本地文件，不再依赖第三方 CDN。管理员页面位于 `/admin.html`，需要在 Cloudflare Worker 环境变量中配置 `ADMIN_TOKEN` 后使用。该令牌只通过 `Authorization: Bearer <ADMIN_TOKEN>` 访问管理接口，未配置令牌时接口保持关闭。

## 部署 Worker

先安装 Wrangler 并登录：

```bash
npm install -g wrangler
wrangler login
```

创建 KV Namespace：

```bash
cd cloudflare
wrangler kv namespace create LINKS
```

把输出的 namespace ID 填入 `wrangler.toml`：

```toml
[[kv_namespaces]]
binding = "LINKS"
id = "你的 KV_NAMESPACE_ID"
```

同时修改：

```toml
BASE_URL = "https://yourdomain.com"
```

部署 Worker：

```bash
cd cloudflare
wrangler deploy
```

## Worker 路由

推荐让 Pages 处理根路径，让 Worker 只接管 API 和 e 路径。在 Cloudflare Dashboard 的 Worker 路由中添加：

```text
yourdomain.com/api/*
yourdomain.com/e*
```

两条路由都指向 `eeee-longurl-worker`。这样：

- `https://yourdomain.com/` 由 Pages 提供；
- `https://yourdomain.com/api/create` 由 Worker 处理；
- `https://yourdomain.com/eeeeeeeeeeee` 由 Worker 处理。

如果 Worker 使用独立域名，请把 `pages/index.html` 里的配置改成：

```js
window.EEEE_CONFIG = {
  apiBase: "https://eeee-longurl-worker.<account>.workers.dev"
};
```

并将 `CORS_ORIGIN` 设置为 Pages 的实际来源，例如：

```toml
CORS_ORIGIN = "https://eeee.pages.dev"
```

## 部署 Pages

Pages 是纯静态文件，无需构建：

```bash
cd cloudflare/pages
wrangler pages project create eeee-pages
wrangler pages deploy . --project-name eeee-pages
```

或者在 Cloudflare Pages 控制台连接本仓库：

```text
Root directory: cloudflare/pages
Build command: 留空
Build output directory: .
```

## API

创建链接：

```bash
curl -X POST https://yourdomain.com/api/create \
  -H 'content-type: application/json' \
  -d '{"target":"https://example.com","length":20}'
```

响应示例：

```json
{
  "success": true,
  "target": "https://example.com",
  "length": 20,
  "url": "https://yourdomain.com/eeeeeeeeeeeeeeeeeeee"
}
```

检查跳转：

```bash
curl -I https://yourdomain.com/eeeeeeeeeeeeeeeeeeee
```

## 限流和管理

创建接口按调用方 IP 做滚动窗口限流：每个 IP 每小时最多 10 次创建尝试，超出后返回 429 和 `Retry-After`。限流计数使用 KV 中的 `rl:<ip>` 键，带有一小时自动过期时间，不会占用 e 路径。

管理接口默认关闭。需要管理功能时，在 Worker 的 Variables 中设置 `ADMIN_TOKEN`，不要把令牌写入 `wrangler.toml` 或提交到 Git。设置后可以使用：

```bash
curl https://e.eeeeeeeeeeeeee.ee/api/list \
  -H "Authorization: Bearer <ADMIN_TOKEN>"

curl -X POST https://e.eeeeeeeeeeeeee.ee/api/delete \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"length":100}'
```

也可以打开 `https://e.eeeeeeeeeeeeee.ee/admin.html`，输入管理令牌后查看或删除链接。令牌只保存在当前浏览器会话中。

## 性能设计

跳转热路径只做 `/e{1,512}` 匹配、一次：

```js
env.LINKS.get(ePath, { cacheTtl: 300 })
```

然后直接返回 302，并设置 `Cache-Control` 与 `CDN-Cache-Control` 为 300 秒。跳转路径不解析 JSON、不记录日志、不访问 Durable Object、不校验目标 URL，也不执行额外 KV 查询。KV key 直接使用 URL 中的全 e 路径，避免长度转换和二次 key 拼接。

创建接口只在创建阶段校验目标地址。正常情况下先读取用户指定长度的候选 key，再写入一次 KV；发生冲突时不从下一个长度逐个扫描，而是在更长范围内随机选择候选长度，最多尝试 4 个候选，减少冲突时的串行 KV 读取。长度输入限制为 10–200，候选最多扩展到 512 个 e，以符合 KV key 长度限制。

`cacheTtl` 只用于跳转读取，不用于创建冲突检查。这样不会因为缓存的空值让新写入在短时间内看起来不存在。

## 本地开发

```bash
cd cloudflare
wrangler dev
```

Wrangler 会创建本地 KV 开发资源。生产 KV 和本地 KV 默认隔离，避免本地测试污染线上数据。

## 注意事项

Workers KV 没有原子性的 `put-if-absent`。本版本按照“Workers + KV”架构实现了低延迟跳转和低交互创建，但在多个创建请求同时竞争同一个空长度时，理论上仍可能发生写入竞态。如果需要在极高并发下保证全局路径分配绝对唯一，应使用 Durable Object 作为分配器；这会增加创建接口的协调层，但不会影响本 Worker 的跳转热路径。
