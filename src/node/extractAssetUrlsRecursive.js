const fs = require("node:fs");
const path = require("node:path");

function extractAssetUrlsRecursive(entryFile, baseDirectory) {
  const root = path.resolve(baseDirectory);
  const entry = path.resolve(entryFile);
  const visited = new Set();
  const urls = new Set();

  function addUrl(value) {
    const candidate = value.trim();
    if (!candidate || /^(?:https?:|\\/\\/|#|data:|blob:|javascript:|mailto:)/i.test(candidate)) return;

    const resolved = path.resolve(path.dirname(currentFile), candidate.split(/[?#]/, 1)[0]);
    if (resolved === root || resolved.startsWith(root + path.sep)) {
      urls.add(path.relative(root, resolved).split(path.sep).join("/"));
      scanFile(resolved);
    }
  }

  let currentFile = "";

  function scanFile(filePath) {
    let resolved;
    try {
      resolved = fs.realpathSync(path.resolve(filePath));
    } catch {
      return;
    }

    if (visited.has(resolved)) return;
    visited.add(resolved);

    let content;
    try {
      content = fs.readFileSync(resolved, "utf8");
    } catch {
      return;
    }

    currentFile = resolved;

    const htmlAttributePattern = /\b(?:src|srcset|poster|href|data|content)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
    const cssUrlPattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi;

    for (const match of content.matchAll(htmlAttributePattern)) {
      const value = match[1] ?? match[2] ?? match[3] ?? "";
      for (const candidate of value.split(",")) {
        const first = candidate.trim().split(/\s+/)[0];
        if (first) addUrl(first);
      }
    }

    for (const match of content.matchAll(cssUrlPattern)) {
      addUrl(match[1] ?? match[2] ?? match[3] ?? "");
    }

    const jsImportPattern = /(?:import\s*(?:[^"']*?from\s*)?|require\s*\(|import\s*\(|fetch\s*\(|XMLHttpRequest|axios(?:\.[a-z]+)?\s*\()\s*["'`]([^"'`]+)["'`]/gi;
    for (const match of content.matchAll(jsImportPattern)) {
      addUrl(match[1]);
    }

    const jsStringReferencePattern = /["'`]((?:\.\.?\/|\/)?[^"'`]*\.(?:html?|css|js|mjs|cjs|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|eot|mp4|webm|mp3|wav))["'`]/gi;
    for (const match of content.matchAll(jsStringReferencePattern)) {
      addUrl(match[1]);
    }

    const cssImportPattern = /@import\s*(?:url\()?\s*["']([^"']+)["']/gi;
    for (const match of content.matchAll(cssImportPattern)) {
      addUrl(match[1]);
    }
  }

  scanFile(entry);
  return [...urls];
}

module.exports = { extractAssetUrlsRecursive };
