import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const DEFAULT_TARGET = "https://1win.in";

function getTargetOrigin(): string {
  const raw = process.env.TARGET_SITE_URL?.trim() || DEFAULT_TARGET;
  return raw.replace(/\/+$/, "");
}

const STRIPPED_RESPONSE_HEADERS = new Set([
  "x-frame-options",
  "content-security-policy",
  "content-security-policy-report-only",
  "cross-origin-opener-policy",
  "cross-origin-embedder-policy",
  "referrer-policy",
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

function buildProxyShimScript(targetOrigin: string): string {
  const host = targetOrigin.replace(/^https?:\/\//i, "");
  const targetHosts = JSON.stringify([`https://${host}`, `http://${host}`]);
  return `<script>
(function(){
  var PREFIX = "/api/proxy";
  var TARGET_HOSTS = ${targetHosts};
  var LOCAL_BYPASS = ["/_next/", "/api/proxy", "/api/capture", "/api/health"];

  function isTargetHost(url) {
    for (var i = 0; i < TARGET_HOSTS.length; i++) {
      if (url.indexOf(TARGET_HOSTS[i]) === 0) return true;
    }
    return false;
  }

  function isExternalUrl(url) {
    if (typeof url !== "string") return false;
    var trimmed = url.trim();
    if (!trimmed || trimmed.charAt(0) === "#") return false;
    if (/^(javascript|data|blob|mailto|tel):/i.test(trimmed)) return false;
    if (trimmed.indexOf("//") === 0) {
      return !isTargetHost(window.location.protocol + trimmed) && trimmed.indexOf("//" + window.location.host) !== 0;
    }
    if (new RegExp("^https?://", "i").test(trimmed)) {
      if (trimmed.indexOf(window.location.origin) === 0) return false;
      if (isTargetHost(trimmed)) return false;
      return true;
    }
    return false;
  }

  function rewriteUrl(input) {
    if (typeof input !== "string") return input;
    var trimmed = input.trim();
    if (trimmed.indexOf("//") === 0) {
      var proto = window.location.protocol;
      for (var m = 0; m < TARGET_HOSTS.length; m++) {
        if ((proto + trimmed).indexOf(TARGET_HOSTS[m]) === 0) {
          var protoRest = (proto + trimmed).slice(TARGET_HOSTS[m].length) || "/";
          return PREFIX + (protoRest.charAt(0) === "/" ? protoRest : "/" + protoRest);
        }
      }
    }
    for (var i = 0; i < TARGET_HOSTS.length; i++) {
      if (input.indexOf(TARGET_HOSTS[i]) === 0) {
        var rest = input.slice(TARGET_HOSTS[i].length) || "/";
        return PREFIX + (rest.charAt(0) === "/" ? rest : "/" + rest);
      }
    }
    if (input.indexOf(window.location.origin + "/") === 0 || input === window.location.origin) {
      var localRest = input.slice(window.location.origin.length) || "/";
      for (var k = 0; k < LOCAL_BYPASS.length; k++) {
        if (localRest.indexOf(LOCAL_BYPASS[k]) === 0) return input;
      }
      return window.location.origin + PREFIX + localRest;
    }
    if (input.indexOf("/") === 0 && input.indexOf("//") !== 0) {
      for (var j = 0; j < LOCAL_BYPASS.length; j++) {
        if (input.indexOf(LOCAL_BYPASS[j]) === 0) return input;
      }
      return PREFIX + input;
    }
    return input;
  }

  if (typeof Location !== "undefined" && Location.prototype) {
    try {
      var origAssign = Location.prototype.assign;
      var origReplace = Location.prototype.replace;
      if (origAssign) {
        Location.prototype.assign = function(url) {
          var targetLoc = this === window.location ? this : window.location;
          return origAssign.call(targetLoc, rewriteUrl(String(url)));
        };
      }
      if (origReplace) {
        Location.prototype.replace = function(url) {
          var targetLoc = this === window.location ? this : window.location;
          return origReplace.call(targetLoc, rewriteUrl(String(url)));
        };
      }
    } catch (e) {}
  }

  var origOpenWin = window.open;
  if (origOpenWin) {
    window.open = function(url) {
      var strUrl = typeof url === "string" ? url.trim() : "";
      if (strUrl && !isExternalUrl(strUrl) && strUrl !== "about:blank") {
        window.location.assign(rewriteUrl(strUrl));
      }
      return window;
    };
  }

  document.addEventListener("click", function(e) {
    var el = e.target;
    while (el && el.tagName !== "A") {
      el = el.parentElement;
    }
    if (!el) return;
    var target = (el.getAttribute("target") || "").toLowerCase();
    if (target === "_top" || target === "_parent" || target === "_blank") {
      el.setAttribute("target", "_self");
    }
    var href = el.getAttribute("href");
    if (href) {
      var rewritten = rewriteUrl(href);
      if (rewritten !== href) {
        el.setAttribute("href", rewritten);
      }
    }
  }, true);

  document.addEventListener("submit", function(e) {
    var form = e.target;
    if (!form || form.tagName !== "FORM") return;
    var target = (form.getAttribute("target") || "").toLowerCase();
    if (target === "_top" || target === "_parent" || target === "_blank") {
      form.setAttribute("target", "_self");
    }
    var action = form.getAttribute("action");
    if (action) {
      var rewritten = rewriteUrl(action);
      if (rewritten !== action) {
        form.setAttribute("action", rewritten);
      }
    }
  }, true);

  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function(resource, init) {
      if (typeof resource === "string") {
        resource = rewriteUrl(resource);
      } else if (resource && typeof Request !== "undefined" && resource instanceof Request) {
        var nextUrl = rewriteUrl(resource.url);
        if (nextUrl !== resource.url) {
          resource = new Request(nextUrl, resource);
        }
      }
      return origFetch.call(this, resource, init);
    };
  }

  if (typeof XMLHttpRequest !== "undefined") {
    var origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url) {
      var args = Array.prototype.slice.call(arguments);
      if (typeof url === "string") {
        args[1] = rewriteUrl(url);
      }
      return origOpen.apply(this, args);
    };
  }

  if (typeof navigator !== "undefined" && navigator.sendBeacon) {
    var origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function(url, data) {
      return origBeacon(rewriteUrl(url), data);
    };
  }

  if (typeof history !== "undefined") {
    var origPush = history.pushState;
    var origReplace = history.replaceState;
    history.pushState = function(state, title, url) {
      if (typeof url === "string") {
        if (isExternalUrl(url)) {
          return;
        }
        url = rewriteUrl(url);
      }
      return origPush.call(this, state, title, url);
    };
    history.replaceState = function(state, title, url) {
      if (typeof url === "string") {
        if (isExternalUrl(url)) {
          return;
        }
        url = rewriteUrl(url);
      }
      return origReplace.call(this, state, title, url);
    };
  }
  try {
    localStorage.removeItem("__CDA_DOMAIN__");
  } catch (e) {}
})();
</script>`;
}

function rewriteSetCookie(cookie: string, isHttps: boolean): string {
  let updated = cookie
    .replace(/;\s*domain=[^;]*/gi, "")
    .replace(/;\s*partitioned\b/gi, "");

  if (!isHttps) {
    updated = updated
      .replace(/;\s*secure\b/gi, "")
      .replace(/;\s*samesite=none/gi, "; SameSite=Lax");
  }

  return updated;
}

function rewriteHtml(html: string, targetOrigin: string): string {
  const host = targetOrigin.replace(/^https?:\/\//i, "");
  const escapedHost = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let result = html.replace(new RegExp(`https?:\\/\\/${escapedHost}`, "gi"), "/api/proxy");
  result = result.replace(/"cda":\{"domain":"[^"]*"/g, '"cda":{"domain":null');
  const shim = buildProxyShimScript(targetOrigin);

  if (/<head[^>]*>/i.test(result)) {
    result = result.replace(/<head[^>]*>/i, (match) => `${match}${shim}`);
  } else {
    result = `${shim}${result}`;
  }

  return result;
}

async function handleProxy(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
): Promise<NextResponse> {
  const targetOrigin = getTargetOrigin();
  const { path } = await context.params;
  const targetPath = path && path.length > 0 ? `/${path.join("/")}` : "/";
  if (targetPath === "/cdaredirect" || targetPath === "/cdalogout") {
    return NextResponse.redirect(new URL("/api/proxy", request.url), 303);
  }
  const search = request.nextUrl.search || "";
  const targetUrl = `${targetOrigin}${targetPath}${search}`;

  const forwardHeaders = new Headers();
  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower === "host" ||
      lower === "connection" ||
      lower === "content-length" ||
      lower === "accept-encoding"
    ) {
      return;
    }
    if (lower === "origin") {
      forwardHeaders.set("origin", targetOrigin);
      return;
    }
    if (lower === "referer") {
      forwardHeaders.set("referer", `${targetOrigin}/`);
      return;
    }
    if (lower === "cookie") {
      forwardHeaders.set("cookie", value);
      return;
    }
    forwardHeaders.set(key, value);
  });

  const hasBody = !["GET", "HEAD"].includes(request.method.toUpperCase());
  const body = hasBody ? await request.arrayBuffer() : undefined;

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, {
      method: request.method,
      headers: forwardHeaders,
      body: body && body.byteLength > 0 ? body : undefined,
      redirect: "manual",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to reach target site";
    return NextResponse.json(
      { error: "Proxy upstream error", message, targetUrl },
      { status: 502 }
    );
  }

  const responseHeaders = new Headers();
  upstream.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower) || lower === "set-cookie") {
      return;
    }
    if (lower === "location") {
      try {
        const targetOriginUrl = new URL(targetOrigin);
        const resolved = new URL(value, `${targetOrigin}${targetPath}`);
        if (resolved.origin === targetOriginUrl.origin) {
          const proxiedPath = `${resolved.pathname}${resolved.search}${resolved.hash}`;
          responseHeaders.set("location", `/api/proxy${proxiedPath.startsWith("/") ? proxiedPath : `/${proxiedPath}`}`);
        } else {
          responseHeaders.set("location", resolved.toString());
        }
      } catch {
        responseHeaders.set("location", value);
      }
      return;
    }
    responseHeaders.set(key, value);
  });

  const isHttps = request.nextUrl.protocol === "https:";
  const getSetCookie = (upstream.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies = typeof getSetCookie === "function" ? getSetCookie.call(upstream.headers) : [];
  for (const cookie of setCookies) {
    responseHeaders.append("set-cookie", rewriteSetCookie(cookie, isHttps));
  }

  const contentType = upstream.headers.get("content-type") || "";
  if (contentType.includes("text/html")) {
    const html = await upstream.text();
    const rewritten = rewriteHtml(html, targetOrigin);
    return new NextResponse(rewritten, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  }

  if (upstream.status === 204 || upstream.status === 205 || upstream.status === 304) {
    return new NextResponse(null, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  }

  const isStaticAsset = /\.(?:js|mjs|css|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|eot|wasm)(?:$|\?)/i.test(
    targetPath
  );
  if (
    isStaticAsset &&
    upstream.status === 200 &&
    !responseHeaders.has("cache-control")
  ) {
    responseHeaders.set(
      "cache-control",
      "public, max-age=3600, stale-while-revalidate=86400"
    );
  }

  return new NextResponse(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

export async function GET(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return handleProxy(request, context);
}

export async function POST(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return handleProxy(request, context);
}

export async function PUT(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return handleProxy(request, context);
}

export async function PATCH(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return handleProxy(request, context);
}

export async function DELETE(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return handleProxy(request, context);
}

export async function OPTIONS(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return handleProxy(request, context);
}

export async function HEAD(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return handleProxy(request, context);
}
