import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { lookup } from "node:dns";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";
import { FileBucket } from "./file-bucket.mjs";
import path from "node:path";

const build = spawnSync(process.execPath, ["scripts/build.mjs"], { stdio: "inherit" });
if (build.status) process.exit(build.status);
const { default: worker, isPublicIPv4, isPublicIPv6 } = await import("../dist/server/index.js");
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "0.0.0.0";
const dataDirectory = path.resolve(process.env.READROOM_DATA_DIR || "data");
const bucket = new FileBucket(dataDirectory);

// Resolve and validate inside the actual connection's lookup callback, preventing
// a host from swapping to a private IP between validation and connection.
function pinnedFetch(target, options) {
  return new Promise((resolve, reject) => {
    const url = new URL(target);
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: "GET", headers: options.headers, signal: options.signal,
      agent: false, autoSelectFamily: false,
      lookup(name, _options, callback) {
        lookup(name, { all: true, verbatim: true }, (error, addresses) => {
          if (error) return callback(error);
          if (!addresses.length || addresses.some(({ address, family }) => family === 4 ? !isPublicIPv4(address) : family === 6 ? !isPublicIPv6(address) : true)) {
            return callback(new Error("The link must resolve to a public internet address."));
          }
          callback(null, addresses[0].address, addresses[0].family);
        });
      },
    }, (response) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) value.forEach((item) => headers.append(name, item));
        else if (value !== undefined) headers.set(name, value);
      }
      const noBody = [204, 205, 304].includes(response.statusCode);
      resolve(new Response(noBody ? null : Readable.toWeb(response), { status: response.statusCode, headers }));
    });
    request.on("error", reject);
    request.end();
  });
}

createHttpServer(async (incoming, outgoing) => {
  try {
    if (incoming.url?.startsWith("/api/") && incoming.headers.origin) {
      const origin = new URL(incoming.headers.origin);
      if (origin.host !== incoming.headers.host) {
        outgoing.writeHead(403).end("Cross-origin requests are not allowed.");
        return;
      }
    }
    const init = { method: incoming.method, headers: incoming.headers };
    if (!["GET", "HEAD"].includes(incoming.method)) {
      init.body = Readable.toWeb(incoming);
      init.duplex = "half";
    }
    const request = new Request(`http://localhost:${port}${incoming.url}`, init);
    const response = await worker.fetch(request, { pinnedDns: true, outboundFetch: pinnedFetch, BUCKET: bucket, READROOM_MAX_PDF_BYTES: process.env.READROOM_MAX_PDF_BYTES });
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(outgoing); else outgoing.end();
  } catch (error) {
    console.error("Request failed:", error.message);
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end("Unable to serve the request.");
  }
}).listen(port, host, () => console.log(`ReadRoom is ready on http://${host}:${port} (library: ${dataDirectory})`));
