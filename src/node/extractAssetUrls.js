/**
 * Extract statically referenced asset URLs from HTML.
 * Resolves relative and protocol-relative URLs against baseUrl.
 * Dynamically generated requests in JavaScript are not detected.
 */
function extractAssetUrls(html, baseUrl) {
  const base = new URL(baseUrl);
  const urls = new Set();

  function addUrl(value) {
    const candidate = value.trim();
    if (!candidate || /^(?:#|data:|blob:|javascript:|mailto:)/i.test(candidate)) return;

    try {
      const url = new URL(candidate, base);
      if (url.protocol === "http:" || url.protocol === "https:") urls.add(url.href);
    } catch {
      // Ignore malformed URLs.
    }
  }

  const tagPattern = /<(script|img|audio|video|source|track|iframe|embed|object|input|link|image|use)\b[^>]*>/gi;
  const attributePattern = /\b(src|srcset|poster|data|href|imagesrcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

  for (const tagMatch of html.matchAll(tagPattern)) {
    const tagName = tagMatch[1].toLowerCase();

    for (const attributeMatch of tagMatch[0].matchAll(attributePattern)) {
      const name = attributeMatch[1].toLowerCase();
      const value = attributeMatch[2] ?? attributeMatch[3] ?? attributeMatch[4] ?? "";

      const isAssetAttribute =
        name === "src" ||
        (name === "poster" && tagName === "video") ||
        (name === "data" && tagName === "object") ||
        (name === "href" && ["link", "image", "use"].includes(tagName)) ||
        name === "imagesrcset";

      if (!isAssetAttribute) continue;

      if (name === "srcset" || name === "imagesrcset") {
        for (const candidate of value.split(",")) {
          const assetUrl = candidate.trim().split(/\s+/)[0];
          if (assetUrl) addUrl(assetUrl);
        }
      } else {
        addUrl(value);
      }
    }
  }

  for (const cssMatch of html.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi)) {
    addUrl(cssMatch[1] ?? cssMatch[2] ?? cssMatch[3] ?? "");
  }

  return [...urls];
}

module.exports = { extractAssetUrls };
