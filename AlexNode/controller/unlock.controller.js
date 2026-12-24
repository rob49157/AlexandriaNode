// POST /api/rental/open/:arweaveHash — open one book for a reader who signed for
// it: the decryption Lit Action checks the chain and releases the book key to
// THIS SERVER, which decrypts the book, watermarks every page with the reader's
// wallet, and sends the PDF (KEY-BINDING.md R10).
//
// ─── Why the server, and what that costs ─────────────────────────────────────
// Until 2026-11-29 the Action wrapped the key to an RSA key the reader's browser
// made, and the browser decrypted. But a reader's own client can name a key it
// CAN read, and the Action cannot tell (PAGE-RENDERING-PLAN.md check C3): one
// extracted key opens the public Arweave file for anyone, forever, unwatermarked.
// So the message a reader signs now names this server's key
// (serverSessionKey.service.js), and the browser only ever receives a
// watermarked PDF. The price: this server sees each book's key while it opens
// it, so whoever controls the server can read any book. V2 moves this work into
// an attested enclave (PAGE-RENDERING-PLAN.md).
//
// ─── What stops a reader getting the key ─────────────────────────────────────
//   • The Action wraps only to a session key whose hash it PINS
//     (SERVER_SESSION_KEY_HASHES in the frontend's litAction.js): this server's.
//     A message naming any other key is refused inside the TEE
//     (session_key_not_allowed), even if someone else holds LIT_READER_API_KEY.
//   • This route checks the same before Lit is called (auth_session_key), so a
//     message naming a browser's key never costs a credit.
//   • The old route that returned the key wrapped to a browser
//     (POST /api/rental/unlock) is gone, and older Action CIDs that wrap to any
//     key must be removed from the decrypt group (npm run lit:lockdown, frontend).
//
// ─── Each signed message works once ──────────────────────────────────────────
// Whoever sends a reader's message gets the book with the READER's wallet on it,
// so a copy of a request must be worth nothing: unlockReplay.service.js refuses
// a message seen before (409 nonce_used), before it can spend the reader's rate
// limit or a Lit credit.
//
// ⚠️ Request bodies, the book key, and the book are never logged.

const crypto = require('crypto');

const prisma = require('../config/db');
const { litApiCall, getLitActionCid, getLitCreditCents, LIT_READER_API_KEY } = require('../config/lit');
const { isValidArweaveHash } = require('./arweave');
const { aesDecrypt } = require('./litProtocol');
const {
  checkReadAccess,
  findRentalTxHash,
  notRegisteredMessage,
  STAKE_REQUIRED_MESSAGE,
  handleChainError,
} = require('./rental.controller');
const { verifyUnlockRequest } = require('../services/unlockAuth.service');
const { limiterFromEnv, creditGuardFromEnv, openSlotsFromEnv } = require('../services/unlockRateLimit.service');
const { createReplayGuard } = require('../services/unlockReplay.service');
const { getServerSessionKey, unwrapBookKey } = require('../services/serverSessionKey.service');
const { defaultCiphertextCache } = require('../services/ciphertextCache.service');
const { addWatermarks } = require('../services/watermark.service');

const GRANTS = new Set(['rental', 'uploader', 'librarian_review']);
const MAX_CODE_LENGTH = 64_000;
// Statuses whose ciphertext is not on Arweave (yet), as GET /storage/:hash/data.
const NOT_STORED_STATUSES = new Set(['pending_confirmation', 'storage_failed']);

let limiter = limiterFromEnv();
let creditGuard = creditGuardFromEnv(() => getLitCreditCents());
let replayGuard = createReplayGuard();
let openSlots = openSlotsFromEnv();
let ciphertexts = null; // lazily the shared defaultCiphertextCache()
const getCiphertexts = () => ciphertexts || (ciphertexts = defaultCiphertextCache());

// sha256(code) → CID, so each distinct Action source costs one lookup.
const cidCache = new Map();
const CID_CACHE_SIZE = 16;

async function actionCidFor(code) {
  const digest = crypto.createHash('sha256').update(code).digest('hex');
  if (cidCache.has(digest)) return cidCache.get(digest);
  const cid = await getLitActionCid(code);
  if (cidCache.size >= CID_CACHE_SIZE) cidCache.delete(cidCache.keys().next().value);
  cidCache.set(digest, cid);
  return cid;
}

// The Action's own error codes, mapped to HTTP. Anything unexpected after every
// pre-check passed is the Action's or Lit's fault, not the reader's: 502.
const ACTION_ERROR_STATUS = {
  access_denied: 403,
  bad_signature: 401,
  auth_wallet_mismatch: 401,
  auth_expired: 401,
  auth_not_yet_valid: 401,
  clock_unavailable: 503,
  rpc_disagree: 503,
};

function fail(res, status, error, message) {
  return res.status(status).json({ error, message });
}

function rateLimited(res, result) {
  res.set('Retry-After', String(result.retryAfterSeconds));
  return fail(res, 429, 'rate_limited', `Too many requests to open books. Try again in ${result.retryAfterSeconds} s.`);
}

/** Lit returns { response, logs, has_error }; response may arrive parsed or as a JSON string. */
function actionBody(lit) {
  if (!lit || typeof lit !== 'object' || lit.has_error) return null;
  let body = lit.response;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
}

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Decrypt the book, fetching its ciphertext once more if the copy on disk does
 * not pass the AES-GCM tag (altered or truncated on disk).
 * @returns {Promise<Buffer|null>} null when even a fresh download does not open
 */
async function decryptBook(arweaveHash, preferNodes, key, iv, authTag) {
  const cache = getCiphertexts();
  for (let attempt = 0; attempt < 2; attempt++) {
    const ciphertext = await cache.get(arweaveHash, { preferNodes });
    try {
      return aesDecrypt(ciphertext, key, iv, authTag);
    } catch {
      await cache.forget(arweaveHash);
    }
  }
  return null;
}

async function openBook(req, res, next) {
  const { arweaveHash } = req.params;
  if (!isValidArweaveHash(arweaveHash)) {
    return fail(res, 400, 'invalid_hash', 'arweaveHash must be a 43-character base64url transaction ID.');
  }

  // A sessionPublicKey in the body, as the old route took, is ignored: the only
  // key a book key is ever wrapped to is this server's.
  const { code, authMessage, authSignature } = req.body || {};
  if (
    typeof code !== 'string' || !code || code.length > MAX_CODE_LENGTH ||
    typeof authMessage !== 'string' || !authMessage || authMessage.length > 2000 ||
    typeof authSignature !== 'string' || authSignature.length > 200
  ) {
    return fail(res, 400, 'invalid_request', 'Expected code, authMessage and authSignature.');
  }

  const expectedCid = process.env.LIT_DECRYPT_ACTION_CID;
  if (!LIT_READER_API_KEY || !expectedCid) {
    return fail(res, 503, 'unlock_not_configured', 'LIT_READER_API_KEY and LIT_DECRYPT_ACTION_CID must be set.');
  }

  let release = null;
  let key = null;
  try {
    const row = await prisma.upload.findUnique({
      where: { arweaveHash },
      select: {
        arweaveHash: true,
        uploader: true,
        status: true,
        litEncryptedKeyId: true,
        encryptionIv: true,
        encryptionAuthTag: true,
        storageProvider: true,
        arweaveUploaderState: true,
      },
    });
    if (!row || !row.litEncryptedKeyId) {
      return fail(res, 404, 'not_found', `No upload indexed for ${arweaveHash}.`);
    }

    // 1. Everything the Action will check except the chain, against THIS
    //    server's key. The sealed key comes from Postgres, never from the request,
    //    so the message must name this book.
    const server = getServerSessionKey();
    if (!server) {
      return fail(res, 503, 'unlock_not_configured', 'This server has no session key yet (node scripts/server-session-key.js --new).');
    }
    const auth = verifyUnlockRequest({
      authMessage,
      authSignature,
      sessionPublicKey: server.publicKeyBase64,
      sealedKey: row.litEncryptedKeyId,
    });
    if (!auth.ok) return fail(res, auth.status, auth.error, auth.message);

    // 2. Once per message, before it can spend the reader's limit or a credit.
    const once = replayGuard.useOnce(authMessage, auth.message.issuedAt, auth.message.expirationTime);
    if (!once.ok) {
      if (once.reason === 'already_used') {
        return fail(res, 409, 'nonce_used', 'This signed request was already used. Open the book again to sign a new one.');
      }
      if (once.reason === 'issued_before_start') {
        // The list of used messages starts empty at boot, so one signed before
        // then might have been used already. The reader signs again.
        return fail(res, 401, 'auth_stale', 'This request was signed before the server restarted. Open the book again.');
      }
      return fail(res, 503, 'server_busy', 'Too many books are being opened right now. Try again shortly.');
    }

    // 3. Per proven wallet, before any chain read.
    const perWallet = limiter.takeWallet(auth.address);
    if (!perWallet.ok) return rateLimited(res, perWallet);

    // 4. The same gate the Action applies. A stranger costs nothing past here.
    const access = await checkReadAccess(row, auth.address);
    if (access.notRegistered) {
      return fail(res, 409, 'not_registered', notRegisteredMessage(row.status));
    }
    if (access.stakeRequired) {
      return fail(res, 403, 'stake_required', STAKE_REQUIRED_MESSAGE);
    }
    if (access.unavailable) {
      return fail(res, 503, 'rent_contract_paused', 'Rental permission cannot be checked right now — the Rent contract is paused.');
    }
    if (!access.allowed) {
      return fail(res, 403, 'no_active_rental', 'No active rental, ownership, or review window for this wallet.');
    }

    // 5. A book whose ciphertext is not on Arweave cannot be opened: refuse
    //    before paying Lit for a key there is nothing to use on.
    if (row.storageProvider !== 'arweave-l1' || NOT_STORED_STATUSES.has(row.status)) {
      return fail(res, 409, 'not_stored', 'This book is not stored on Arweave, so it cannot be opened.');
    }
    if (!row.encryptionIv || !row.encryptionAuthTag) {
      return fail(res, 500, 'missing_parameters', 'This book is missing its decryption parameters.');
    }

    // 6. Only the reviewed Action. The decrypt group enforces this too.
    let cid;
    try {
      cid = await actionCidFor(code);
    } catch (err) {
      console.error(`[open] CID lookup failed (${err.status || 'network'})`);
      return fail(res, 502, 'lit_unavailable', 'Lit could not be reached. Try again shortly.');
    }
    if (cid !== expectedCid) {
      return fail(res, 400, 'action_not_permitted', 'This Action version is not the one this server relays.');
    }

    // 7. Only for calls that are about to be paid for: keep the credit uploads
    //    need, take from the hourly and daily ceilings, and wait for an open slot
    //    (memory: one book is decrypted and watermarked at a time per slot).
    const credit = await creditGuard.check();
    if (!credit.ok) {
      return fail(res, 503, 'unlock_budget_low', 'Opening books is paused while the service tops up its Lit credit. Try again later.');
    }
    const overall = limiter.takeGlobal();
    if (!overall.ok) return rateLimited(res, overall);
    release = await openSlots.acquire();
    if (!release) {
      res.set('Retry-After', '10');
      return fail(res, 503, 'server_busy', 'Too many books are being opened right now. Try again shortly.');
    }

    // 8. The Action: wraps the key to this server's key, the one the reader signed.
    let lit;
    try {
      lit = await litApiCall(
        '/lit_action',
        {
          code,
          js_params: {
            ciphertext: row.litEncryptedKeyId,
            authMessage,
            authSignature,
            sessionPublicKey: server.publicKeyBase64,
          },
        },
        { apiKey: LIT_READER_API_KEY, privacy: true }
      );
    } catch (err) {
      console.error(`[open] Lit request failed (${err.status || 'network'})`);
      return fail(res, 502, 'lit_unavailable', 'Lit could not be reached. Try again shortly.');
    }

    const body = actionBody(lit);
    if (!body) return fail(res, 502, 'lit_action_failed', 'The decryption Action did not complete.');

    if (Object.prototype.hasOwnProperty.call(body, 'key') || Object.prototype.hasOwnProperty.call(body, 'k')) {
      // An Action that answers with a plain key, readable by Lit and by anything
      // between, is not the reviewed one. Only a misregistered CID can do this.
      console.error(`[open] refused an Action answer carrying a plain key for ${arweaveHash} — check the decrypt group's CIDs`);
      return fail(res, 502, 'unexpected_action_response', 'The decryption Action answered in an unsafe format.');
    }

    if (typeof body.error === 'string') {
      const reason = /^[a-z_]{1,64}$/.test(body.error) ? body.error : 'action_error';
      if (reason === 'session_key_not_allowed') {
        // Not the reader's fault: this server's key is not pinned in the Action
        // the group permits (a new key file, or an old CID).
        console.error(
          `[open] the decryption Action refused this server's session key ${server.publicKeyHash.slice(0, 12)}…: ` +
            'pin it in SERVER_SESSION_KEY_HASHES and register the new CID'
        );
      }
      return fail(res, ACTION_ERROR_STATUS[reason] || 502, reason, 'The decryption Action refused this request.');
    }

    if (typeof body.wrappedKey !== 'string' || !body.wrappedKey || !GRANTS.has(body.grantedVia)) {
      return fail(res, 502, 'unexpected_action_response', 'The decryption Action answered without a wrapped key.');
    }
    // The Action's verdict decides the watermark: it read the chain inside the TEE.
    const grantedVia = body.grantedVia;

    // 9. Unwrap, decrypt, forget the key.
    try {
      key = unwrapBookKey(body.wrappedKey);
    } catch {
      return fail(res, 502, 'unwrap_failed', 'The key returned for this book was not wrapped to this server.');
    }

    const state = row.arweaveUploaderState || {};
    const preferNodes = (state.verified && state.verified.nodes) || [];
    let pdf;
    try {
      pdf = await decryptBook(
        arweaveHash,
        preferNodes,
        key,
        Buffer.from(row.encryptionIv, 'base64'),
        Buffer.from(row.encryptionAuthTag, 'base64')
      );
    } catch (err) {
      if (err.code === 'arweave_unavailable') {
        return fail(res, 503, 'arweave_unavailable', 'The book could not be read from Arweave right now. Try again shortly.');
      }
      throw err;
    } finally {
      key.fill(0);
      key = null;
    }
    if (!pdf) {
      console.error(`[open] ${arweaveHash} does not decrypt with the key Lit released`);
      return fail(res, 502, 'decrypt_failed', 'The book could not be decrypted.');
    }

    // 10. Watermark with the wallet that signed, as the Action let it in.
    //     The rental facts come from this server's own chain read (step 4).
    const rental = grantedVia === 'rental' && access.rental && access.rental.active ? access.rental : null;
    const transactionHash = rental ? await findRentalTxHash(arweaveHash, auth.address, rental.expiryUnix) : null;
    let watermarked;
    try {
      watermarked = await addWatermarks(pdf, {
        walletAddress: auth.address,
        rentalDate: today(),
        expiryDate: rental && rental.expiry ? rental.expiry.slice(0, 10) : null,
        grantedVia,
        transactionHash,
      });
    } catch (err) {
      // Never send a book unmarked.
      console.error(`[open] could not watermark ${arweaveHash}: ${err.message}`);
      return fail(res, 500, 'watermark_failed', 'This book could not be prepared for reading.');
    } finally {
      pdf.fill(0);
    }

    res.status(200);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Length': String(watermarked.length),
      'Content-Disposition': 'inline',
      // One reader's copy: never stored by the browser, a proxy, or a CDN.
      'Cache-Control': 'no-store',
      'X-Granted-Via': grantedVia,
    });
    // end(), not send(): send() would hash the whole book for an ETag that
    // no-store makes useless.
    return res.end(Buffer.from(watermarked.buffer, watermarked.byteOffset, watermarked.byteLength));
  } catch (err) {
    return handleChainError(err, res, next);
  } finally {
    if (key) key.fill(0);
    if (release) release();
  }
}

/** Tests only: start each case with fresh limits, list, slots and cache. */
function resetUnlockStateForTests({
  limiter: newLimiter,
  creditGuard: newCreditGuard,
  replayGuard: newReplayGuard,
  openSlots: newOpenSlots,
  ciphertexts: newCiphertexts,
} = {}) {
  limiter = newLimiter || limiterFromEnv();
  creditGuard = newCreditGuard || creditGuardFromEnv(() => getLitCreditCents());
  replayGuard = newReplayGuard || createReplayGuard();
  openSlots = newOpenSlots || openSlotsFromEnv();
  ciphertexts = newCiphertexts || null;
  cidCache.clear();
}

module.exports = { openBook, resetUnlockStateForTests };
