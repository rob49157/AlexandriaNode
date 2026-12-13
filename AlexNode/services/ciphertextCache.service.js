// Encrypted books kept on this server's disk, so opening a book again does not
// download it from Arweave nodes again (KEY-BINDING.md R10).
//
// Before the server opened books, the browser cached the ciphertext itself
// (GET /api/storage/:hash/data is `immutable`). Now every open happens here, so
// without this each one would pull up to 150 MiB from the network.
//
// Safe to keep on disk: it is the public ciphertext anyone can read off Arweave,
// useless without `k`. Integrity: fetchEncrypted proof-checks every chunk on the
// way in, and a file altered on disk later fails the AES-GCM tag when the book
// is opened; the open route then forgets it and fetches once more.
//
// Least recently used files are deleted once the folder passes its size limit.
// Readers asking for the same book at the same moment share one download.

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const { fetchEncrypted, isValidArweaveHash } = require('../controller/arweave');

const MiB = 1024 * 1024;
const STALE_TMP_MS = 60 * 60_000;

/**
 * @param {object} o
 * @param {string} o.dir
 * @param {number} o.maxBytes   0 turns the disk cache off (downloads are still shared)
 * @param {(hash: string, opts: object) => Promise<Buffer>} [o.fetch]
 * @param {(message: string) => void} [o.warn]
 */
function createCiphertextCache({ dir, maxBytes, fetch = fetchEncrypted, warn = (m) => console.warn(m) }) {
  const inflight = new Map();
  const fileFor = (hash) => path.join(dir, `${hash}.bin`);

  async function readCached(hash) {
    if (!maxBytes) return null;
    const file = fileFor(hash);
    try {
      const data = await fs.readFile(file);
      const now = new Date();
      fs.utimes(file, now, now).catch(() => {}); // recently used: evicted last
      return data;
    } catch (err) {
      if (err.code !== 'ENOENT') warn(`[open] could not read the cached ciphertext of ${hash} (${err.code || err.message})`);
      return null;
    }
  }

  async function evict() {
    const files = [];
    for (const name of await fs.readdir(dir)) {
      const full = path.join(dir, name);
      try {
        const st = await fs.stat(full);
        if (name.endsWith('.tmp')) {
          if (Date.now() - st.mtimeMs > STALE_TMP_MS) await fs.rm(full, { force: true }); // left by a crash
        } else if (name.endsWith('.bin')) {
          files.push({ full, size: st.size, mtime: st.mtimeMs });
        }
      } catch {
        // deleted meanwhile
      }
    }
    let total = files.reduce((sum, f) => sum + f.size, 0);
    files.sort((a, b) => a.mtime - b.mtime);
    for (const f of files) {
      if (total <= maxBytes) break;
      await fs.rm(f.full, { force: true });
      total -= f.size;
    }
  }

  async function store(hash, data) {
    if (!maxBytes || data.length > maxBytes) return;
    try {
      await fs.mkdir(dir, { recursive: true });
      // Written whole, then renamed: a reader never sees half a file.
      const tmp = `${fileFor(hash)}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(tmp, data);
      await fs.rename(tmp, fileFor(hash));
      await evict();
    } catch (err) {
      // Not fatal: the book was downloaded, it just will be again next time.
      warn(`[open] could not cache the ciphertext of ${hash} (${err.code || err.message})`);
    }
  }

  return {
    /**
     * @param {string} arweaveHash
     * @param {{ preferNodes?: string[] }} [opts]
     * @returns {Promise<Buffer>}
     */
    async get(arweaveHash, { preferNodes = [] } = {}) {
      if (!isValidArweaveHash(arweaveHash)) throw new Error(`Not an Arweave id: ${arweaveHash}`);
      const cached = await readCached(arweaveHash);
      if (cached) return cached;
      if (!inflight.has(arweaveHash)) {
        const p = Promise.resolve()
          .then(() => fetch(arweaveHash, { preferNodes }))
          .then(async (data) => {
            await store(arweaveHash, data);
            return data;
          })
          .finally(() => inflight.delete(arweaveHash));
        inflight.set(arweaveHash, p);
      }
      return inflight.get(arweaveHash);
    },

    /** Drop a cached copy that failed its integrity check. */
    async forget(arweaveHash) {
      if (!isValidArweaveHash(arweaveHash)) return;
      await fs.rm(fileFor(arweaveHash), { force: true }).catch(() => {});
    },
  };
}

function envInt(name, fallback) {
  const n = Number.parseInt(process.env[name], 10);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

let shared = null;

/** The process-wide cache, shared by the open route and GET /api/storage/:hash/data. */
function defaultCiphertextCache() {
  if (!shared) {
    shared = createCiphertextCache({
      dir: process.env.CIPHERTEXT_CACHE_DIR || '.ciphertext-cache',
      maxBytes: envInt('CIPHERTEXT_CACHE_MAX_MB', 2048) * MiB,
    });
  }
  return shared;
}

module.exports = { createCiphertextCache, defaultCiphertextCache };
