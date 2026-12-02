const http = require("node:http");

const MAX_BYTES = 100 * 1024 * 1024;

function proxyUrl(baseUrl, resourceUrl) {
  return `/fetch?url=${encodeURIComponent(new URL(resourceUrl, baseUrl).href)}`;
}

function rewriteCss(css, baseUrl) {
  return css.replace(/url\((['"]?)(.*?)\1\)/gi, (match, quote, value) => {
    const trimmed = value.trim();
    if (/^(?:data:|#)/i.test(trimmed)) return match;

    return `url(${quote}${proxyUrl(baseUrl, trimmed)}${quote})`;
  });
}

function rewriteScriptUrls(script, baseUrl) {
  const rewriteStringLiteral = (quote, value) => {
    const trimmed = value.trim();
    if (!trimmed || /^(?:data:|mailto:|javascript:|blob:|#)/i.test(trimmed)) {
      return `${quote}${value}${quote}`;
    }

    try {
      return `${quote}${proxyUrl(baseUrl, /^\/\//.test(trimmed) ? `http:${trimmed}` : trimmed)}${quote}`;
    } catch {
      return `${quote}${value}${quote}`;
    }
  };

  return script
    .replace(/(["'])((?:\\.|(?!\1)[^\\])*?)(\1)/g, (match, quote, value) => {
      const unescaped = value.replace(/\\([\\"'])/g, "$1");
      if (!/^\s*(?:https?:\/\/|\/\/|\/|\.\/|\.\.\/)/i.test(unescaped)) return match;
      return rewriteStringLiteral(quote, unescaped);
    })
    .replace(/\b(?:location\.href|location|window\.location\.href|window\.location)\s*=\s*(["'])(.*?)\1/g, (match, quote, value) => {
      return match.replace(`${quote}${value}${quote}`, rewriteStringLiteral(quote, value));
    });
}

function rewriteHtml(html, baseUrl) {
  return html
    .replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (match, attrs, script) => {
      if (/\bsrc\s*=\s*["'][^"']*["']/i.test(attrs)) {
        return match;
      }
      return `<script${attrs}>${rewriteScriptUrls(script, baseUrl)}</script>`;
    })
    .replace(/\b(href|src|poster|action)\s*=\s*(["'])(.*?)\2/gi, (match, attr, quote, value) => {
      const trimmed = value.trim();
      if (/^(?:data:|mailto:|javascript:|blob:|#)/i.test(trimmed)) return match;

      if (/^\/\//.test(trimmed)) {
        return `${attr}=${quote}${proxyUrl(baseUrl, `http:${trimmed}`)}${quote}`;
      }

      return `${attr}=${quote}${proxyUrl(baseUrl, trimmed)}${quote}`;
    })
    .replace(/\b(srcset)\s*=\s*(["'])(.*?)\2/gi, (match, attr, quote, value) => {
      const rewritten = value.split(",").map((entry) => {
        const parts = entry.trim().split(/\s+/);
        const url = parts.shift();
        if (!url || /^(?:data:|#)/i.test(url)) return entry;
        const descriptor = parts.join(" ");
        return `${proxyUrl(baseUrl, /^\/\//.test(url) ? `http:${url}` : url)}${descriptor ? ` ${descriptor}` : ""}`;
      }).join(", ");
      return `${attr}=${quote}${rewritten}${quote}`;
    })
    .replace(/url\((["']?)(.*?)\1\)/gi, (match, quote, value) => {
      const trimmed = value.trim();
      if (/^(?:data:|#)/i.test(trimmed)) return match;
      const resolved = /^\/\//.test(trimmed) ? `http:${trimmed}` : trimmed;
      return `url(${quote}${proxyUrl(baseUrl, resolved)}${quote})`;
    });
}

async function copyResponse(upstream, res) {
  const reader = upstream.body?.getReader();
  if (!reader) {
    res.writeHead(upstream.status).end();
    return;
  }

  const headers = {};
  for (const name of ["content-type", "cache-control", "etag", "last-modified", "accept-ranges", "content-range", "content-length"]) {
    if (upstream.headers.has(name)) headers[name] = upstream.headers.get(name);
  }

  let size = 0;
  res.writeHead(upstream.status, headers);
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      res.destroy();
      return;
    }
    res.write(value);
  }
  res.end();
}

const server = http.createServer(async (req, res) => {
  const startedAt = Date.now();
  const requestUrl = new URL(req.url, "http://localhost");

  if (req.method !== "GET") {
    res.writeHead(404).end("Not found");
    console.warn("[request] 404", {
      method: req.method,
      path: requestUrl.pathname,
      durationMs: Date.now() - startedAt,
    });
    return;
  }

  // Serve the entry page at the root so opening the proxy URL doesn't return 404.
  if (requestUrl.pathname === "/" || requestUrl.searchParams.has("isHome")) {
    const homeHTML = `<!doctype html>
<html>
  <body>
    <script>
      const i = prompt("Enter the URL");
      if (i) window.location = "/fetch?url=" + encodeURIComponent(i);
    </script>
  </body>
</html>`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(homeHTML);
    return;
  }

  if (requestUrl.pathname !== "/fetch") {
    res.writeHead(404).end("Not found");
    console.warn("[request] 404", {
      method: req.method,
      path: requestUrl.pathname,
      durationMs: Date.now() - startedAt,
    });
    return;
  }

  let target;
  try {
    target = new URL(requestUrl.searchParams.get("url") || "");
  } catch {
    res.writeHead(400).end("Provide a valid url parameter");
    console.warn("[request] 400 invalid target", {
      method: req.method,
      path: requestUrl.pathname,
      durationMs: Date.now() - startedAt,
    });
    return;
  }

  try {
    const upstream = await fetch(target, {
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
      headers: {
        Accept: req.headers.accept || "*/*",
        "Accept-Language": req.headers["accept-language"] || "en",
        "User-Agent": req.headers["user-agent"] || "Mozilla/5.0",
        ...(req.headers.referer ? { Referer: req.headers.referer } : {}),
        ...(req.headers.range ? { Range: req.headers.range } : {}),
      },
    });

    const contentType = upstream.headers.get("content-type") || "application/octet-stream";

    if (contentType.includes("text/css")) {
      const css = await upstream.text();
      if (Buffer.byteLength(css) > MAX_BYTES) {
        res.writeHead(502).end("CSS response is too large");
        console.warn("[fetch] 502 response too large", {
          target: target.href,
          finalUrl: upstream.url || target.href,
          contentType,
          durationMs: Date.now() - startedAt,
        });
        return;
      }

      res.writeHead(upstream.status, {
        "Content-Type": contentType,
        "Cache-Control": upstream.headers.get("cache-control") || "",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(rewriteCss(css, upstream.url || target.href));
      console.info("[fetch] success", {
        status: upstream.status,
        target: target.href,
        finalUrl: upstream.url || target.href,
        contentType,
        bytes: Buffer.byteLength(css),
        durationMs: Date.now() - startedAt,
      });
    } else if (contentType.includes("text/html")) {
      const reader = upstream.body?.getReader();
      if (!reader) {
        res.writeHead(upstream.status, {
          "Content-Type": contentType,
          "X-Content-Type-Options": "nosniff",
        }).end();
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
          console.warn("[fetch] 502 response too large", {
            target: target.href,
            finalUrl: upstream.url || target.href,
            contentType,
            bytes: size,
            durationMs: Date.now() - startedAt,
          });
          return;
        }
        chunks.push(value);
      }

      const html = Buffer.concat(chunks).toString("utf8");
      res.writeHead(upstream.status, {
        "Content-Type": contentType,
        "Content-Security-Policy": "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src * data: blob:",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(rewriteHtml(html, upstream.url || target.href));
      console.info("[fetch] success", {
        status: upstream.status,
        target: target.href,
        finalUrl: upstream.url || target.href,
        contentType,
        bytes: Buffer.byteLength(html),
        durationMs: Date.now() - startedAt,
      });
    } else {
      await copyResponse(upstream, res);
      console.info("[fetch] proxied", {
        status: upstream.status,
        target: target.href,
        finalUrl: upstream.url || target.href,
        contentType,
        durationMs: Date.now() - startedAt,
      });
    }
  } catch (error) {
    const status = error?.name === "TimeoutError" ? 504 : 502;
    res.writeHead(status).end(status === 504 ? "Fetch timed out" : "Could not fetch the resource");
    console.error("[fetch] failed", {
      status,
      target: target.href,
      error: error?.name || "Error",
      message: error?.message || String(error),
      durationMs: Date.now() - startedAt,
    });
  }
});

server.listen(3000, "0.0.0.0", () => {
  console.log("[server] listening", { address: "0.0.0.0", port: 3000 });
});
