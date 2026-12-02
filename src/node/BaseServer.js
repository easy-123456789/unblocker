const http = require("node:http");

const MAX_BYTES = 100 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const PORT = Number(process.env.PORT) || 3000;

function resolveUrl(baseUrl, value) {
  const trimmed = value.trim();
  if (/^\/\//.test(trimmed)) return new URL(`http:${trimmed}`, baseUrl);
  return new URL(trimmed, baseUrl);
}

function proxyUrl(baseUrl, resourceUrl) {
  const resolved = resolveUrl(baseUrl, resourceUrl);
  if (!["http:", "https:"].includes(resolved.protocol)) {
    throw new Error("Unsupported URL protocol");
  }
  return `/fetch?url=${encodeURIComponent(resolved.href)}`;
}

function rewriteCss(css, baseUrl) {
  return css
    .replace(/@import\s+(?:url\(\s*(['"]?)(.*?)\1\s*\)|(['"])(.*?)\3)/gi,
      (match, urlQuote, urlValue, stringQuote, stringValue) => {
        const quote = urlQuote || stringQuote || "";
        const value = urlValue ?? stringValue;
        const trimmed = value.trim();
        if (/^(?:data:|#)/i.test(trimmed)) return match;
        try {
          if (urlValue !== undefined) {
            return `@import url(${quote}${proxyUrl(baseUrl, trimmed)}${quote})`;
          }
          return `@import ${quote}${proxyUrl(baseUrl, trimmed)}${quote}`;
        } catch {
          return match;
        }
      })
    .replace(/url\((\s*)(['"]?)(.*?)\2(\s*)\)/gi,
      (match, before, quote, value, after) => {
        const trimmed = value.trim();
        if (/^(?:data:|#)/i.test(trimmed)) return match;
        try {
          return `url(${before}${quote}${proxyUrl(baseUrl, trimmed)}${quote}${after})`;
        } catch {
          return match;
        }
      });
}

function rewriteScriptUrls(script, baseUrl) {
  const rewriteStringLiteral = (quote, value) => {
    const trimmed = value.trim();
    if (!trimmed || /^(?:data:|mailto:|javascript:|blob:|#)/i.test(trimmed)) {
      return `${quote}${value}${quote}`;
    }
    try {
      return `${quote}${proxyUrl(baseUrl, trimmed)}${quote}`;
    } catch {
      return `${quote}${value}${quote}`;
    }
  };

  return script
    // Rewrite fetch/XHR/WebSocket-style absolute or relative string URLs.
    .replace(/(["'])((?:\\.|(?!\1)[^\\])*?)\1/g, (match, quote, value) => {
      const unescaped = value.replace(/\\([\\"'])/g, "$1");
      if (!/^\s*(?:https?:\/\/|\/\/|\/|\.\/|\.\.\/)/i.test(unescaped)) return match;
      return rewriteStringLiteral(quote, unescaped);
    })
    // Rewrite navigation and redirect assignments.
    .replace(/\b((?:window\.)?(?:location(?:\.href)?|open)|self\.location(?:\.href)?|document\.location(?:\.href)?|location\.replace|location\.assign)\b(?!\s*\.(?:replace|assign))\s*(=)\s*(["'])((?:\\.|(?!\3)[^\\])*?)\3/g,
      (match, _target, _equals, quote, value) => {
        const rewritten = rewriteStringLiteral(quote, value);
        return match.replace(`${quote}${value}${quote}`, rewritten);
      })
    .replace(/\b((?:window\.)?location\.(?:replace|assign)|(?:window\.)?open)\s*\(\s*(["'])((?:\\.|(?!\2)[^\\])*?)\2\s*\)/g,
      (match, method, quote, value) => {
        const rewritten = rewriteStringLiteral(quote, value);
        return match.replace(`${quote}${value}${quote}`, rewritten);
      })
    // Also handle modern navigation APIs and fetch methods.
    .replace(/\b(?:location\.replace|location\.assign)\s*\(\s*(["'])((?:\\.|(?!\1)[^\\])*?)\1\s*\)/g,
      (match, quote, value) => match.replace(`${quote}${value}${quote}`, rewriteStringLiteral(quote, value)))
    .replace(/\b(?:fetch|XMLHttpRequest\.open|WebSocket)\b[^;\n]*?/gi, (match) => {
      return match.replace(/(["'])((?:\\.|(?!\1)[^\\])*?)\1/g, (literal, quote, value) => {
        if (!/^\s*(?:https?:\/\/|\/\/|\/|\.\/|\.\.\/)/i.test(value)) return literal;
        return rewriteStringLiteral(quote, value);
      });
    });
}

function rewriteHtml(html, baseUrl) {
  return html
    .replace(/<base\b[^>]*\bhref\s*=\s*(["'])(.*?)\1[^>]*>/gi, (match) => match)
    .replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (match, attrs, script) => {
      if (/\bsrc\s*=\s*["'][^"']*["']/i.test(attrs)) return match;
      return `<script${attrs}>${rewriteScriptUrls(script, baseUrl)}</script>`;
    })
    .replace(/\b(href|src|poster|action)\s*=\s*(["'])(.*?)\2/gi, (match, attr, quote, value) => {
      const trimmed = value.trim();
      if (/^(?:data:|mailto:|javascript:|blob:|#)/i.test(trimmed)) return match;
      try {
        return `${attr}=${quote}${proxyUrl(baseUrl, trimmed)}${quote}`;
      } catch {
        return match;
      }
    })
    .replace(/\b(srcset)\s*=\s*(["'])(.*?)\2/gi, (match, attr, quote, value) => {
      const rewritten = value.split(",").map((entry) => {
        const parts = entry.trim().split(/\s+/);
        const url = parts.shift();
        if (!url || /^(?:data:|#)/i.test(url)) return entry;
        try {
          const descriptor = parts.join(" ");
          return `${proxyUrl(baseUrl, url)}${descriptor ? ` ${descriptor}` : ""}`;
        } catch {
          return entry;
        }
      }).join(", ");
      return `${attr}=${quote}${rewritten}${quote}`;
    })
    .replace(/url\((["']?)(.*?)\1\)/gi, (match, quote, value) => {
      const trimmed = value.trim();
      if (/^(?:data:|#)/i.test(trimmed)) return match;
      try {
        return `url(${quote}${proxyUrl(baseUrl, trimmed)}${quote})`;
      } catch {
        return match;
      }
    })
    // Patch navigation APIs outside inline scripts and ensure external JS can redirect safely.
    .replace(/<head(\b[^>]*)>/i, `<head$1><script>(function(){
      const __unwrapUrl = function(value){
        try { return decodeURIComponent(String(value).replace(/^\/fetch\\?url=/,"")); }
        catch (_) { return String(value); }
      };
      const __nativeLocation = window.location;
      const __nativeAssign = __nativeLocation.assign;
      const __nativeReplace = __nativeLocation.replace;
      window.location.assign = function(url){ __nativeAssign.call(__nativeLocation, "/fetch?url=" + encodeURIComponent(new URL(url, document.baseURI).href)); };
      window.location.replace = function(url){ __nativeReplace.call(__nativeLocation, "/fetch?url=" + encodeURIComponent(new URL(url, document.baseURI).href)); };
      window.open = function(url){ if(url){ return __nativeLocation.assign("/fetch?url=" + encodeURIComponent(new URL(url, document.baseURI).href)); } };
    })();</script>`);
}

function copyHeaders(upstream) {
  const headers = {};
  for (const name of [
    "content-type", "cache-control", "etag", "last-modified",
    "accept-ranges", "content-range", "content-length", "content-disposition",
  ]) {
    if (upstream.headers.has(name)) headers[name] = upstream.headers.get(name);
  }
  headers["X-Content-Type-Options"] = "nosniff";
  return headers;
}

async function copyResponse(upstream, res) {
  if (!upstream.body) {
    res.writeHead(upstream.status, copyHeaders(upstream)).end();
    return;
  }

  const reader = upstream.body.getReader();
  let size = 0;
  res.writeHead(upstream.status, copyHeaders(upstream));

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        res.destroy();
        return;
      }
      if (!res.write(value) && !res.destroyed) await new Promise((resolve) => res.once("drain", resolve));
    }
    res.end();
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (!res.headersSent) res.writeHead(502).end("Could not stream the resource");
    else res.destroy(error);
  }
}

function isDisallowedTarget(url) {
  return !["http:", "https:"].includes(url.protocol);
}

const server = http.createServer(async (req, res) => {
  const startedAt = Date.now();
  let requestUrl;
  try {
    requestUrl = new URL(req.url || "/", "http://localhost");
  } catch {
    res.writeHead(400).end("Invalid request URL");
    return;
  }

  if (req.method !== "GET") {
    res.writeHead(405, { Allow: "GET" }).end("Method not allowed");
    console.warn("[request] 405", { method: req.method, path: requestUrl.pathname, durationMs: Date.now() - startedAt });
    return;
  }

  if (requestUrl.pathname === "/" || requestUrl.searchParams.has("isHome")) {
    const homeHTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Unblocker</title></head>
  <body>
    <form id="proxy-form">
      <input id="url" type="url" placeholder="https://example.com" required>
      <button type="submit">Open</button>
    </form>
    <script>
      document.getElementById("proxy-form").addEventListener("submit", function (event) {
        event.preventDefault();
        const value = document.getElementById("url").value;
        if (value) window.location.assign("/fetch?url=" + encodeURIComponent(value));
      });
    </script>
  </body>
</html>`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff" }).end(homeHTML);
    return;
  }

  if (requestUrl.pathname !== "/fetch") {
    res.writeHead(404).end("Not found");
    console.warn("[request] 404", { method: req.method, path: requestUrl.pathname, durationMs: Date.now() - startedAt });
    return;
  }

  let target;
  try {
    target = new URL(requestUrl.searchParams.get("url") || "");
    if (isDisallowedTarget(target)) throw new Error("Unsupported URL protocol");
  } catch {
    res.writeHead(400).end("Provide a valid http or https url parameter");
    console.warn("[request] 400 invalid target", { path: requestUrl.pathname, durationMs: Date.now() - startedAt });
    return;
  }

  try {
    const upstream = await fetch(target, {
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        Accept: req.headers.accept || "*/*",
        "Accept-Language": req.headers["accept-language"] || "en",
        "User-Agent": req.headers["user-agent"] || "Mozilla/5.0",
        ...(req.headers.referer ? { Referer: req.headers.referer } : {}),
        ...(req.headers.range ? { Range: req.headers.range } : {}),
      },
    });

    const contentType = (upstream.headers.get("content-type") || "application/octet-stream").toLowerCase();
    const finalUrl = upstream.url || target.href;

    if (contentType.includes("text/css") || contentType.includes("text/javascript") || contentType.includes("application/javascript") || contentType.includes("application/x-javascript")) {
      const text = await upstream.text();
      if (Buffer.byteLength(text) > MAX_BYTES) {
        res.writeHead(502).end(`${contentType.includes("text/css") ? "CSS" : "JavaScript"} response is too large`);
        return;
      }
      res.writeHead(upstream.status, {
        "Content-Type": contentType.includes("text/css") ? "text/css; charset=utf-8" : (upstream.headers.get("content-type") || "application/javascript"),
        "Cache-Control": upstream.headers.get("cache-control") || "",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(contentType.includes("text/css") ? rewriteCss(text, finalUrl) : rewriteScriptUrls(text, finalUrl));
      console.info("[fetch] success", { status: upstream.status, target: target.href, finalUrl, contentType, bytes: Buffer.byteLength(text), durationMs: Date.now() - startedAt });
    } else if (contentType.includes("text/html") || contentType.includes("application/xhtml+xml")) {
      const reader = upstream.body?.getReader();
      if (!reader) {
        res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") || "text/html", "X-Content-Type-Options": "nosniff" }).end();
        return;
      }

      const chunks = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) {
          await reader.cancel();
          res.writeHead(502).end("HTML response is too large");
          console.warn("[fetch] 502 response too large", { target: target.href, finalUrl, contentType, bytes: size, durationMs: Date.now() - startedAt });
          return;
        }
        chunks.push(value);
      }

      const html = Buffer.concat(chunks).toString("utf8");
      res.writeHead(upstream.status, {
        "Content-Type": upstream.headers.get("content-type") || "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src * data: blob:",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(rewriteHtml(html, finalUrl));
      console.info("[fetch] success", { status: upstream.status, target: target.href, finalUrl, contentType, bytes: Buffer.byteLength(html), durationMs: Date.now() - startedAt });
    } else {
      await copyResponse(upstream, res);
      console.info("[fetch] proxied", { status: upstream.status, target: target.href, finalUrl, contentType, durationMs: Date.now() - startedAt });
    }
  } catch (error) {
    const status = error?.name === "TimeoutError" ? 504 : 502;
    if (!res.headersSent) res.writeHead(status).end(status === 504 ? "Fetch timed out" : "Could not fetch the resource");
    else res.destroy(error);
    console.error("[fetch] failed", { status, target: target.href, error: error?.name || "Error", message: error?.message || String(error), durationMs: Date.now() - startedAt });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("[server] listening", { address: "0.0.0.0", port: PORT });
});
