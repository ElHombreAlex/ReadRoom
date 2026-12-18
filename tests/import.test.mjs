import test from "node:test";
import assert from "node:assert/strict";
import worker, { isPublicIPv4, isPublicIPv6, parseRemoteUrl } from "../dist/server/index.js";

function request(body) {
  return new Request("https://readroom.example/api/import", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}
function run(body, outboundFetch, env = {}) {
  return worker.fetch(request(body), { pinnedDns: true, outboundFetch, ...env });
}

test("only public web URLs are accepted", () => {
  assert.equal(parseRemoteUrl("https://example.org/book.pdf#page=1").href, "https://example.org/book.pdf");
  for (const url of ["file:///tmp/a.pdf", "http://localhost/a.pdf", "http://127.0.0.1/a.pdf", "https://user:pass@example.org/a", "http://printer.local/a", "https://example.org:8080/a"]) {
    assert.throws(() => parseRemoteUrl(url));
  }
  assert.equal(isPublicIPv4("8.8.8.8"), true);
  for (const address of ["127.0.0.1", "169.254.169.254", "192.168.1.2", "10.0.0.1", "100.64.0.1"]) assert.equal(isPublicIPv4(address), false);
  assert.equal(isPublicIPv6("2606:4700:4700::1111"), true);
  for (const address of ["::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1"]) assert.equal(isPublicIPv6(address), false);
});

test("a PDF response is returned intact", async () => {
  const sample = "%PDF-1.7\nexample\n%%EOF";
  const response = await run({ url: "https://example.org/book.pdf" }, async () => new Response(sample, { headers: { "content-type": "application/pdf" } }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/pdf");
  assert.equal(await response.text(), sample);
});

test("redirects are revalidated and cannot point to a private destination", async () => {
  let calls = 0;
  const response = await run({ url: "https://example.org/book.pdf" }, async () => {
    calls++;
    return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/private" } });
  });
  assert.equal(response.status, 400);
  assert.equal(calls, 1);
  assert.match((await response.json()).error, /public HTTP/);
});

test("an HTML page and an oversized response are rejected", async () => {
  const html = await run({ url: "https://example.org/book.pdf" }, async () => new Response("<html>not a PDF</html>"));
  assert.match((await html.json()).error, /did not return a PDF/);
  const large = await run({ url: "https://example.org/book.pdf" }, async () => new Response("x", { headers: { "content-length": String(33 * 1024 * 1024) } }), { READROOM_MAX_PDF_BYTES: String(32 * 1024 * 1024) });
  assert.match((await large.json()).error, /32 MB/);
});

test("the import ceiling follows READROOM_MAX_PDF_BYTES", async () => {
  const advertised = async () => new Response("%PDF-1.7\n%%EOF", { headers: { "content-length": String(40 * 1024 * 1024) } });
  const tightened = await run({ url: "https://example.org/book.pdf" }, advertised, { READROOM_MAX_PDF_BYTES: String(32 * 1024 * 1024) });
  assert.match((await tightened.json()).error, /32 MB/);
  const raised = await run({ url: "https://example.org/book.pdf" }, advertised, { READROOM_MAX_PDF_BYTES: String(64 * 1024 * 1024) });
  assert.equal(raised.status, 200);
});

test("oversized import requests are rejected before any outgoing fetch", async () => {
  const response = await run({ url: "https://example.org/" + "a".repeat(9000) }, async () => { throw new Error("Unexpected fetch"); });
  assert.equal(response.status, 413);
});

test("the worker serves the app and blocks unsupported methods", async () => {
  const page = await worker.fetch(new Request("https://readroom.example/"));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Make room/);
  const unsupported = await worker.fetch(new Request("https://readroom.example/api/import"));
  assert.equal(unsupported.status, 405);
  const wrongType = await worker.fetch(new Request("https://readroom.example/api/import", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }));
  assert.equal(wrongType.status, 415);
  const crossOrigin = await worker.fetch(new Request("https://readroom.example/api/import", { method: "POST", headers: { "content-type": "application/json", origin: "https://other.example" }, body: "{}" }));
  assert.equal(crossOrigin.status, 403);
});
