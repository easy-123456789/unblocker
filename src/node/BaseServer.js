const http = require("node:http");

const ALLOWED_ORIGIN = "https://www.example.com";
const MAX_BYTES = 0.5 * 1024 * 1024 * 1024;

const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url, "http://localhost");

  if (req.method !== "GET" || requestUrl.pathname !== "/fetch") {
    res.writeHead(404).end("Not found");
    return;
  }

  let target;
  try {
    target = new URL(requestUrl.searchParams.get("url"));
  } catch {
    res.writeHead(400).end("Provide a valid url parameter");
    return;
  }

  try {
    const upstream = await fetch(target, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Accept: "text/html",
        "Accept-Language": "en",
      },
    });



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
        return;
      }

      chunks.push(value);
    }

    const html = Buffer.concat(chunks).toString("utf8");

    res.writeHead(upstream.status, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(html);
  } catch {
    res.writeHead(502).end("Could not fetch the page");
  }
});


server.listen(3000, "0.0.0.0", () => {
  console.log("Listening on http://0.0.0.0:3000");
});
