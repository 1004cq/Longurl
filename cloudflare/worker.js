// eeee-longurl-worker
// Worker for https://e.eeeeeeeeeeeeee.ee
// Routes:
//   /api/create    -> POST {target, length} -> {success, target, length, url}
//   /api/list      -> GET (Bearer ADMIN_TOKEN) -> {items: [{length, url}]}
//   /api/delete    -> POST {length} (Bearer ADMIN_TOKEN) -> {ok, length}
//   /e{1,512}      -> GET 302 redirect to the stored target URL
// KV binding: LINKS (e-paths store the raw target URL; rate-limit counters
// live under the "rl:" prefix and are never returned by /api/list).
// Text vars: BASE_URL, CORS_ORIGIN, ADMIN_TOKEN (admin only).

const MIN_LENGTH = 10;
const MAX_LENGTH = 200;
const MAX_KEY_LENGTH = 512;
const REDIRECT_CACHE_TTL = 300;
const MAX_CREATE_ATTEMPTS = 4;
const MAX_BODY_BYTES = 16 * 1024;

// Anti-abuse: at most 10 create attempts per IP per rolling hour. Only 503
// e-path slots exist (lengths 10-512, one link per length), so without a
// limit the whole namespace can be drained in minutes.
const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT_PREFIX = "rl:";
const RATE_LIMIT_TTL_SECONDS = 3600;

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;

    if (path === "/api/create") return create(request, env);
    if (path === "/api/list") return listLinks(request, env);
    if (path === "/api/delete") return deleteLink(request, env);
    if (/^\/e{1,512}$/.test(path)) return redirect(request, env, path.slice(1));

    return new Response("Not found", { status: 404 });
  },
};

async function redirect(request, env, ePath) {
  // Keep this hot path intentionally small: no logging, JSON parsing, or
  // target validation. KV stores only already-validated http(s) URLs.
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }
  const target = await env.LINKS.get(ePath, { cacheTtl: REDIRECT_CACHE_TTL });
  if (target === null) {
    return new Response("Not found", {
      status: 404,
      headers: { "Cache-Control": "public, max-age=30" },
    });
  }

  return new Response(null, {
    status: 302,
    headers: {
      Location: target,
      "Cache-Control": `public, max-age=${REDIRECT_CACHE_TTL}`,
      "CDN-Cache-Control": `public, max-age=${REDIRECT_CACHE_TTL}`,
    },
  });
}

function clientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim();
  const forwarded = request.headers.get("X-Forwarded-For");
  if (forwarded) return forwarded.split(",")[0].trim();
  return "unknown";
}

// Rolling-window counter kept as a JSON array of epoch-ms timestamps under
// "rl:<ip>". Entries older than one hour are pruned on every check, so the
// stored list never grows past RATE_LIMIT_MAX + 1 entries.
async function checkCreateRateLimit(env, ip) {
  const key = RATE_LIMIT_PREFIX + ip;
  const now = Date.now();
  let stamps = [];
  try {
    const raw = await env.LINKS.get(key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) stamps = parsed;
    }
  } catch {
    stamps = [];
  }
  stamps = stamps.filter((t) => typeof t === "number" && now - t < RATE_LIMIT_WINDOW_MS);
  if (stamps.length >= RATE_LIMIT_MAX) {
    const retryAfter = Math.max(1, Math.ceil((stamps[0] + RATE_LIMIT_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfter };
  }
  stamps.push(now);
  await env.LINKS.put(key, JSON.stringify(stamps), { expirationTtl: RATE_LIMIT_TTL_SECONDS });
  return { allowed: true, retryAfter: 0 };
}

async function create(request, env) {
  const cors = corsHeaders(env);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);

  const limit = await checkCreateRateLimit(env, clientIp(request));
  if (!limit.allowed) {
    return json({ error: "Too many requests. Try again later." }, 429, {
      ...cors,
      "Retry-After": String(limit.retryAfter),
    });
  }

  let body;
  try {
    const contentLength = Number(request.headers.get("content-length") || 0);
    if (contentLength > MAX_BODY_BYTES) return json({ error: "Request body is too large" }, 413, cors);
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
      return json({ error: "Request body is too large" }, 413, cors);
    }
    body = JSON.parse(raw);
  } catch {
    return json({ error: "Request body must be valid JSON" }, 400, cors);
  }

  const target = validTarget(body?.target);
  const length = Number(body?.length);
  if (!target.ok) return json({ error: target.error }, 400, cors);
  if (!Number.isInteger(length) || length < MIN_LENGTH || length > MAX_LENGTH) {
    return json({ error: `length must be an integer from ${MIN_LENGTH} to ${MAX_LENGTH}` }, 400, cors);
  }

  // Probe the requested length first, then use a few random longer lengths.
  // This avoids a slow serial scan when popular lengths are already occupied.
  const attempted = new Set();
  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
    const n = attempt === 0 ? length : randomLongerLength(length + 1, MAX_KEY_LENGTH, attempted);
    if (n === null) break;
    attempted.add(n);
    const ePath = "e".repeat(n);
    const existing = await env.LINKS.get(ePath);
    if (existing !== null) continue;

    await env.LINKS.put(ePath, target.value);
    const base = (env.BASE_URL || new URL(request.url).origin).replace(/\/$/, "");
    return json({ success: true, target: target.value, length: n, url: `${base}/${ePath}` }, 201, cors);
  }

  return json({ error: "No free e-path is available" }, 409, cors);
}

function isAdmin(request, env) {
  const token = (env.ADMIN_TOKEN || "").trim();
  if (!token) return false;
  const auth = request.headers.get("Authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1] === token : false;
}

async function listLinks(request, env) {
  const cors = corsHeaders(env);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, cors);
  if (!isAdmin(request, env)) return json({ error: "Unauthorized" }, 401, cors);

  const items = [];
  let cursor;
  do {
    const page = await env.LINKS.list({ cursor });
    for (const k of page.keys) {
      // Only e-paths are links; skip rate-limit counters ("rl:...") and
      // anything else that may share the namespace.
      if (!/^e{10,512}$/.test(k.name)) continue;
      const target = await env.LINKS.get(k.name);
      if (target === null) continue;
      items.push({ length: k.name.length, url: target });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  items.sort((a, b) => a.length - b.length);
  return json({ items }, 200, cors);
}

async function deleteLink(request, env) {
  const cors = corsHeaders(env);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);
  if (!isAdmin(request, env)) return json({ error: "Unauthorized" }, 401, cors);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Request body must be valid JSON" }, 400, cors);
  }
  const length = Number(body?.length);
  if (!Number.isInteger(length) || length < MIN_LENGTH || length > MAX_KEY_LENGTH) {
    return json({ error: `length must be an integer from ${MIN_LENGTH} to ${MAX_KEY_LENGTH}` }, 400, cors);
  }
  const ePath = "e".repeat(length);
  const existing = await env.LINKS.get(ePath);
  if (existing === null) return json({ error: "Not found" }, 404, cors);
  await env.LINKS.delete(ePath);
  return json({ ok: true, length }, 200, cors);
}

function randomLongerLength(min, max, attempted) {
  if (min > max) return null;
  for (let i = 0; i < 8; i += 1) {
    const bytes = new Uint32Array(1);
    crypto.getRandomValues(bytes);
    const candidate = min + (bytes[0] % (max - min + 1));
    if (!attempted.has(candidate)) return candidate;
  }
  return null;
}

function validTarget(input) {
  if (typeof input !== "string" || input.trim().length === 0 || input.length > 2048) {
    return { ok: false, error: "target must be a URL no longer than 2048 characters" };
  }
  const value = input.trim();
  if (!/^https?:\/\//i.test(value)) {
    return { ok: false, error: "target must start with http:// or https://" };
  }
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) {
      return { ok: false, error: "target must be a valid HTTP or HTTPS URL" };
    }
    if (url.username || url.password) {
      return { ok: false, error: "target must not contain embedded credentials" };
    }
    return { ok: true, value };
  } catch {
    return { ok: false, error: "target must be a valid HTTP or HTTPS URL" };
  }
}

function corsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": (env.CORS_ORIGIN || "*").trim(),
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(value, status = 200, extra = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extra,
    },
  });
}
