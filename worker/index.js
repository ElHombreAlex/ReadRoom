// The build embeds the browser assets here, so the deployed Worker is a single file.
const ASSETS = __READROOM_ASSETS__;
// Scanned books routinely exceed 32 MB, so the ceiling is generous by default and
// can be changed with READROOM_MAX_PDF_BYTES instead of editing the source.
const DEFAULT_MAX_PDF_BYTES = 200 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const REQUEST_TIMEOUT_MS = 30000;

function maxPdfBytes(env = {}) {
  const configured = Number(env?.READROOM_MAX_PDF_BYTES);
  return Number.isFinite(configured) && configured >= 1024 ? Math.floor(configured) : DEFAULT_MAX_PDF_BYTES;
}

function formatBytes(bytes) {
  const megabytes = bytes / (1024 * 1024);
  return megabytes >= 1024 ? `${Math.round(megabytes / 1024)} GB` : `${Math.round(megabytes)} MB`;
}

function json(message, status = 400) {
  return Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } });
}

function isPublicIPv4(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return false;
  const [a, b, c] = parts;
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}

function isPublicIPv6(address) {
  const normalized = address.toLowerCase();
  return /^[23][0-9a-f]{0,3}:/.test(normalized) && !normalized.startsWith("2001:db8:");
}

function parseRemoteUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Enter a valid link to a PDF."); }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      (url.port && !["80", "443"].includes(url.port)) || hostname.includes(":") ||
      /^\d+(?:\.\d+){3}$/.test(hostname) || !hostname.includes(".") ||
      /(^|\.)(localhost|local|internal|lan|home|test|invalid)$/.test(hostname)) {
    throw new Error("Use a public HTTP or HTTPS PDF link.");
  }
  url.hash = "";
  return url;
}

async function assertPublicDns(url, signal) {
  const results = await Promise.all(["A", "AAAA"].map(async (type) => {
    const query = new URL("https://cloudflare-dns.com/dns-query");
    query.searchParams.set("name", url.hostname);
    query.searchParams.set("type", type);
    const response = await fetch(query, { headers: { Accept: "application/dns-json" }, signal });
    if (!response.ok) throw new Error("Could not verify the PDF host. Try downloading the file and importing it instead.");
    return response.json();
  }));
  const records = results.flatMap((result) => result.Answer || []).filter((entry) => entry.type === 1 || entry.type === 28);
  if (!records.length || records.some((entry) => entry.type === 1 ? !isPublicIPv4(entry.data) : !isPublicIPv6(entry.data))) {
    throw new Error("The link must resolve to a public internet address.");
  }
}

async function importPdf(request, env = {}) {
  let body;
  try {
    const reader = request.body.getReader();
    const parts = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 8192) { await reader.cancel(); return json("The link is too long.", 413); }
      parts.push(value);
    }
    body = JSON.parse(await new Blob(parts).text());
  } catch { return json("Enter a valid link to a PDF."); }
  if (typeof body?.url !== "string" || body.url.length > 4096) return json("Enter a valid link to a PDF.");
  const limit = maxPdfBytes(env);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    let url = parseRemoteUrl(body.url);
    let response;
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      if (!env.pinnedDns) await assertPublicDns(url, controller.signal);
      response = await (env.outboundFetch || fetch)(url, {
        headers: { Accept: "application/pdf,application/octet-stream;q=0.9,*/*;q=0.1" },
        redirect: "manual", signal: controller.signal,
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get("location");
      if (!location || redirects === MAX_REDIRECTS) throw new Error("This link redirects too many times.");
      url = parseRemoteUrl(new URL(location, url).href);
    }
    if (!response.ok) throw new Error(`The PDF host returned an error (${response.status}).`);
    if (Number(response.headers.get("content-length")) > limit) throw new Error(`That PDF is larger than the ${formatBytes(limit)} limit.`);
    if (!response.body) throw new Error("The PDF host returned an empty response.");
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error(`That PDF is larger than the ${formatBytes(limit)} limit.`);
      }
      chunks.push(value);
    }
    const file = new Blob(chunks, { type: "application/pdf" });
    const signature = new TextDecoder().decode(await file.slice(0, 1024).arrayBuffer());
    if (!signature.includes("%PDF-")) throw new Error("That link did not return a PDF file.");
    return new Response(file, { headers: { "Content-Type": "application/pdf", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) {
    return json(error.name === "AbortError" ? "The PDF took too long to load. Try downloading and importing it." : error.message || "Could not import that link.");
  } finally { clearTimeout(timeout); }
}

export { isPublicIPv4, isPublicIPv6, parseRemoteUrl };
export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    if (url.pathname === "/api/books" || url.pathname.startsWith("/api/books/")) return handleLibraryRequest(request, env);
    if (url.pathname === "/api/import") {
      if (request.method !== "POST") return json("Method not allowed.", 405);
      if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") || "")) return json("Send JSON to import a PDF.", 415);
      const origin = request.headers.get("origin");
      if (origin) {
        try {
          if (new URL(origin).host !== (request.headers.get("host") || url.host)) return json("Cross-origin requests are not allowed.", 403);
        } catch { return json("Invalid request origin.", 403); }
      }
      return importPdf(request, env);
    }
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    const key = url.pathname === "/" ? "/index.html" : url.pathname;
    const asset = ASSETS[key];
    if (!asset) return new Response("Not found", { status: 404 });
    return new Response(request.method === "HEAD" ? null : asset.body, { headers: {
      "Content-Type": asset.type, "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      // Paths are stable across releases; force revalidation to avoid mixing versions.
      "Cache-Control": "no-cache",
    } });
  },
};
