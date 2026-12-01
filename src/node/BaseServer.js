const http = require("node:http");

const MAX_BYTES = 100 * 1024 * 1024;

function proxyUrl(baseUrl, resourceUrl) {
  return `/fetch?url=${encodeURIComponent(new URL(resourceUrl, baseUrl).href)}`;
}

function rewriteHtml(html, baseUrl) {
  return html
    .replace(/\b(href|src|poster|action)\s*=\s*(["'])(.*?)\2/gi, (match, attr, quote, value) => {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|data:|mailto:|javascript:|blob:)/i.test(value)) {
        if (/^\/\//.test(value)) {
          return `${attr}=${quote}/fetch?url=${encodeURIComponent(`http:${value}`)}${quote}`;
        }
        if (/^https?:/i.test(value)) {
          return `${attr}=${quote}${proxyUrl(baseUrl, value)}${quote}`;
        }
        return match;
      }
      return `${attr}=${quote}${proxyUrl(baseUrl, value)}${quote}`;
    })
    .replace(/\b(srcset)\s*=\s*(["'])(.*?)\2/gi, (match, attr, quote, value) => {
      const rewritten = value.split(",").map((entry) => {
        const [url, descriptor] = entry.trim().split(/\s+/);
        return `${proxyUrl(baseUrl, url)}${descriptor ? ` ${descriptor}` : ""}`;
      }).join(", ");
      return `${attr}=${quote}${rewritten}${quote}`;
    })
    .replace(/url\((['"]?)(.*?)\1\)/gi, (match, quote, value) => {
      const trimmed = value.trim();
      if (/^(?:data:|https?:|\/\/|#)/i.test(trimmed)) {
        if (/^\/\//.test(trimmed)) {
          return `url(${quote}/fetch?url=${encodeURIComponent(`http:${trimmed}`)}${quote})`;
        }
        if (/^https?:/i.test(trimmed)) {
          return `url(${quote}${proxyUrl(baseUrl, trimmed)}${quote})`;
        }
        return match;
      }
      return `url(${quote}${proxyUrl(baseUrl, trimmed)}${quote})`;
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

  if (requestUrl.searchParams.has("isHome")) {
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
      },
    });

    const contentType = upstream.headers.get("content-type") || "application/octet-stream";

    if (contentType.includes("text/html")) {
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
