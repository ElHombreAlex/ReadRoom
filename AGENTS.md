# AGENTS.md

Instructions for an AI coding agent setting up, configuring, or changing ReadRoom.

ReadRoom is a self-hosted web app that turns PDFs into page-turning books. It has no dependencies, no login, and no cloud component. Everything lives in a local `data/` folder.

## TL;DR for the impatient agent

```sh
node --version          # must be 24 or newer
mkdir -p data
npm start               # or: docker compose up -d --build
# verify:
curl -s http://127.0.0.1:3000/api/books
```

A healthy response is JSON containing `books`, `libraryId`, and `maxPdfBytes`.

---

## 1. What this project is

- **Runtime:** Node.js 24+ (or Docker with `node:24-alpine`).
- **Dependencies:** none. `package.json` has no `dependencies` field. **Do not run `npm install`** and **do not add packages** unless the user explicitly asks. The design goal is a zero-install app.
- **Modules:** native ES modules throughout.
- **State:** entirely in `READROOM_DATA_DIR` (default `./data`), via `scripts/file-bucket.mjs`. No database.
- **Auth:** none, by design. See [§6](#6-hard-rules-do-not-break-these).

### Layout

| Path | Role |
| --- | --- |
| `src/index.html`, `src/app.js`, `src/style.css` | Browser UI. |
| `src/reader-model.js`, `src/swipe.js` | Pure page/spread logic and swipe handling. |
| `worker/index.js` | HTTP routing, `/api/import`, SSRF/DNS validation, size limits. |
| `worker/library.js` | Shelf, uploads, covers, progress, tombstones. |
| `scripts/server.mjs` | Node HTTP server wrapping the worker handler. |
| `scripts/build.mjs` | Produces `dist/server/index.js` with assets embedded. |
| `scripts/file-bucket.mjs` | Filesystem-backed storage (R2-compatible subset). |
| `vendor/` | Vendored PDF.js. Do not edit. |
| `tests/` | `node --test` suites, run against the built artifact. |

### Critical build detail

`scripts/build.mjs` writes `dist/server/index.js` as:

```js
const output = library + "\n" + worker.replace("__READROOM_ASSETS__", ...);
```

The two worker files are **concatenated into one module scope**. Consequences:

- Top-level `const`/`function` names in `worker/index.js` and `worker/library.js` **must not collide** — a duplicate name is a fatal syntax error at import time.
- They can share helpers freely (this is why `library.js` can call `maxPdfBytes()` and `formatBytes()` defined in `index.js`).
- `ASSETS` in `worker/index.js` is a build placeholder. It does not resolve if you import `worker/index.js` directly; tests import `dist/server/index.js`.

`scripts/server.mjs` runs the build on **every start** via `spawnSync`, then imports the result. Editing source never affects a running server until restart.

---

## 2. Set it up

Ask which the user prefers; Docker is safer for non-technical users.

### Option A — Docker

```sh
mkdir -p data                      # bind-mounted at /app/data
docker compose up -d --build       # visit http://localhost:3000
docker compose down                # stop
```

`data/` must be writable by the container user, **UID 1000**. If uploads fail with permission errors, fix ownership:

```sh
sudo chown -R 1000:1000 data
```

### Option B — Node.js

```sh
mkdir -p data
npm start                          # PORT=3000 HOST=0.0.0.0 by default
```

No install step is required. `npm run dev` starts the same server on `127.0.0.1:4173`; note there is **no file watcher**, so restart it after editing source.

### Option C — As a background service (Linux)

```ini
[Service]
WorkingDirectory=/absolute/path/to/ReadRoom
Environment=PORT=3000
Environment=HOST=127.0.0.1
Environment=READROOM_DATA_DIR=/absolute/path/to/readroom-data
ExecStart=/usr/bin/node /absolute/path/to/ReadRoom/scripts/server.mjs
Restart=on-failure
```

Prefer `HOST=127.0.0.1` and front it with a proxy or VPN. Include `NoNewPrivileges=true` and a tight `UMask`.

---

## 3. Verify it actually works

Do not report success without running these.

```sh
# 1. App is served
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/          # expect 200

# 2. Library API answers and reports the active size limit
curl -s http://127.0.0.1:3000/api/books | head -c 300
# expect {"books":[...],"libraryId":"...","maxPdfBytes":209715200}

# 3. Uploads are gated at the limit (rejected before anything is written)
curl -s -X PUT "http://127.0.0.1:3000/api/books/9f1c0a37-6b1e-4c8d-9b57-0a2d3e4f5a6b/file" \
  -H 'Content-Type: application/pdf' -H 'Content-Length: 999999999' \
  --data-binary 'x' -w ' [%{http_code}]\n'
# expect 413 — the advertised length is over the limit, so it is rejected
# before the body is read and nothing is written
```

A `413` on step 3 and a book count that did not change confirms the pipeline end-to-end without polluting the user's shelf.

Then run the test suite before declaring a code change done:

```sh
npm test          # runs build first, then all suites
npm run validate  # confirms the artifact is valid ESM exporting default.fetch
```

---

## 4. Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `3000` | |
| `HOST` | `0.0.0.0` | `127.0.0.1` for local-only. |
| `READROOM_DATA_DIR` | `./data` | Back this up; it is the whole library. |
| `READROOM_MAX_PDF_BYTES` | `209715200` | Import ceiling in bytes. |

### Changing the size limit

One source of truth, no rebuild required:

- `maxPdfBytes(env)` in `worker/index.js` resolves `READROOM_MAX_PDF_BYTES`; `formatBytes()` renders messages.
- `scripts/server.mjs` forwards `process.env.READROOM_MAX_PDF_BYTES` into the handler env; the Worker variant reads it from its `env` binding.
- `GET /api/books` returns `maxPdfBytes`, and `src/app.js` adopts it at load — it drives the upload guard, error text, and the "UP TO … MB" badge.

To raise it, set the variable (e.g. `Environment=READROOM_MAX_PDF_BYTES=536870912`) and restart. **Never hardcode a limit in a second place**; a previous revision had four copies that could disagree.

Memory guidance if the user asks for more: the server buffers roughly 2–3× the file size during upload, and the browser holds the entire PDF before parsing. Above ~200 MB, warn that large books should be read on a desktop, not a phone.

---

## 5. API surface

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/books` | Shelf plus `maxPdfBytes`. |
| `PUT` | `/api/books/:id/file` | Upload PDF bytes. Rejects non-PDF and oversize. |
| `PUT` | `/api/books/:id/cover` | Original-page cover (JPEG, 8 MB cap). |
| `PUT` / `DELETE` | `/api/books/:id/custom-cover` | User-chosen cover. |
| `PATCH` | `/api/books/:id/progress` | Reading position. |
| `DELETE` | `/api/books/:id` | Remove from shelf (leaves a tombstone). |
| `POST` | `/api/import` | `{"url": "https://…"}` — fetch a remote PDF server-side. |

Storage keys: `books/meta/<id>.json`, `books/files/<id>.pdf`, `books/covers/<id>.jpg`, custom cover versions, and tombstones. Documents are shared by every client pointing at the instance — there is no per-user state.

---

## 6. Hard rules — do not break these

1. **Never expose ReadRoom to the internet without authentication in front of it.** There is no login and the API is unauthenticated. If the user asks to "make it public", make them aware and recommend a proxy with auth or a VPN. Proxies must preserve the original `Host` header.
2. **Do not weaken the SSRF protections** in `/api/import`: `parseRemoteUrl`, `isPublicIPv4`, `isPublicIPv6`, redirect revalidation, and DNS pinning in `scripts/server.mjs`. They are covered by tests and are the main security boundary.
3. **Do not commit user data.** `data/`, `dist/`, and `*.pdf` are gitignored. Never add a book, a database, or a generated artifact to git.
4. **Do not add dependencies** without explicit approval; zero-dependency is a stated design property.
5. **Avoid top-level name collisions** between `worker/index.js` and `worker/library.js` (single concatenated scope).
6. **Keep changes compatible with Node 24** and the Cloudflare Worker variant (no Node-only built-ins inside `worker/`; `scripts/` may use them).
7. **Run `npm test` and `npm run validate`** before reporting done.

### Where the archive guarantee lives

The promise users care about is: *a book imported by link keeps working after the link dies.* This holds because `/api/import` returns the bytes, and the client immediately uploads them via `PUT /api/books/:id/file`, which stores them under `books/files/<id>.pdf`. **Opening a book reads `/api/books/:id/file` — never the original URL**, and the record does not store the source URL at all.

Do not "optimise" this into storing a URL and fetching lazily. That would silently destroy the feature.

---

## 7. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `413` uploading a modest PDF | Limit lower than expected; check `READROOM_MAX_PDF_BYTES` and confirm `GET /api/books` agrees. |
| Uploads fail with permission errors | Docker container is UID 1000; `chown -R 1000:1000 data`. |
| `EADDRINUSE` | Another process on `PORT`; set a different one. |
| Import returns "Could not verify the PDF host" | The host has no public A/AAAA record, or DNS-over-HTTPS is unreachable. |
| Import rejects a link that works in a browser | By design: only **direct public HTTP(S)** PDF URLs. No logins, no IP literals, no non-80/443 ports, no private networks. |
| Blank page after an edit | The server builds on start; restart it. A collision between the two worker files surfaces as a syntax error in the logs. |
| 404 on assets | `dist/` is stale or missing; `npm run build`. |

---

## 8. Reporting back

Tell the user: the URL to open, how to stop or restart it, how to change the size limit, and that their books live in the `data` folder and **should be backed up**, because nothing can re-download them.
