// ReadRoom's shared library uses the same small object-store interface for a
// local server directory and the private hosted Site's R2 bucket.
const LIBRARY_PREFIX = "books/meta/";
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_BOOK_METADATA_BYTES = 8192;
const BOOK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bookKeys = {
  metadata: (id) => `books/meta/${id}.json`,
  file: (id) => `books/files/${id}.pdf`,
  cover: (id) => `books/covers/${id}.jpg`,
  custom: (id, version) => `books/custom/${id}/${version}.jpg`,
  tombstone: (id) => `books/deleted/${id}.json`,
};

class LibraryError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
function libraryJson(value, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}
function publicBook(record) {
  return {
    id: record.id, title: record.title, pageCount: record.pageCount,
    addedAt: record.addedAt, lastPage: record.lastPage,
    lastVisiblePage: record.lastVisiblePage, lastReadAt: record.lastReadAt,
    cover: record.coverVersion ? `/api/books/${record.id}/cover?v=${encodeURIComponent(record.coverVersion)}` : null,
    customCover: record.customCoverVersion ? `/api/books/${record.id}/custom-cover?v=${encodeURIComponent(record.customCoverVersion)}` : null,
  };
}
function contentType(request, expected) {
  if ((request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase() !== expected) throw new LibraryError(`Expected ${expected}.`, 415);
}
async function limitedBody(request, limit) {
  const advertised = Number(request.headers.get("content-length"));
  if (Number.isFinite(advertised) && advertised > limit) throw new LibraryError(`That file is larger than the ${formatBytes(limit)} limit.`, 413);
  if (!request.body) throw new LibraryError("The request is empty.");
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) { await reader.cancel(); throw new LibraryError(`That file is larger than the ${formatBytes(limit)} limit.`, 413); }
    chunks.push(value);
  }
  if (!length) throw new LibraryError("The request is empty.");
  return new Blob(chunks);
}
async function readLibraryJson(request) {
  contentType(request, "application/json");
  try { return JSON.parse(await (await limitedBody(request, MAX_BOOK_METADATA_BYTES)).text()); }
  catch (error) { if (error instanceof LibraryError) throw error; throw new LibraryError("Invalid book information."); }
}
async function readBookRecord(bucket, id) {
  const object = await bucket.get(bookKeys.metadata(id));
  if (!object) return null;
  return { object, record: JSON.parse(await object.text()) };
}
async function writeBookRecord(bucket, record, onlyIf) {
  const text = JSON.stringify(record);
  return bucket.put(bookKeys.metadata(record.id), text, { customMetadata: { record: text }, ...(onlyIf ? { onlyIf } : {}) });
}
async function mutateBookRecord(bucket, id, update) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const found = await readBookRecord(bucket, id);
    if (!found) throw new LibraryError("That book is no longer on the shelf.", 404);
    const next = update({ ...found.record });
    if (!next) return found.record;
    const saved = await writeBookRecord(bucket, next, { etagMatches: found.object.etag });
    if (saved) return next;
  }
  throw new LibraryError("The book changed on another device. Please try again.", 409);
}
async function listLibrary(bucket) {
  const books = [];
  let cursor;
  do {
    const page = await bucket.list({ prefix: LIBRARY_PREFIX, include: ["customMetadata"], limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const item of page.objects) {
      let text = item.customMetadata?.record;
      if (!text) { const object = await bucket.get(item.key); if (!object) continue; text = await object.text(); }
      try { books.push(publicBook(JSON.parse(text))); } catch { /* Ignore incomplete or corrupt metadata. */ }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return books.sort((a, b) => b.addedAt - a.addedAt);
}
async function libraryIdentity(bucket) {
  const key = "library/identity.json";
  let object = await bucket.get(key);
  if (!object) {
    const identity = { id: crypto.randomUUID() };
    const created = await bucket.put(key, JSON.stringify(identity), { onlyIf: new Headers({ "If-None-Match": "*" }) });
    if (created) return identity.id;
    object = await bucket.get(key);
  }
  const identity = JSON.parse(await object.text());
  if (!BOOK_ID_PATTERN.test(identity.id || "")) throw new Error("Invalid library identity.");
  return identity.id;
}
function validPage(value, maximum, minimum = 0) {
  return Number.isInteger(value) && value >= minimum && value <= maximum;
}
async function readImage(request) {
  contentType(request, "image/jpeg");
  const image = await limitedBody(request, MAX_IMAGE_BYTES);
  const signature = new Uint8Array(await image.slice(0, 3).arrayBuffer());
  if (signature[0] !== 0xff || signature[1] !== 0xd8 || signature[2] !== 0xff) throw new LibraryError("The cover must be a JPEG image.");
  return image;
}
async function removeCustomVersions(bucket, id) {
  let cursor;
  do {
    const page = await bucket.list({ prefix: `books/custom/${id}/`, limit: 1000, ...(cursor ? { cursor } : {}) });
    if (page.objects.length) await bucket.delete(page.objects.map((item) => item.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
async function handleLibraryRequest(request, env) {
  try {
    const bucket = env.BUCKET;
    if (!bucket) throw new LibraryError("Server storage is not configured.", 503);
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") {
      const origin = request.headers.get("origin");
      if (origin) {
        let host;
        try { host = new URL(origin).host; } catch { throw new LibraryError("Invalid request origin.", 403); }
        if (host !== (request.headers.get("host") || url.host)) throw new LibraryError("Cross-origin requests are not allowed.", 403);
      }
    }
    if (url.pathname === "/api/books") {
      if (request.method !== "GET") throw new LibraryError("Method not allowed.", 405);
      const [books, libraryId] = await Promise.all([listLibrary(bucket), libraryIdentity(bucket)]);
      return libraryJson({ books, libraryId, maxPdfBytes: maxPdfBytes(env) });
    }
    const match = /^\/api\/books\/([^/]+)(?:\/(file|cover|custom-cover|progress))?$/.exec(url.pathname);
    if (!match || !BOOK_ID_PATTERN.test(match[1])) throw new LibraryError("Book not found.", 404);
    const id = match[1].toLowerCase();
    const part = match[2] || "";
    if (request.method === "PUT" && part === "file") {
      if (await bucket.head(bookKeys.tombstone(id))) throw new LibraryError("This book was removed from the shared shelf.", 410);
      if (await bucket.head(bookKeys.metadata(id))) throw new LibraryError("This book is already on the shelf.", 409);
      contentType(request, "application/pdf");
      const file = await limitedBody(request, maxPdfBytes(env));
      if (!new TextDecoder().decode(await file.slice(0, 1024).arrayBuffer()).includes("%PDF-")) throw new LibraryError("This file is not a PDF.");
      await bucket.put(bookKeys.file(id), file, { httpMetadata: { contentType: "application/pdf" } });
      return libraryJson({ saved: true });
    }
    if (request.method === "PUT" && part === "cover") {
      if (await bucket.head(bookKeys.metadata(id))) throw new LibraryError("The original cover already exists.", 409);
      if (await bucket.head(bookKeys.tombstone(id))) throw new LibraryError("This book was removed from the shared shelf.", 410);
      if (!await bucket.head(bookKeys.file(id))) throw new LibraryError("Upload the PDF first.", 409);
      await bucket.put(bookKeys.cover(id), await readImage(request), { httpMetadata: { contentType: "image/jpeg" } });
      return libraryJson({ saved: true });
    }
    if (request.method === "PUT" && part === "custom-cover") {
      if (await bucket.head(bookKeys.tombstone(id))) throw new LibraryError("This book was removed from the shared shelf.", 410);
      const image = await readImage(request);
      const existing = await readBookRecord(bucket, id);
      if (!existing) {
        if (!await bucket.head(bookKeys.file(id))) throw new LibraryError("Upload the PDF first.", 409);
        await bucket.put(bookKeys.custom(id, "staged"), image, { httpMetadata: { contentType: "image/jpeg" } });
        return libraryJson({ saved: true });
      }
      const version = crypto.randomUUID();
      await bucket.put(bookKeys.custom(id, version), image, { httpMetadata: { contentType: "image/jpeg" } });
      let oldVersion;
      let updated;
      try {
        updated = await mutateBookRecord(bucket, id, (record) => {
          oldVersion = record.customCoverVersion;
          record.customCoverVersion = version;
          if (!record.lastReadAt && record.lastPage <= 1) { record.lastPage = 0; record.lastVisiblePage = 0; }
          return record;
        });
      } catch (error) { await bucket.delete(bookKeys.custom(id, version)).catch(() => {}); throw error; }
      if (oldVersion && oldVersion !== version) await bucket.delete(bookKeys.custom(id, oldVersion)).catch((error) => console.error("Unable to remove an old cover:", error));
      return libraryJson(publicBook(updated));
    }
    if (request.method === "PUT" && !part) {
      const input = await readLibraryJson(request);
      if (await bucket.head(bookKeys.tombstone(id))) throw new LibraryError("This book was removed from the shared shelf.", 410);
      if (!await bucket.head(bookKeys.file(id))) throw new LibraryError("Upload the PDF first.", 409);
      const title = typeof input.title === "string" ? input.title.trim() : "";
      const count = input.pageCount;
      if (!title || title.length > 140 || /[\x00-\x1f]/.test(title) || !Number.isInteger(count) || count < 1 || count > 100000) throw new LibraryError("Invalid book title or page count.");
      const hasCustom = input.hasCustomCover === true;
      if (hasCustom && !await bucket.head(bookKeys.custom(id, "staged"))) throw new LibraryError("The custom cover is missing.", 409);
      const minimum = hasCustom ? 0 : 1;
      const lastPage = validPage(input.lastPage, count, minimum) ? input.lastPage : minimum;
      const lastVisible = validPage(input.lastVisiblePage, count, 0) ? input.lastVisiblePage : lastPage;
      const record = { id, title, pageCount: count, addedAt: Number.isFinite(input.addedAt) ? input.addedAt : Date.now(), lastPage, lastVisiblePage: lastVisible, lastReadAt: Number.isFinite(input.lastReadAt) ? input.lastReadAt : null, coverVersion: await bucket.head(bookKeys.cover(id)) ? "original" : null, customCoverVersion: hasCustom ? "staged" : null };
      const created = await writeBookRecord(bucket, record, new Headers({ "If-None-Match": "*" }));
      if (!created) throw new LibraryError("This book is already on the shelf.", 409);
      if (await bucket.head(bookKeys.tombstone(id))) { await bucket.delete(bookKeys.metadata(id)); throw new LibraryError("This book was removed from the shared shelf.", 410); }
      return libraryJson(publicBook(record), 201);
    }
    if (request.method === "PATCH" && part === "progress") {
      const input = await readLibraryJson(request);
      const updated = await mutateBookRecord(bucket, id, (record) => {
        if (input.onlyIfUnread && record.lastReadAt) return null;
        const minimum = record.customCoverVersion ? 0 : 1;
        if (!validPage(input.lastPage, record.pageCount, 0) || !validPage(input.lastVisiblePage, record.pageCount, 0)) throw new LibraryError("Invalid page number.");
        record.lastPage = Math.max(minimum, input.lastPage);
        record.lastVisiblePage = Math.max(minimum, input.lastVisiblePage);
        record.lastReadAt = Date.now();
        return record;
      });
      return libraryJson(publicBook(updated));
    }
    if (request.method === "DELETE" && part === "custom-cover") {
      let oldVersion;
      const updated = await mutateBookRecord(bucket, id, (record) => {
        oldVersion = record.customCoverVersion;
        record.customCoverVersion = null;
        if (record.lastPage === 0) record.lastPage = 1;
        if (record.lastVisiblePage === 0) record.lastVisiblePage = 1;
        return record;
      });
      if (oldVersion) await bucket.delete(bookKeys.custom(id, oldVersion)).catch((error) => console.error("Unable to remove an old cover:", error));
      return libraryJson(publicBook(updated));
    }
    if (request.method === "DELETE" && !part) {
      if (!await bucket.head(bookKeys.metadata(id)) && !await bucket.head(bookKeys.tombstone(id))) throw new LibraryError("Book not found.", 404);
      await bucket.put(bookKeys.tombstone(id), JSON.stringify({ deletedAt: Date.now() }));
      await bucket.delete(bookKeys.metadata(id));
      await Promise.all([bucket.delete([bookKeys.file(id), bookKeys.cover(id)]), removeCustomVersions(bucket, id)]);
      return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
    }
    if (request.method === "GET" && !part) {
      const found = await readBookRecord(bucket, id);
      if (!found) throw new LibraryError("Book not found.", 404);
      return libraryJson(publicBook(found.record));
    }
    if ((request.method === "GET" || request.method === "HEAD") && ["file", "cover", "custom-cover"].includes(part)) {
      const found = await readBookRecord(bucket, id);
      if (!found) throw new LibraryError("Book not found.", 404);
      const key = part === "file" ? bookKeys.file(id) : part === "cover" ? bookKeys.cover(id) : found.record.customCoverVersion && bookKeys.custom(id, found.record.customCoverVersion);
      if (!key) throw new LibraryError("Cover not found.", 404);
      const object = await bucket.get(key);
      if (!object) throw new LibraryError("File not found.", 404);
      return new Response(request.method === "HEAD" ? null : object.body, { headers: { "Content-Type": part === "file" ? "application/pdf" : "image/jpeg", "Content-Length": String(object.size), "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
    }
    throw new LibraryError("Method not allowed.", 405);
  } catch (error) {
    if (!(error instanceof LibraryError)) console.error("Shared library error:", error);
    return libraryJson({ error: error instanceof LibraryError ? error.message : "The server could not access the library." }, error.status || 500);
  }
}
