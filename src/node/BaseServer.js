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
  const requestUrl = new URL(req.url, "http://localhost");
  if (req.method !== "GET" || requestUrl.pathname !== "/fetch") {
    console.log("Client Connected.");
    res.writeHead(404).end("Not found");
    return;
  }

  let target;
  try {
    target = new URL(requestUrl.searchParams.get("url") || "");
  } catch {
    res.writeHead(400).end("Provide a valid url parameter");
    console.log("Rejected URL");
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
      const reader = upstream.body.getReader();
      const chunks = [];
      let size = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) {
          await reader.cancel();
          res.writeHead(502).end("HTML response is too large");
          console.log("HTML too big");
          return;
        }
        chunks.push(value);
        console.log("Loaded chunk successfully.")
      }

      const html = Buffer.concat(chunks).toString("utf8");
      res.writeHead(upstream.status, {
        "Content-Type": contentType,
        "Content-Security-Policy": "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src * data: blob:",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(rewriteHtml(html, upstream.url || target.href));
    } else {
      await copyResponse(upstream, res);
    }
  } catch {
    res.writeHead(502).end("Could not fetch the resource");
    console.log("Could not fetch the resource");
  }
});

server.listen(3000, "0.0.0.0", () => {
  console.log("Listening on http://0.0.0.0:3000");
});
