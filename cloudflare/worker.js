const MIN_LENGTH = 10;
const MAX_LENGTH = 200;
const MAX_KEY_LENGTH = 512;
const REDIRECT_CACHE_TTL = 60;
const MAX_BODY_BYTES = 16 * 1024;

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;

    if (path === "/api/create") return create(request, env);
    if (/^\/e+$/.test(path)) return redirect(request, env, path.slice(1));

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
  if (ePath.length > MAX_KEY_LENGTH) return new Response("Not found", { status: 404 });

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
    },
  });
}

async function create(request, env) {
  const cors = corsHeaders(env);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);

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

  // A normal create uses one KV read and one write. The loop handles the
  // expected low-contention case without scanning or listing the namespace.
  for (let n = length; n <= MAX_KEY_LENGTH; n += 1) {
    const ePath = "e".repeat(n);
    const existing = await env.LINKS.get(ePath);
    if (existing !== null) continue;

    await env.LINKS.put(ePath, target.value);
    const base = (env.BASE_URL || new URL(request.url).origin).replace(/\/$/, "");
    return json({ success: true, target: target.value, length: n, url: `${base}/${ePath}` }, 201, cors);
  }

  return json({ error: "No free e-path is available" }, 409, cors);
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
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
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
