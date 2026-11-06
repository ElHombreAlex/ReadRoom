import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import worker from "../dist/server/index.js";
import { FileBucket } from "../scripts/file-bucket.mjs";

const pdf = new TextEncoder().encode("%PDF-1.7\nA test book\n%%EOF");
const cover = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 0xff, 0xd9]);
const alternateCover = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 3, 4, 0xff, 0xd9]);

async function fixture(t) {
  const temporaryRoot = path.resolve(process.cwd());
  const root = await mkdtemp(path.join(temporaryRoot, ".readroom-library-test-"));
  t.after(async () => {
    if (!path.resolve(root).toLowerCase().startsWith((temporaryRoot + path.sep).toLowerCase())) throw new Error("Unexpected test cleanup path.");
    await rm(root, { recursive: true, force: true });
  });
  return { root, bucket: new FileBucket(root) };
}
function call(bucket, method, pathname, body, type) {
  const headers = type ? { "Content-Type": type } : {};
  return worker.fetch(new Request(`http://readroom.test${pathname}`, { method, headers, ...(body === undefined ? {} : { body }) }), { BUCKET: bucket });
}
async function createBook(bucket, id, options = {}) {
  const base = `/api/books/${id}`;
  assert.equal((await call(bucket, "PUT", `${base}/file`, pdf, "application/pdf")).status, 200);
  assert.equal((await call(bucket, "PUT", `${base}/cover`, cover, "image/jpeg")).status, 200);
  if (options.custom) assert.equal((await call(bucket, "PUT", `${base}/custom-cover`, alternateCover, "image/jpeg")).status, 200);
  const metadata = { title: "A shared book", pageCount: 100, lastPage: options.custom ? 0 : 1, lastVisiblePage: options.custom ? 0 : 1, addedAt: 1234, hasCustomCover: Boolean(options.custom) };
  assert.equal((await call(bucket, "PUT", base, JSON.stringify(metadata), "application/json")).status, 201);
}

test("a server library persists files, covers and progress across independent clients and restarts", async (t) => {
  const { root, bucket } = await fixture(t);
  const id = randomUUID();
  const base = `/api/books/${id}`;
  await createBook(bucket, id, { custom: true });
  assert.deepEqual(new Uint8Array(await readFile(path.join(root, "books", "files", `${id}.pdf`))), pdf);
  const otherClient = new FileBucket(root);
  const shelf = await (await call(otherClient, "GET", "/api/books")).json();
  const originalIdentity = shelf.libraryId;
  assert.equal(shelf.books.length, 1);
  assert.equal(shelf.books[0].title, "A shared book");
  assert.ok(shelf.books[0].customCover);
  assert.deepEqual(new Uint8Array(await (await call(otherClient, "GET", `${base}/file`)).arrayBuffer()), pdf);
  assert.deepEqual(new Uint8Array(await (await call(otherClient, "GET", `${base}/custom-cover`)).arrayBuffer()), alternateCover);
  const progress = { lastPage: 42, lastVisiblePage: 43 };
  assert.equal((await call(bucket, "PATCH", `${base}/progress`, JSON.stringify(progress), "application/json")).status, 200);
  const reloaded = await (await call(new FileBucket(root), "GET", base)).json();
  assert.equal((await (await call(new FileBucket(root), "GET", "/api/books")).json()).libraryId, originalIdentity);
  assert.equal(reloaded.lastPage, 42);
  assert.equal(reloaded.lastVisiblePage, 43);
  assert.ok(reloaded.lastReadAt);
  await call(otherClient, "PATCH", `${base}/progress`, JSON.stringify({ lastPage: 1, lastVisiblePage: 1, onlyIfUnread: true }), "application/json");
  assert.equal((await (await call(bucket, "GET", base)).json()).lastPage, 42);
});

test("simultaneous cover and progress changes are merged rather than lost", async (t) => {
  const { bucket } = await fixture(t);
  const id = randomUUID();
  const base = `/api/books/${id}`;
  await createBook(bucket, id);
  const [progress, changedCover] = await Promise.all([
    call(bucket, "PATCH", `${base}/progress`, JSON.stringify({ lastPage: 70, lastVisiblePage: 71 }), "application/json"),
    call(bucket, "PUT", `${base}/custom-cover`, alternateCover, "image/jpeg"),
  ]);
  assert.equal(progress.status, 200);
  assert.equal(changedCover.status, 200);
  const book = await (await call(bucket, "GET", base)).json();
  assert.equal(book.lastPage, 70);
  assert.equal(book.lastVisiblePage, 71);
  assert.ok(book.customCover);
  assert.deepEqual(new Uint8Array(await (await call(bucket, "GET", `${base}/custom-cover`)).arrayBuffer()), alternateCover);
});

test("removed books cannot be resurrected by a stale browser migration", async (t) => {
  const { bucket } = await fixture(t);
  const id = randomUUID();
  const base = `/api/books/${id}`;
  await createBook(bucket, id);
  assert.equal((await call(bucket, "DELETE", base)).status, 204);
  assert.deepEqual((await (await call(bucket, "GET", "/api/books")).json()).books, []);
  assert.equal((await call(bucket, "PUT", `${base}/file`, pdf, "application/pdf")).status, 410);
  assert.equal((await call(bucket, "GET", `${base}/file`)).status, 404);
});

test("the library rejects invalid IDs and non-PDF uploads", async (t) => {
  const { bucket } = await fixture(t);
  assert.equal((await call(bucket, "GET", "/api/books/not-an-id")).status, 404);
  assert.equal((await call(bucket, "PUT", `/api/books/${randomUUID()}/file`, "not a PDF", "application/pdf")).status, 400);
  assert.equal((await call(bucket, "PUT", `/api/books/${randomUUID()}/file`, pdf, "text/plain")).status, 415);
  const missingStorage = await worker.fetch(new Request("http://readroom.test/api/books"));
  assert.equal(missingStorage.status, 503);
});
