// Each signed unlock message opens a book once (KEY-BINDING.md R10).
//
// Why: the reader's message names this server's key, so whoever sends it gets
// the decrypted book, watermarked with the READER's wallet. Without this list,
// a copy of one request (from a shared HAR file, a browser extension, a logging
// proxy) would download the book again and again until the message expires,
// spending the reader's rate limit and Lit credit, with their name on every copy.
// When the browser received `k` wrapped to its own key, a copy was worthless and
// expiry alone was enough.
//
// What is kept: sha256 of the whole message (it contains the reader's random
// nonce, so each message is unique) and when it expires. Nothing else. An entry
// is dropped a minute after its message expires, because the expiry check
// refuses it from then on anyway. Messages live at most 10 minutes
// (MAX_UNLOCK_WINDOW_SECONDS), so the list holds only recent opens.
//
// In memory, per process, like the rate limiter. A restart empties the list, so
// the list also refuses every message ISSUED before it started (`since`): one
// signed just before a restart could otherwise be replayed once after it, since
// the server's session key stays the same (serverSessionKey.service.js). The
// reader whose request straddled a restart just signs again.
//
// What it cannot stop: someone who obtains a signed message BEFORE the reader
// sends it and uses it first. The reader's own request is then refused, and
// they sign again.

const crypto = require('crypto');

// Entries outlive their message by a minute, so a clock that disagrees slightly
// with the expiry check can never let a replay through in between.
const GRACE_SECONDS = 60;

/**
 * @param {object} [o]
 * @param {number} [o.maxEntries]   refuse (fail closed) rather than grow past this
 * @param {() => number} [o.now]    unix seconds (tests)
 * @param {number} [o.since]        unix seconds: messages issued earlier are refused
 *                                  (default: now, when the list starts empty)
 */
function createReplayGuard({ maxEntries = 100_000, now = () => Math.floor(Date.now() / 1000), since } = {}) {
  const startedAt = since === undefined ? now() : since;
  const seen = new Map(); // sha256(message) → expiration time, unix seconds

  const sweep = (t) => {
    for (const [hash, expiresAt] of seen) if (expiresAt <= t) seen.delete(hash);
  };

  return {
    /**
     * Record a message's first use. Synchronous, so two copies arriving at the
     * same moment cannot both pass.
     *
     * @param {string} authMessage        the exact signed text
     * @param {number} issuedAtSeconds    its Issued At, unix seconds
     * @param {number} expiresAtSeconds   its Expiration Time, unix seconds
     * @returns {{ ok: true } | { ok: false, reason: 'already_used' | 'issued_before_start' | 'full' }}
     */
    useOnce(authMessage, issuedAtSeconds, expiresAtSeconds) {
      // Whether it was used before this list started is unknowable: refuse.
      if (!(issuedAtSeconds >= startedAt)) return { ok: false, reason: 'issued_before_start' };
      const t = now();
      if (seen.size >= maxEntries) sweep(t);
      const hash = crypto.createHash('sha256').update(authMessage, 'utf8').digest('hex');
      const known = seen.get(hash);
      if (known !== undefined && known > t) return { ok: false, reason: 'already_used' };
      if (seen.size >= maxEntries) return { ok: false, reason: 'full' };
      seen.set(hash, expiresAtSeconds + GRACE_SECONDS);
      if (seen.size % 1000 === 0) sweep(t);
      return { ok: true };
    },
    size() {
      return seen.size;
    },
  };
}

module.exports = { createReplayGuard };
