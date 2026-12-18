# ReadRoom

ReadRoom turns a PDF into a book you can actually page through — with a page-turn, a cover on a shelf, and a bookmark that remembers exactly where you stopped.

Add a book from your computer, or paste a link and let ReadRoom fetch it. Either way, ReadRoom saves a copy of the whole file on your own machine and reads from that copy.

There is no account, no subscription, and no third party in the middle. ReadRoom runs on your computer and your books stay there.

## Why the copies matter

This is the most useful thing to understand about ReadRoom.

When you import a book — from a file **or from a link** — ReadRoom copies the entire PDF onto your machine. It never goes back to that link again. If the link dies tomorrow, the book still opens. Forever.

That is what makes ReadRoom handy for books that keep vanishing from the internet: once a book is on your shelf, it is yours.

> **The catch:** the copy on your machine is now the only copy. Nothing can re-download it for you. Please [back it up](#back-up-your-library).

## What you can do

- Keep a shelf of books, with cover art you choose.
- Turn pages by clicking the arrows, swiping, dragging, or using the arrow keys.
- Pick up exactly where you left off — on any device using the same ReadRoom.
- Read on a phone, tablet, or computer; the layout adapts to the screen.
- Download the original PDF, or an **offline flipbook**: a single HTML file that contains the book and the reader, and opens in any browser with no server at all.

## Installing it

ReadRoom is a small program you run on your own computer. There are two ways to do that. If the commands below look unfamiliar, pick Docker, or hand this page to an AI assistant — [there are instructions for that](#set-it-up-with-an-ai-agent).

You do not need to be a programmer, but you do need to be comfortable pasting commands into a terminal (on Mac: **Terminal**; on Windows: **PowerShell**).

### Option A — Docker (recommended)

First install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and make sure it is running.

Then, in this folder:

```sh
mkdir -p data
docker compose up -d --build
```

Open **http://localhost:3000** in your browser. That's it — ReadRoom is now running, and it will still be there after you restart your computer.

To stop it: `docker compose down`. To update it later: `docker compose up -d --build` again.

### Option B — without Docker

You need [Node.js](https://nodejs.org/) version 24 or newer. Then, in this folder:

```sh
npm start
```

Open **http://localhost:3000**. There are no dependencies to install first — nothing to download beyond Node itself.

### Opening it on your phone

On the same Wi-Fi as your computer, find your computer's local network address (something like `192.168.1.20`) and open `http://192.168.1.20:3000` on your phone. Your phone and computer will share the same shelf and the same reading positions.

## Using it

1. **Add a book.** Click **Add a book** and choose a PDF from your computer, or choose **From a link** and paste a direct link to a PDF. Books up to 200 MB are supported out of the box.
2. **Give it a cover.** Click **Cover** under any book to use a JPG, PNG, or WebP image, or to go back to the PDF's own first page.
3. **Read.** Open a book from the shelf and turn pages however you like. ReadRoom shows one page on a narrow screen and a two-page spread on a wide one, and always remembers your place.
4. **Take it with you.** **Download → Offline flipbook** saves the book as one HTML file you can keep and open anywhere. **Original PDF** gives you back the untouched file.

## Back up your library

Everything ReadRoom knows lives in one folder named `data`. Every book, every cover, every bookmark.

**Copy that folder somewhere safe now and then** — an external drive, your regular backup, wherever you keep important files. If you lose it, the books are gone, because ReadRoom cannot re-download them.

## Questions

**Does it need internet?**
Only to fetch a book from a link. Reading, and importing files from your computer, work with no connection at all.

**Can my phone and laptop share one shelf?**
Yes. Both open the same ReadRoom address, so they see the same books and your reading position follows you.

**How big can a book be?**
200 MB by default. It can be raised — see [the technical notes](#for-developers) — but very large books need a lot of memory and are best read on a computer rather than a phone.

**Is anyone else involved?**
No. There is no telemetry, no cloud sync, no outside service. Books you add from a link are downloaded by *your* machine.

**Can I read a book without ReadRoom running?**
Yes — use **Download → Offline flipbook** while the server is running. That file stands alone.

## One important warning: there is no login

ReadRoom has **no password and no accounts**. Anyone who can reach its web address can see your shelf and add or delete books.

That is fine on your own computer, and fine on your home Wi-Fi. It is **not** safe to open ReadRoom directly to the internet.

If you want to read from outside your home, put it behind something that requires a login — a reverse proxy such as Caddy or nginx with basic authentication, or a VPN like Tailscale. If you use a proxy, it must pass the original `Host` header through unchanged.

## For developers

ReadRoom is a zero-dependency Node.js 24+ application using ES modules. There is no build tooling to install.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on. |
| `HOST` | `0.0.0.0` | Interface to bind. Use `127.0.0.1` to keep it local-only. |
| `READROOM_DATA_DIR` | `./data` | Where the library lives. |
| `READROOM_MAX_PDF_BYTES` | `209715200` (200 MB) | Largest import accepted, in bytes. The app reports the active limit, so changing it needs no rebuild. |

In Docker, `./data` is mounted at `/app/data`; create it before starting and ensure it is writable by the container user (UID 1000).

### Commands

```sh
npm test        # build, then run the test suite
npm run build   # produce dist/server/index.js (assets embedded)
npm run validate
npm run dev     # development server on http://127.0.0.1:4173
```

`npm start` builds the single-file Worker and then serves it. No `npm install` is needed.

### Layout

- `src/` — the browser interface (`app.js`, `style.css`, `index.html`, reader and swipe helpers).
- `worker/index.js` — the HTTP handler and the remote-import logic, including URL and DNS validation.
- `worker/library.js` — the shelf, uploads, covers, and reading progress.
- `scripts/server.mjs` — runs the handler on Node and pins DNS for outbound fetches.
- `scripts/file-bucket.mjs` — local filesystem storage.
- `tests/` — run with the built artifact.

The build concatenates `worker/library.js` and `worker/index.js` into a single module, so **top-level names in those two files share one scope and must not collide.** A Cloudflare Worker variant is also produced for Sites; it validates DNS with Cloudflare DNS over HTTPS and has no private-network bindings. Do not add private-network bindings or expose the importer to untrusted clients without reviewing your deployment's network controls.

Books saved by older versions in a browser are copied to the server the first time that browser opens the updated app. Original browser copies are kept as a precaution. If a transfer fails, refresh that device to retry. A book removed from the shelf is not re-imported automatically from an old browser copy.

### Credits

PDF rendering uses [Mozilla PDF.js](https://mozilla.github.io/pdf.js/), licensed under Apache 2.0. The bundled license is in `vendor/PDFJS-LICENSE`.

## Set it up with an AI agent

If you use an AI assistant that can run commands on your computer (Claude Code, Codex, Cursor, and similar), point it at this repository and ask it to set ReadRoom up. The file [`AGENTS.md`](AGENTS.md) contains step-by-step instructions written for exactly that purpose, including how to install it, verify it works, change the size limit, and what it must not break.

## License

ReadRoom is free to use, change, and share under the [MIT License](LICENSE). Take it, fork it, host it for your friends — that is what it is for.
