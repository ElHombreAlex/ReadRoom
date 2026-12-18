# ReadRoom

ReadRoom turns a PDF from a file or a direct URL into a page-turning book. It adapts to the screen, keeps a shared library and reading positions on the server, and can export a self-contained HTML flipbook or the original PDF.

## Run it yourself

With Docker:

```sh
mkdir -p data
docker compose up -d --build
```

Visit `http://localhost:3000`. To open it on a phone or tablet on the same network, use the server's local network address and port `3000`. Stop it with `docker compose down`.

Or, with Node.js 24 or newer:

```sh
npm start
```

`PORT` defaults to `3000` and `HOST` defaults to `0.0.0.0`; set them as needed. `READROOM_DATA_DIR` chooses the library folder and defaults to `./data`. `READROOM_MAX_PDF_BYTES` sets the maximum import size in bytes and defaults to `209715200` (200 MB); the app reports the active limit, so changing it needs no rebuild. In Docker, `./data` is mounted at `/app/data`; create it before starting and ensure it is writable by the container's user (UID 1000). For development, `npm run dev` binds only to `127.0.0.1:4173`. The server builds the single-file Worker before starting, without installing npm packages.

ReadRoom has no built-in login. Keep it on a trusted network, or put it behind an authenticated HTTPS reverse proxy before exposing it to the internet. If a proxy is used, preserve the original `Host` header.

## Use

1. Select **Add a book** and choose a PDF, or select **Import a link** and enter a direct PDF URL. Files up to 200 MB are supported by default; raise `READROOM_MAX_PDF_BYTES` for larger books. Very large books need enough memory in both the browser and the server, so they are best opened on a desktop.
2. Select **Cover** below any book to choose a JPG, PNG, or WebP image. It appears on the shelf and as a front cover in the reader; the cover dialog can restore the PDF's original first page.
3. Open a book from the shelf. Use the arrows, swipe or drag a page, keyboard arrow keys, or the page control. The reader displays one page on narrow screens and a spread on larger screens. Each shelf card shows the current page and progress through the PDF.
4. Select **Download → Offline flipbook** to save a single HTML file containing the book, its custom cover, and reader. Open that file in a browser that supports local HTML and JavaScript. Some mobile file managers preview HTML rather than running it; a compatible local HTML viewer may be needed. **Original PDF** downloads the unmodified document.

Imported PDFs, covers, and reading positions are stored on the server and shared by devices using that same ReadRoom instance. The original PDFs are in `data/books/files/`, with generated filenames; covers and metadata are in the other folders under `data/books/`. Back up the whole `data` folder to preserve the library. The private hosted preview uses its own persistent storage, separate from a self-hosted server.

Books saved by older versions in a browser are copied to the server the first time that browser opens the updated app. Original browser copies are kept as a precaution. If a transfer fails, refresh that device to retry. A book removed from the shared shelf is not re-imported automatically from an old browser copy. URL imports are fetched through the server and then saved to the shared library.

Remote import accepts public HTTP(S) URLs, checks redirects and file size, and rejects private-address destinations. The Node server validates and pins the DNS result for each connection. A Cloudflare Worker version is also built for Sites; it validates DNS with Cloudflare DNS over HTTPS and has no private-network bindings. Do not add private-network bindings or expose the proxy to untrusted clients without reviewing your deployment's network controls.

## Development and checks

```sh
npm test
npm run build
npm run validate
```

`src/` contains the browser interface. `worker/index.js` contains the HTTP handler and remote import logic. `scripts/server.mjs` runs the handler on Node. The build embeds the interface and vendored PDF.js assets in `dist/server/index.js` for a Worker deployment.

PDF rendering uses [Mozilla PDF.js](https://mozilla.github.io/pdf.js/), licensed under Apache 2.0. The bundled license is in `vendor/PDFJS-LICENSE`.
