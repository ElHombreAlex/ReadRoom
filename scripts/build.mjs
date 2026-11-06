import { readFile, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inputs = {
  "/index.html": ["src/index.html", "text/html; charset=utf-8"],
  "/assets/style.css": ["src/style.css", "text/css; charset=utf-8"],
  "/assets/app.js": ["src/app.js", "text/javascript; charset=utf-8"],
  "/assets/reader-model.js": ["src/reader-model.js", "text/javascript; charset=utf-8"],
  "/assets/swipe.js": ["src/swipe.js", "text/javascript; charset=utf-8"],
  "/assets/pdf.min.mjs": ["vendor/pdf.min.mjs", "text/javascript; charset=utf-8"],
  "/assets/pdf.worker.min.mjs": ["vendor/pdf.worker.min.mjs", "text/javascript; charset=utf-8"],
};
const assets = {};
for (const [key, [file, type]] of Object.entries(inputs)) assets[key] = { type, body: await readFile(path.join(root, file), "utf8") };
const worker = await readFile(path.join(root, "worker/index.js"), "utf8");
const library = await readFile(path.join(root, "worker/library.js"), "utf8");
const output = library + "\n" + worker.replace("__READROOM_ASSETS__", () => JSON.stringify(assets));
await mkdir(path.join(root, "dist/server"), { recursive: true });
await mkdir(path.join(root, "dist/.openai"), { recursive: true });
await writeFile(path.join(root, "dist/server/index.js"), output);
await writeFile(path.join(root, "dist/.openai/hosting.json"), await readFile(path.join(root, ".openai/hosting.json")));
console.log("Built the ReadRoom Worker and its embedded assets.");
