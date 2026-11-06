import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

// Implements the small subset of the R2 interface used by ReadRoom. Each file
// is written through an atomic rename, and metadata updates are serialized.
export class FileBucket {
  constructor(root) {
    this.root = path.resolve(root);
    this.locks = new Map();
  }
  filePath(key) {
    if (typeof key !== "string" || !/^[a-zA-Z0-9/._-]+$/.test(key) || key.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Invalid storage key.");
    const resolved = path.resolve(this.root, ...key.split("/"));
    if (!resolved.startsWith(this.root + path.sep)) throw new Error("Invalid storage key.");
    return resolved;
  }
  async locked(key, operation) {
    const previous = this.locks.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    this.locks.set(key, next);
    try { return await next; } finally { if (this.locks.get(key) === next) this.locks.delete(key); }
  }
  async get(key) {
    let bytes;
    try { bytes = await readFile(this.filePath(key)); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
    const etag = createHash("sha256").update(bytes).digest("hex");
    return {
      key, etag, size: bytes.length,
      body: new Blob([bytes]).stream(),
      text: async () => bytes.toString("utf8"),
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  }
  async head(key) {
    try { const info = await stat(this.filePath(key)); return { key, size: info.size }; }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }
  async put(key, value, options = {}) {
    return this.locked(key, async () => {
      const file = this.filePath(key);
      const existing = await this.get(key);
      const condition = options.onlyIf;
      const ifNone = condition instanceof Headers ? condition.get("if-none-match") : null;
      if (ifNone === "*" && existing) return null;
      if (condition?.etagMatches && (!existing || existing.etag !== condition.etagMatches)) return null;
      const bytes = typeof value === "string" ? Buffer.from(value) : Buffer.from(value instanceof Blob ? await value.arrayBuffer() : value);
      await mkdir(path.dirname(file), { recursive: true });
      const temporary = `${file}.tmp-${randomUUID()}`;
      try {
        await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
        await rename(temporary, file);
      } catch (error) { await unlink(temporary).catch(() => {}); throw error; }
      return { key, etag: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
    });
  }
  async delete(keys) {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      await this.locked(key, async () => { try { await unlink(this.filePath(key)); } catch (error) { if (error.code !== "ENOENT") throw error; } });
    }
  }
  async list(options = {}) {
    const prefix = options.prefix || "";
    if (!prefix.endsWith("/")) throw new Error("Storage listings require a folder prefix.");
    const directory = this.filePath(prefix.slice(0, -1));
    let names;
    try { names = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === "ENOENT") return { objects: [], truncated: false }; throw error; }
    const keys = names.filter((entry) => entry.isFile() && !entry.name.includes(".tmp-")).map((entry) => prefix + entry.name).sort();
    const filtered = options.cursor ? keys.filter((key) => key > options.cursor) : keys;
    const selected = filtered.slice(0, Math.min(options.limit || 1000, 1000));
    const objects = await Promise.all(selected.map(async (key) => {
      const object = { key };
      if (options.include?.includes("customMetadata") && prefix === "books/meta/") {
        const item = await this.get(key);
        if (!item) return null;
        object.customMetadata = { record: await item.text() };
      }
      return object;
    }));
    const truncated = filtered.length > selected.length;
    return { objects: objects.filter(Boolean), truncated, ...(truncated ? { cursor: selected[selected.length - 1] } : {}) };
  }
}
