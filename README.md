# ReadRoom

ReadRoom turns a PDF from a file or a direct URL into a page-turning book. It adapts to the screen, keeps books and reading positions in the browser, and can export a self-contained HTML flipbook or the original PDF.

## Run it yourself

With Docker:

```sh
docker compose up -d --build
```

Visit `http://localhost:3000`. To open it on a phone or tablet on the same network, use the server's local network address and port `3000`. Stop it with `docker compose down`.

Or, with Node.js 24 or newer:

```sh
npm start
```

`PORT` defaults to `3000` and `HOST` defaults to `0.0.0.0`; set them as needed. For development, `npm run dev` binds only to `127.0.0.1:4173`. The server builds the single-file Worker before starting, without installing npm packages.

ReadRoom has no built-in login. Keep it on a trusted network, or put it behind an authenticated HTTPS reverse proxy before exposing it to the internet. If a proxy is used, preserve the original `Host` header.

## Use

1. Select **Add a book** and choose a PDF, or select **Import a link** and enter a direct PDF URL. Files up to 32 MB are supported.
2. Select **Cover** below any book to choose a JPG, PNG, or WebP image. It appears on the shelf and as a front cover in the reader; the cover dialog can restore the PDF's original first page.
3. Open a book from the shelf. Use the arrows, swipe or drag a page, keyboard arrow keys, or the page control. The reader displays one page on narrow screens and a spread on larger screens. Each shelf card shows the current page and progress through the PDF.
4. Select **Download → Offline flipbook** to save a single HTML file containing the book, its custom cover, and reader. Open that file in a browser that supports local HTML and JavaScript. Some mobile file managers preview HTML rather than running it; a compatible local HTML viewer may be needed. **Original PDF** downloads the unmodified document.

Imported files, covers, and reading positions are stored in the current browser on the current device. They are not synced between devices; clearing browser storage removes the local shelf. File imports stay on the device. For a URL import, the server fetches the requested PDF and returns it to the browser; it does not store the book on disk.

Remote import accepts public HTTP(S) URLs, checks redirects and file size, and rejects private-address destinations. The Node server validates and pins the DNS result for each connection. A Cloudflare Worker version is also built for Sites; it validates DNS with Cloudflare DNS over HTTPS and has no private-network bindings. Do not add private-network bindings or expose the proxy to untrusted clients without reviewing your deployment's network controls.

## Development and checks

```sh
npm test
npm run build
npm run validate
```

`src/` contains the browser interface. `worker/index.js` contains the HTTP handler and remote import logic. `scripts/server.mjs` runs the handler on Node. The build embeds the interface and vendored PDF.js assets in `dist/server/index.js` for a Worker deployment.

PDF rendering uses [Mozilla PDF.js](https://mozilla.github.io/pdf.js/), licensed under Apache 2.0. The bundled license is in `vendor/PDFJS-LICENSE`.
