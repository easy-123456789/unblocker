const MAX_FILES = 100;
const MAX_BYTES_PER_FILE = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

async function extractAssetUrlsRecursive(entryUrl, options = {}) {
  let entry;
  try {
    entry = new URL(entryUrl);
  } catch {
    throw new TypeError("entryUrl must be an absolute HTTP(S) URL");
  }
  if (entry.protocol !== "http:" && entry.protocol !== "https:") {
    throw new TypeError("entryUrl must use HTTP or HTTPS");
  }

  const maxFiles = options.maxFiles ?? MAX_FILES;
  const maxBytesPerFile = options.maxBytesPerFile ?? MAX_BYTES_PER_FILE;
  const allowedOrigin = entry.origin;
  const visited = new Set();
  const urls = new Set();
  const queue = [entry.href];

  function addUrl(value, currentUrl) {
    const candidate = value.trim();
    if (!candidate || /^(?:#|data:|blob:|javascript:|mailto:|tel:)/i.test(candidate)) return;

    let resolved;
    try {
      resolved = new URL(candidate, currentUrl);
    } catch {
      return;
    }

    if ((resolved.protocol !== "http:" && resolved.protocol !== "https:") || resolved.origin !== allowedOrigin) return;
    resolved.hash = "";
    const href = resolved.href;
    if (href === currentUrl || urls.has(href)) return;

    urls.add(href);
    if (visited.size + queue.length < maxFiles) queue.push(href);
  }

  const htmlAttributePattern = /\b(?:src|srcset|poster|href|data|content)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  const cssUrlPattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi;
  const jsImportPattern = /(?:import\s*(?:[^"']*?from\s*)?|require\s*\(|import\s*\(|fetch\s*\(|XMLHttpRequest|axios(?:\.[a-z]+)?\s*\()\s*["'`]([^"'`]+)["'`]/gi;
  const jsStringReferencePattern = /["'`]((?:\.\.?\/|\/)?[^"'`]*\.(?:html?|css|js|mjs|cjs|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|eot|mp4|webm|mp3|wav)(?:[?#][^"'`]*)?)["'`]/gi;
  const cssImportPattern = /@import\s*(?:url\()?\s*["']([^"']+)["']/gi;

  while (queue.length && visited.size < maxFiles) {
    const currentUrl = queue.shift();
    if (visited.has(currentUrl)) continue;
    visited.add(currentUrl);

    let response;
    try {
      response = await fetch(currentUrl, {
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      continue;
    }

    // Don't follow redirects: they could point outside the entry page's origin.
    if (!response.ok || response.status >= 300 || !response.body) continue;

    const chunks = [];
    let size = 0;
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytesPerFile) {
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    } catch {
      continue;
    }
    if (size > maxBytesPerFile) continue;

    const content = Buffer.concat(chunks).toString("utf8");
    for (const match of content.matchAll(htmlAttributePattern)) {
      const value = match[1] ?? match[2] ?? match[3] ?? "";
      for (const candidate of value.split(",")) {
        const first = candidate.trim().split(/\s+/)[0];
        if (first) addUrl(first, currentUrl);
      }
    }
    for (const match of content.matchAll(cssUrlPattern)) {
      addUrl(match[1] ?? match[2] ?? match[3] ?? "", currentUrl);
    }
    for (const match of content.matchAll(jsImportPattern)) {
      addUrl(match[1], currentUrl);
    }
    for (const match of content.matchAll(jsStringReferencePattern)) {
      addUrl(match[1], currentUrl);
    }
    for (const match of content.matchAll(cssImportPattern)) {
      addUrl(match[1], currentUrl);
    }
  }

  return [...urls];
}

module.exports = { extractAssetUrlsRecursive };
