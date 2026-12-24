// POST /api/rental/open — a reader's signed request in, that reader's watermarked
// PDF out. The Lit Action wraps the book key to this server, which decrypts and
// watermarks the book; no key ever reaches a browser (KEY-BINDING.md R10).
//
// Run: node tests/unlockRelay.test.js   (or npm run test:unlock)
//
// Lit, Postgres, Arweave and the chain are stubbed. Real: signatures (ethers
// wallets), the server's RSA session key, the Action's key wrapping (WebCrypto
// RSA-OAEP, as litAction.js does it), AES-256-GCM, pdf-lib watermarking, the
// on-disk ciphertext cache, and every limit. What this proves:
//   1–4.   A reader with access gets the book, forwarded with the reader key,
//          privacy mode, the sealed key from Postgres and THIS SERVER's key.
//   5–15.  Every request the Action would refuse is refused HERE, before a Lit
//          credit is spent. 9–10: a message naming a browser's own key is
//          refused, and a key sent in the body is ignored (check C3).
//   16–20. The reviewed Action only, rate limits, the CID lookup cache.
//   21–25. The Action's answer: a plain key is refused, errors map to HTTP.
//   26–30. Configuration and input validation.
//   31.    Nothing logged contains a signature, an address, or a book key.
//   32–33. A book not registered on-chain yet is a 409, never a Lit call.
//   34–39. The budget.
//   40–44. A librarian reviewing a book.
//   45–48. The PDF: the book's own text, the watermark for each door, the old
//          route gone.
//   49–49c. The server key: after a restart, messages signed before it are
//          refused; no key file means opening is off; an Action that does not
//          pin this key is reported.
//   50–52. Each signed message opens the book once.
//   53–60. Cache, integrity, failures: nothing unmarked is ever sent.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Wallet } = require('ethers');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const { PDFParse } = require('pdf-parse');

process.env.LIT_DECRYPT_ACTION_CID = 'QmReviewedDecryptAction';
process.env.UNLOCK_ALLOWED_DOMAINS = 'localhost:5173';

// The server's session key, as scripts/server-session-key.js writes it, in a
// throwaway file. 2048 bits keeps the suite fast; production uses 3072.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'alexandria-open-test-'));
const SERVER_KEY_FILE = path.join(tmpRoot, 'server-session-key.pem');
fs.writeFileSync(
  SERVER_KEY_FILE,
  crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
);
process.env.SERVER_SESSION_KEY_FILE = SERVER_KEY_FILE;

let passed = 0;
let failed = 0;

function assert(condition, testName, detail) {
  if (condition) {
    console.log(`  ✓ ${testName}`);
    passed++;
  } else {
    console.error(`  ✗ ${testName}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

function section(name) {
  console.log(`\n${name}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Stubs — installed before the controller is required
// ─────────────────────────────────────────────────────────────────────────────

function stub(relativePath, exports) {
  const resolved = require.resolve(relativePath);
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    path: path.dirname(resolved),
    loaded: true,
    children: [],
    paths: [],
    exports,
  };
  return exports;
}

// Book keys, by sealed envelope: what the real Action would find inside each.
const K = crypto.randomBytes(32);
const OTHER_K = crypto.randomBytes(32);
const NOTPDF_K = crypto.randomBytes(32);
const SEALED = 'aba5be55f3035bc4b23144d1051d04ffbb3b1685f7daaa49358fcdab0170a2aa';
const OTHER_SEALED = 'c334831572a50d72a6b7029271c6aea3422c576f76d9e16d975b6d022651bb08';
const NOTPDF_SEALED = '5d1a0c0e8a7b2f63c9d4e1f0a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5';
const KEY_FOR_SEALED = new Map([[SEALED, K], [OTHER_SEALED, OTHER_K], [NOTPDF_SEALED, NOTPDF_K]]);

const subtle = crypto.webcrypto.subtle;
/** The Action's release step (litAction.js: importKey spki RSA-OAEP/SHA-256, then encrypt). */
async function wrapTo(spkiBase64, keyBytes) {
  const key = await subtle.importKey('spki', Buffer.from(spkiBase64, 'base64'), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  return Buffer.from(await subtle.encrypt({ name: 'RSA-OAEP' }, key, keyBytes)).toString('base64');
}
/** A Lit answer as the reviewed Action gives it: the sealed book's key, wrapped to the key named. */
const actionWraps = (grantedVia, { keyBytes } = {}) => async (endpoint, body) => ({
  response: {
    wrappedKey: await wrapTo(body.js_params.sessionPublicKey, keyBytes || KEY_FOR_SEALED.get(body.js_params.ciphertext)),
    grantedVia,
  },
  logs: '',
  has_error: false,
});

const lit = {
  calls: [],
  cidCalls: 0,
  creditCalls: 0,
  credit: 461, // cents, or an Error to throw
  cidFor: () => 'QmReviewedDecryptAction',
  respond: actionWraps('uploader'),
};

stub('../config/lit', {
  LIT_PKP_ID: '0x97ac4b09a4d7cc562e030c75f2054a9d4ce7f2d2',
  LIT_API_KEY: 'upload-key',
  LIT_READER_API_KEY: 'reader-key',
  LIT_API_URL: 'https://api.test.invalid/core/v1',
  litApiCall: async (endpoint, body, options) => {
    lit.calls.push({ endpoint, body, options });
    return lit.respond(endpoint, body, options);
  },
  getLitActionCid: async (code) => {
    lit.cidCalls++;
    return lit.cidFor(code);
  },
  getLitCreditCents: async () => {
    lit.creditCalls++;
    if (lit.credit instanceof Error) throw lit.credit;
    return lit.credit;
  },
  disconnectLit: async () => {},
});

class ChainError extends Error {
  constructor(message, { status = 503, reason = 'chain_unavailable' } = {}) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

const RENTAL_EXPIRY_UNIX = Math.floor(Date.now() / 1000) + 7 * 86_400;
const RENTAL_EXPIRY_ISO = new Date(RENTAL_EXPIRY_UNIX * 1000).toISOString();
const WINDOW_ENDS = new Date(Date.now() + 5 * 86_400_000).toISOString();

const chain = {
  rentals: new Set(),
  paused: false,
  down: false,
  librarians: new Set(),
  unstaked: new Set(),
  windowClosed: new Set(), // hashes whose 14-day challenge window has passed
  challenges: new Map(), // hash → { challenger, resolved, reviewOver, reviewEndsAt }, as getStakeStatus reports it
  rentalTx: null, // the indexed BookRented transaction, or null
};

stub('../services/blockchain.service', {
  ChainError,
  isRentalActive: async (hash, address) => {
    if (chain.down) throw new ChainError('RPC unreachable');
    if (chain.paused) return { active: false, available: false, blacklisted: false, expiry: null };
    const active = chain.rentals.has(`${hash}:${address.toLowerCase()}`);
    return {
      active,
      available: true,
      blacklisted: false,
      expiry: active ? RENTAL_EXPIRY_ISO : null,
      expiryUnix: active ? RENTAL_EXPIRY_UNIX : null,
    };
  },
  isActiveLibrarian: async (address) => ({ active: chain.librarians.has(address.toLowerCase()) }),
  getStakeStatus: async (hash) =>
    chain.unstaked.has(hash)
      ? { staked: false, active: false, challenge: null }
      : {
          staked: true,
          active: true,
          challengePeriodOver: chain.windowClosed.has(hash),
          challengePeriodEnds: WINDOW_ENDS,
          staker: ARCHIVIST.address,
          challenge: chain.challenges.get(hash) || null,
        },
  getBookRental: async () => ({}),
  getUploadOnChain: async () => ({ registered: false }),
});

const rows = new Map();
stub('../config/db', {
  upload: {
    findUnique: async ({ where, select }) => {
      const row = rows.get(where.arweaveHash);
      if (!row) return null;
      const out = {};
      for (const key of Object.keys(select)) out[key] = row[key];
      return out;
    },
  },
  event: {
    findFirst: async () => (chain.rentalTx ? { transactionHash: chain.rentalTx } : null),
  },
  $connect: async () => {},
  $disconnect: async () => {},
});

const { openBook, resetUnlockStateForTests } = require('../controller/unlock.controller');
const { createUnlockLimiter, createCreditGuard, createOpenSlots } = require('../services/unlockRateLimit.service');
const { createReplayGuard } = require('../services/unlockReplay.service');
const { createCiphertextCache } = require('../services/ciphertextCache.service');
const { getServerSessionKey, resetServerSessionKeyForTests } = require('../services/serverSessionKey.service');
const { buildUnlockMessage, sha256Hex } = require('../services/unlockAuth.service');

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

const ARCHIVIST = Wallet.createRandom();
const READER = Wallet.createRandom();
const STRANGER = Wallet.createRandom();
const LIBRARIAN = Wallet.createRandom();
const CHALLENGER = Wallet.createRandom();

const HASH = 'lNpEgp90sz5PoJZkJO0TxPM35psezksrtPsZnTOjPRc';
const OTHER_HASH = '0Nefi7adj5CU0hIYhDsRF3XXT1LGAUwB4i0rfDjSMCA';
const NOTPDF_HASH = 'Ab3dEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
const ACTION_CODE = 'async function main() { /* the reviewed decryption Action */ }';
const RENTAL_TX = `0x${'9c'.repeat(32)}`;
const BOOK_TEXT = 'Chapter 1. The sample book opens here.';

const spkiOf = (bits) =>
  crypto.generateKeyPairSync('rsa', { modulusLength: bits }).publicKey.export({ type: 'spki', format: 'der' });
const BROWSER_SPKI = spkiOf(2048); // a key a reader's own client made, and can read
const serverSpki = () => Buffer.from(getServerSessionKey().publicKeyBase64, 'base64');

function encrypt(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([c.update(plaintext), c.final()]);
  return { ciphertext, iv: iv.toString('base64'), authTag: c.getAuthTag().toString('base64') };
}

// Filled in run(): pdf-lib is async.
const BOOKS = new Map(); // hash → { ciphertext, iv, authTag }

const arweave = { fetchCalls: 0, down: false };
async function fakeFetchEncrypted(hash) {
  arweave.fetchCalls++;
  if (arweave.down) throw Object.assign(new Error('no node had the data'), { code: 'arweave_unavailable' });
  const book = BOOKS.get(hash);
  if (!book) throw new Error(`no such book ${hash}`);
  return Buffer.from(book.ciphertext);
}

const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const nowSeconds = () => Math.floor(Date.now() / 1000);

async function signedBody({
  wallet,
  signer = wallet,
  signedFor = SEALED,
  spki = serverSpki(),
  domain = 'localhost:5173',
  issuedAt = nowSeconds() - 10,
  expiresAt = nowSeconds() + 290,
  code = ACTION_CODE,
  extra = {},
}) {
  const authMessage = buildUnlockMessage({
    domain,
    uri: `http://${domain}`,
    address: wallet.address,
    // A fresh nonce per message, as the Reader makes one: each message opens once.
    nonce: crypto.randomBytes(8).toString('hex'),
    issuedAt: iso(issuedAt),
    expirationTime: iso(expiresAt),
    sealedKeyHash: sha256Hex(Buffer.from(signedFor, 'utf8')),
    sessionKeyHash: sha256Hex(spki),
  });
  return {
    code,
    authMessage,
    authSignature: await signer.signMessage(authMessage),
    ...extra,
  };
}

// Everything the controller prints, so the logging tests can check none of it
// echoes a request or a key.
const logged = [];

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(name, value) {
      if (typeof name === 'object') Object.assign(this.headers, name);
      else this.headers[name] = value;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    end(buffer) {
      this.body = buffer;
      return this;
    },
  };
}

async function call(body, arweaveHash = HASH) {
  const res = makeRes();
  let nextErr = null;
  const originals = { log: console.log, error: console.error, warn: console.warn };
  const capture = (...args) => logged.push(args.map(String).join(' '));
  console.log = console.error = console.warn = capture;
  try {
    await openBook({ params: { arweaveHash }, body }, res, (err) => {
      nextErr = err;
    });
  } finally {
    Object.assign(console, originals);
  }
  return { res, nextErr, forwarded: lit.calls.length };
}

const isPdf = (res) => Buffer.isBuffer(res.body) && res.body.subarray(0, 5).toString('latin1') === '%PDF-';

async function pdfText(buffer) {
  const parser = new PDFParse({ data: Buffer.from(buffer) });
  try {
    return (await parser.getText()).text.replace(/\s+/g, ' ');
  } finally {
    await parser.destroy().catch(() => {});
  }
}

let cacheDir = null;

function freshCache({ maxBytes = 64 * 1024 * 1024 } = {}) {
  cacheDir = fs.mkdtempSync(path.join(tmpRoot, 'cache-'));
  return createCiphertextCache({ dir: cacheDir, maxBytes, fetch: fakeFetchEncrypted, warn: (m) => logged.push(m) });
}

const sentBodies = [];

function reset({ limiter, openSlots, replayGuard } = {}) {
  lit.calls = [];
  lit.cidCalls = 0;
  lit.creditCalls = 0;
  lit.credit = 461;
  lit.cidFor = () => 'QmReviewedDecryptAction';
  lit.respond = actionWraps('uploader');
  arweave.fetchCalls = 0;
  arweave.down = false;
  chain.rentals = new Set([`${HASH}:${READER.address.toLowerCase()}`]);
  chain.paused = false;
  chain.down = false;
  chain.librarians = new Set();
  chain.unstaked = new Set();
  chain.windowClosed = new Set();
  chain.challenges = new Map();
  chain.rentalTx = null;
  rows.clear();
  const row = (hash, sealed, status) => ({
    arweaveHash: hash,
    uploader: ARCHIVIST.address,
    status,
    litEncryptedKeyId: sealed,
    encryptionIv: BOOKS.get(hash).iv,
    encryptionAuthTag: BOOKS.get(hash).authTag,
    storageProvider: 'arweave-l1',
    arweaveUploaderState: {},
  });
  rows.set(HASH, row(HASH, SEALED, 'pending'));
  rows.set(OTHER_HASH, row(OTHER_HASH, OTHER_SEALED, 'approved'));
  rows.set(NOTPDF_HASH, row(NOTPDF_HASH, NOTPDF_SEALED, 'approved'));
  process.env.LIT_DECRYPT_ACTION_CID = 'QmReviewedDecryptAction';
  // The credit guard is the real one, reading the stubbed balance above.
  resetUnlockStateForTests({
    limiter: limiter || createUnlockLimiter({ perWallet: 100, globalPerHour: 1000, globalPerDay: 10_000 }),
    // since: 0 — the fixtures sign 10 s in the past; the real list refuses
    // messages issued before it started (tested in 49).
    replayGuard: replayGuard || createReplayGuard({ since: 0 }),
    openSlots: openSlots || createOpenSlots({ max: 4, maxQueue: 8 }),
    ciphertexts: freshCache(),
  });
}

async function body(options) {
  const b = await signedBody(options);
  sentBodies.push(b);
  return b;
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

async function run() {
  // The books: a real PDF, another, and bytes that are not a PDF at all.
  const makePdf = async (text) => {
    const doc = await PDFDocument.create();
    doc.addPage([396, 612]).drawText(text, { x: 40, y: 560, size: 12, font: await doc.embedFont(StandardFonts.TimesRoman) });
    return Buffer.from(await doc.save());
  };
  BOOKS.set(HASH, encrypt(await makePdf(BOOK_TEXT), K));
  BOOKS.set(OTHER_HASH, encrypt(await makePdf('Another book.'), OTHER_K));
  BOOKS.set(NOTPDF_HASH, encrypt(Buffer.from('These bytes are not a PDF.'), NOTPDF_K));

  section('A reader with access gets the book');
  {
    reset();
    const { res, forwarded } = await call(
      await body({ wallet: ARCHIVIST, extra: { ciphertext: 'ATTACKER-CHOSEN', sessionPublicKey: BROWSER_SPKI.toString('base64') } })
    );
    const text = isPdf(res) ? await pdfText(res.body) : '';
    assert(
      res.statusCode === 200 && res.headers['X-Granted-Via'] === 'uploader' &&
        text.includes('ARCHIVIST COPY') && text.includes(`Uploader: ${ARCHIVIST.address}`),
      '1. the uploader gets the book as a PDF stamped ARCHIVIST COPY with their wallet'
    );
    const sent = lit.calls[0];
    assert(
      forwarded === 1 && sent.options.apiKey === 'reader-key' && sent.options.privacy === true,
      '2. forwarded once, with the reader key and X-Privacy-Mode — never the upload key'
    );
    assert(
      sent.body.js_params.ciphertext === SEALED &&
        Object.keys(sent.body.js_params).sort().join(',') === 'authMessage,authSignature,ciphertext,sessionPublicKey' &&
        sent.body.js_params.sessionPublicKey === getServerSessionKey().publicKeyBase64,
      "3. the sealed key comes from Postgres, and the key Lit wraps to is this server's, whatever the request carries"
    );

    reset();
    lit.respond = actionWraps('rental');
    const renter = await call(await body({ wallet: READER }));
    assert(renter.res.statusCode === 200 && isPdf(renter.res) && renter.forwarded === 1, '4. an active renter gets the book');
  }

  section('Refused before a Lit credit is spent');
  {
    const refused = async (options, status, error, hash) => {
      reset();
      const { res, forwarded } = await call(await body(options), hash);
      return res.statusCode === status && res.body.error === error && forwarded === 0 && lit.cidCalls === 0;
    };

    assert(await refused({ wallet: STRANGER }, 403, 'no_active_rental'), '5. a stranger (no rental, not the uploader)');
    assert(
      await refused({ wallet: ARCHIVIST, signer: STRANGER }, 401, 'auth_wallet_mismatch'),
      '6. a message naming the archivist, signed by someone else'
    );

    reset();
    const garbage = await body({ wallet: ARCHIVIST });
    garbage.authSignature = `0x${'11'.repeat(65)}`;
    const g = await call(garbage);
    assert(g.res.statusCode === 401 && g.res.body.error === 'bad_signature' && g.forwarded === 0, '7. a signature that recovers nothing');

    assert(
      await refused({ wallet: ARCHIVIST, signedFor: OTHER_SEALED }, 400, 'auth_wrong_key'),
      '8. a signature for another book'
    );
    // Check C3: a reader's own client names a key it can read, to get k itself.
    assert(
      await refused({ wallet: READER, spki: BROWSER_SPKI }, 400, 'auth_session_key'),
      "9. a message naming a browser's own key, not this server's, is refused: no key is ever wrapped to a reader"
    );

    reset();
    lit.respond = actionWraps('rental');
    const smuggled = await call(await body({ wallet: READER, extra: { sessionPublicKey: BROWSER_SPKI.toString('base64') } }));
    assert(
      smuggled.res.statusCode === 200 && isPdf(smuggled.res) &&
        lit.calls[0].body.js_params.sessionPublicKey === getServerSessionKey().publicKeyBase64,
      '10. a sessionPublicKey in the body is ignored: Lit is still asked to wrap to this server'
    );

    assert(
      await refused({ wallet: ARCHIVIST, domain: 'alexandria-library.example' }, 400, 'auth_domain'),
      '11. a message signed on another site'
    );
    assert(
      await refused(
        { wallet: ARCHIVIST, issuedAt: nowSeconds() - 400, expiresAt: nowSeconds() - 100 },
        401,
        'auth_expired'
      ),
      '12. an expired message'
    );
    assert(
      await refused(
        { wallet: ARCHIVIST, issuedAt: nowSeconds() - 10, expiresAt: nowSeconds() + 3600 },
        400,
        'auth_window_too_long'
      ),
      '13. a window longer than 10 minutes'
    );
    assert(
      await refused(
        { wallet: ARCHIVIST, issuedAt: nowSeconds() - 10, expiresAt: nowSeconds() + 890 },
        400,
        'auth_window_too_long'
      ),
      "13b. a 15-minute unlock window (fine for an upload, not for an unlock)"
    );

    reset();
    chain.paused = true;
    const paused = await call(await body({ wallet: READER }));
    assert(
      paused.res.statusCode === 503 && paused.res.body.error === 'rent_contract_paused' && paused.forwarded === 0,
      '14. a paused Rent contract (cannot tell, so no spend)'
    );

    reset();
    chain.down = true;
    const down = await call(await body({ wallet: READER }));
    assert(down.res.statusCode === 503 && down.forwarded === 0, '15. an unreadable chain');
  }

  section('Only the reviewed Action, and rate limits');
  {
    reset();
    lit.cidFor = () => 'QmSomethingElse';
    const other = await call(await body({ wallet: ARCHIVIST, code: 'async function main() { Lit.Actions.Decrypt(...) }' }));
    assert(
      other.res.statusCode === 400 && other.res.body.error === 'action_not_permitted' && other.forwarded === 0,
      '16. code whose CID is not LIT_DECRYPT_ACTION_CID is never forwarded'
    );

    reset();
    for (let i = 0; i < 3; i++) await call(await body({ wallet: ARCHIVIST }));
    assert(lit.cidCalls === 1 && lit.calls.length === 3, '17. the CID is looked up once per distinct Action source');

    reset({ limiter: createUnlockLimiter({ perWallet: 3, perWalletWindowMs: 60_000, globalPerHour: 1000, globalPerDay: 10_000 }) });
    for (let i = 0; i < 3; i++) await call(await body({ wallet: ARCHIVIST }));
    const limited = await call(await body({ wallet: ARCHIVIST }));
    lit.respond = actionWraps('rental');
    const otherWallet = await call(await body({ wallet: READER }));
    assert(
      limited.res.statusCode === 429 &&
        limited.res.body.error === 'rate_limited' &&
        Number(limited.res.headers['Retry-After']) > 0 &&
        lit.calls.length === 4,
      '18. a wallet over its limit is refused with Retry-After, and not forwarded'
    );
    assert(otherWallet.res.statusCode === 200, '19. while another wallet is unaffected');

    reset({ limiter: createUnlockLimiter({ perWallet: 100, globalPerHour: 2, globalPerDay: 10_000 }) });
    await call(await body({ wallet: ARCHIVIST }));
    await call(await body({ wallet: READER }));
    const ceiling = await call(await body({ wallet: ARCHIVIST }));
    assert(
      ceiling.res.statusCode === 429 && lit.calls.length === 2,
      '20. the global ceiling caps forwarded calls across all wallets'
    );
  }

  section("The Action's answer");
  {
    reset();
    const plainKey = K.toString('base64');
    // An old or misregistered Action that returns the key in the clear, even
    // alongside a wrapped one, is not the reviewed one. That must fail loudly.
    lit.respond = async (endpoint, b) => ({
      response: { wrappedKey: await wrapTo(b.js_params.sessionPublicKey, K), key: plainKey, grantedVia: 'uploader' },
      has_error: false,
    });
    const unsafe = await call(await body({ wallet: ARCHIVIST }));
    assert(
      unsafe.res.statusCode === 502 &&
        unsafe.res.body.error === 'unexpected_action_response' &&
        !JSON.stringify(unsafe.res.body).includes(plainKey) &&
        !logged.some((line) => line.includes(plainKey)),
      '21. an answer carrying a plain key is refused outright, never used, never logged'
    );

    reset();
    lit.respond = async () => ({ response: JSON.stringify({ error: 'access_denied' }), has_error: false });
    const denied = await call(await body({ wallet: ARCHIVIST }));
    assert(
      denied.res.statusCode === 403 && denied.res.body.error === 'access_denied',
      "22. the Action's own refusal comes back as 403 access_denied"
    );

    reset();
    lit.respond = async () => ({ response: { error: '<script>alert(1)</script>' }, has_error: false });
    const odd = await call(await body({ wallet: ARCHIVIST }));
    assert(odd.res.statusCode === 502 && odd.res.body.error === 'action_error', '23. an unrecognised error code is not echoed');

    reset();
    lit.respond = async (endpoint, b) => ({
      response: JSON.stringify({ wrappedKey: await wrapTo(b.js_params.sessionPublicKey, K), grantedVia: 'uploader' }),
      has_error: false,
    });
    const stringForm = await call(await body({ wallet: ARCHIVIST }));
    assert(stringForm.res.statusCode === 200 && stringForm.res.headers['X-Granted-Via'] === 'uploader', '24. an answer sent as a JSON string is read');

    reset();
    lit.respond = async () => {
      const err = new Error('Lit API /lit_action responded 500: something');
      err.status = 500;
      throw err;
    };
    const litDown = await call(await body({ wallet: ARCHIVIST }));
    assert(litDown.res.statusCode === 502 && litDown.res.body.error === 'lit_unavailable', '25. Lit failing is a 502');
  }

  section('Configuration and input');
  {
    reset();
    delete process.env.LIT_DECRYPT_ACTION_CID;
    const unconfigured = await call(await body({ wallet: ARCHIVIST }));
    assert(
      unconfigured.res.statusCode === 503 && unconfigured.res.body.error === 'unlock_not_configured' && unconfigured.forwarded === 0,
      '26. without LIT_DECRYPT_ACTION_CID the route refuses to open anything'
    );

    reset();
    const missingBook = await call(await body({ wallet: ARCHIVIST }), 'xNpEgp90sz5PoJZkJO0TxPM35psezksrtPsZnTOjPRc');
    assert(missingBook.res.statusCode === 404, '27. an unindexed book is a 404');

    reset();
    const badHash = await call(await body({ wallet: ARCHIVIST }), 'not-a-hash');
    assert(badHash.res.statusCode === 400 && badHash.res.body.error === 'invalid_hash', '28. a malformed hash is a 400');

    reset();
    const incomplete = await call({ authMessage: 'x', authSignature: '0x' });
    assert(
      incomplete.res.statusCode === 400 && incomplete.res.body.error === 'invalid_request',
      '29. a request missing fields is a 400'
    );

    reset();
    const huge = await body({ wallet: ARCHIVIST });
    huge.code = 'x'.repeat(70_000);
    const tooBig = await call(huge);
    assert(tooBig.res.statusCode === 400 && tooBig.forwarded === 0, '30. oversized Action code is refused');
  }

  section('A book not registered on-chain yet');
  {
    reset();
    rows.get(HASH).status = 'pending_stake';
    const early = await call(await body({ wallet: ARCHIVIST }));
    assert(
      early.res.statusCode === 409 && early.res.body.error === 'not_registered' &&
        early.forwarded === 0 && lit.cidCalls === 0 && lit.creditCalls === 0,
      '32. the uploader of a pending_stake book gets 409 not_registered, and nothing is spent'
    );

    const refusedAll = [];
    for (const status of ['pending_confirmation', 'storage_failed']) {
      reset();
      rows.get(HASH).status = status;
      const r = await call(await body({ wallet: ARCHIVIST }));
      refusedAll.push(r.res.statusCode === 409 && r.res.body.error === 'not_registered' && r.forwarded === 0);
    }
    assert(refusedAll.every(Boolean), '33. so does a book still being stored, or one whose storage failed');

    reset();
    chain.unstaked.add(HASH);
    const unstaked = await call(await body({ wallet: ARCHIVIST }));
    assert(
      unstaked.res.statusCode === 403 && unstaked.res.body.error === 'stake_required' &&
        unstaked.forwarded === 0 && lit.cidCalls === 0 && lit.creditCalls === 0,
      '33b. an uploader who never staked the book gets 403 stake_required, and nothing is spent'
    );
  }

  // The open route checks the same review door the Action opens (Action
  // invariant 9), so a librarian it forwards is one the Action will let in, and
  // one it would refuse costs no Lit credit.
  section('A librarian reviewing a book');
  {
    const asLibrarian = async (setup) => {
      reset();
      chain.librarians.add(LIBRARIAN.address.toLowerCase());
      lit.respond = actionWraps('librarian_review');
      setup();
      return call(await body({ wallet: LIBRARIAN }));
    };
    const openedAsReview = ({ res, forwarded }) =>
      res.statusCode === 200 && res.headers['X-Granted-Via'] === 'librarian_review' && forwarded === 1;
    const refusedForFree = ({ res, forwarded }) =>
      res.statusCode === 403 && res.body.error === 'no_active_rental' &&
      forwarded === 0 && lit.cidCalls === 0 && lit.creditCalls === 0;

    assert(
      openedAsReview(await asLibrarian(() => {})),
      '40. an active librarian opens a book still inside its challenge window'
    );
    assert(
      refusedForFree(await asLibrarian(() => chain.windowClosed.add(HASH))),
      "41. once an unchallenged book's window closes, the librarian is refused, and nothing is spent"
    );
    assert(
      openedAsReview(await asLibrarian(() => {
        rows.get(HASH).status = 'challenged';
        chain.windowClosed.add(HASH);
        chain.challenges.set(HASH, { challenger: CHALLENGER.address, resolved: false, reviewOver: false });
      })),
      "42. a challenged book stays open to librarians for 14 days from the challenge, past the stake's window"
    );
    assert(
      refusedForFree(await asLibrarian(() => {
        rows.get(HASH).status = 'challenged';
        chain.challenges.set(HASH, { challenger: CHALLENGER.address, resolved: true, reviewOver: false });
      })),
      '43. once the challenge is resolved, the librarian is refused, and nothing is spent'
    );
    assert(
      refusedForFree(await asLibrarian(() => {
        rows.get(HASH).status = 'challenged';
        chain.challenges.set(HASH, { challenger: CHALLENGER.address, resolved: false, reviewOver: true });
      })),
      '44. once its 14-day review period ends, an unresolved challenge is closed to librarians too, and nothing is spent'
    );
  }

  section('The budget');
  {
    // Default limits, one wallet asking once a minute for an hour.
    let t = 0;
    const defaults = createUnlockLimiter({ now: () => t });
    let granted = 0;
    for (let minute = 0; minute < 60; minute++) {
      t = minute * 60_000;
      if (defaults.takeWallet(ARCHIVIST.address).ok) granted++;
    }
    let hourly = 0;
    t = 0;
    while (defaults.takeGlobal().ok) hourly++;
    assert(
      granted * 3 <= hourly,
      '34. with the default limits, one wallet gets at most a third of the hourly ceiling',
      `one wallet: ${granted}/h, ceiling: ${hourly}/h`
    );

    reset({ limiter: createUnlockLimiter({ perWallet: 100, globalPerHour: 1000, globalPerDay: 2 }) });
    await call(await body({ wallet: ARCHIVIST }));
    await call(await body({ wallet: READER }));
    const daily = await call(await body({ wallet: ARCHIVIST }));
    assert(
      daily.res.statusCode === 429 && Number(daily.res.headers['Retry-After']) > 0 && lit.calls.length === 2,
      '35. the daily ceiling caps forwarded calls even when the hourly one has room'
    );

    reset();
    lit.credit = 99;
    const before = logged.length;
    const low = await call(await body({ wallet: ARCHIVIST }));
    assert(
      low.res.statusCode === 503 && low.res.body.error === 'unlock_budget_low' && low.forwarded === 0,
      '36. below the 100-cent reserve, opens stop before spending, so uploads keep their credit'
    );
    assert(
      logged.slice(before).some((line) => line.includes('below the 100-cent reserve')),
      '37. and the server warns that the account needs topping up'
    );

    reset();
    lit.credit = Object.assign(new Error('Lit API /billing/balance responded 403'), { status: 403 });
    const unknown = await call(await body({ wallet: ARCHIVIST }));
    assert(
      unknown.res.statusCode === 200 && unknown.forwarded === 1 &&
        logged.some((line) => line.includes('could not read the Lit credit balance (403)')),
      '38. an unreadable balance does not lock readers out (the ceilings still bound spend), and is logged'
    );

    reset();
    await call(await body({ wallet: STRANGER }));
    for (let i = 0; i < 3; i++) await call(await body({ wallet: ARCHIVIST }));
    assert(
      lit.calls.length === 3 && lit.creditCalls === 1,
      '39. the balance is read once per refresh, and never for a request refused earlier'
    );

    let clock = 0;
    let credit = 500;
    const guard = createCreditGuard({ readCreditCents: async () => credit, minCreditCents: 100, refreshMs: 1000, now: () => clock, warn: () => {} });
    const fresh = await guard.check();
    credit = 50;
    const cached = await guard.check();
    clock = 1000;
    const refreshed = await guard.check();
    assert(
      fresh.ok && cached.ok && !refreshed.ok,
      '39b. a low balance takes effect once the cached reading expires'
    );
  }

  section('The PDF');
  {
    reset();
    const opened = await call(await body({ wallet: ARCHIVIST }));
    const text = await pdfText(opened.res.body);
    assert(
      opened.res.headers['Content-Type'] === 'application/pdf' &&
        opened.res.headers['Cache-Control'] === 'no-store' &&
        Number(opened.res.headers['Content-Length']) === opened.res.body.length &&
        text.includes(BOOK_TEXT),
      "45. the answer is the book's own text, as a PDF no browser, proxy or CDN may store"
    );

    reset();
    lit.respond = actionWraps('rental');
    chain.rentalTx = RENTAL_TX;
    const rented = await pdfText((await call(await body({ wallet: READER }))).res.body);
    assert(
      rented.includes(`Licensed to: ${READER.address}`) &&
        rented.includes(`Expires: ${RENTAL_EXPIRY_ISO.slice(0, 10)}`) &&
        rented.includes(`Rental tx: ${RENTAL_TX}`),
      "46. a renter's copy names their wallet, the rental's expiry and its transaction"
    );

    reset();
    chain.librarians.add(LIBRARIAN.address.toLowerCase());
    lit.respond = actionWraps('librarian_review');
    const review = await pdfText((await call(await body({ wallet: LIBRARIAN }))).res.body);
    assert(
      review.includes('LIBRARIAN REVIEW COPY') && review.includes(`Librarian: ${LIBRARIAN.address}`),
      "47. a librarian's copy says LIBRARIAN REVIEW COPY, with their wallet"
    );

    const router = require('../routes/rental.routes');
    const routes = router.stack.filter((layer) => layer.route).map((layer) => `${Object.keys(layer.route.methods)[0]} ${layer.route.path}`);
    assert(
      routes.includes('post /rental/open/:arweaveHash') && !routes.some((r) => r.includes('/rental/unlock')),
      '48. the old route that returned a key wrapped to a browser is gone'
    );

    // A restart empties the list of used messages, but the server key stays the
    // same (it is pinned in the Action). So a message signed before the list
    // started is refused: it may have been used already.
    reset();
    const signedBeforeRestart = await body({ wallet: ARCHIVIST });
    await call(signedBeforeRestart); // used once, before the "restart"
    resetServerSessionKeyForTests(); // the key is read from its file again: the same key
    reset({ replayGuard: createReplayGuard() }); // a fresh list, as at boot
    const afterRestart = await call(JSON.parse(JSON.stringify(signedBeforeRestart)));
    const freshAfterRestart = await call(await signedBody({ wallet: ARCHIVIST, issuedAt: nowSeconds() }));
    assert(
      afterRestart.res.statusCode === 401 && afterRestart.res.body.error === 'auth_stale' && afterRestart.forwarded === 0 &&
        freshAfterRestart.res.statusCode === 200,
      '49. after a restart, a message signed before it is refused (it may have been used); a new one opens the book'
    );

    // No key file: nothing a reader signs could be accepted, so nothing is spent.
    reset();
    const missing = `${SERVER_KEY_FILE}.missing`;
    process.env.SERVER_SESSION_KEY_FILE = missing;
    resetServerSessionKeyForTests();
    const noKey = await call(await body({ wallet: ARCHIVIST, spki: BROWSER_SPKI }));
    process.env.SERVER_SESSION_KEY_FILE = SERVER_KEY_FILE;
    resetServerSessionKeyForTests();
    assert(
      noKey.res.statusCode === 503 && noKey.res.body.error === 'unlock_not_configured' && noKey.forwarded === 0,
      '49b. without a server session key file, opening is off (503) before any Lit call'
    );

    // The Action pins the server's key hash; if this server's key is not the
    // pinned one, the Action refuses inside the TEE, and the operator is told.
    reset();
    lit.respond = async () => ({ response: { error: 'session_key_not_allowed' }, has_error: false });
    const before = logged.length;
    const unpinned = await call(await body({ wallet: ARCHIVIST }));
    assert(
      unpinned.res.statusCode === 502 && unpinned.res.body.error === 'session_key_not_allowed' &&
        logged.slice(before).some((line) => line.includes('SERVER_SESSION_KEY_HASHES')),
      "49c. an Action that does not pin this server's key refuses it (502), and the log says what to fix"
    );
  }

  section('Each signed message opens the book once');
  {
    reset();
    lit.respond = actionWraps('rental');
    const request = await body({ wallet: READER });
    const first = await call(request);
    const copy = await call(JSON.parse(JSON.stringify(request)));
    assert(
      first.res.statusCode === 200 && copy.res.statusCode === 409 && copy.res.body.error === 'nonce_used' &&
        lit.calls.length === 1 && !Buffer.isBuffer(copy.res.body),
      '50. a copy of a request that was already used is refused: no book, no second Lit call'
    );

    reset({ limiter: createUnlockLimiter({ perWallet: 2, globalPerHour: 1000, globalPerDay: 10_000 }) });
    lit.respond = actionWraps('rental');
    const used = await body({ wallet: READER });
    await call(used);
    for (let i = 0; i < 3; i++) await call(JSON.parse(JSON.stringify(used)));
    const again = await call(await body({ wallet: READER }));
    assert(
      again.res.statusCode === 200 && lit.calls.length === 2,
      "51. replays never use up the reader's own limit: their next signature still opens the book"
    );

    reset();
    lit.respond = actionWraps('rental');
    const raced = await body({ wallet: READER });
    const results = await Promise.all([call(raced), call(JSON.parse(JSON.stringify(raced)))]);
    const codes = results.map((r) => r.res.statusCode).sort();
    assert(
      codes[0] === 200 && codes[1] === 409 && lit.calls.length === 1,
      '52. two copies sent at the same moment: exactly one opens the book',
      codes.join(',')
    );
  }

  section('Cache, integrity, and failures');
  {
    reset();
    await call(await body({ wallet: ARCHIVIST }));
    const second = await call(await body({ wallet: ARCHIVIST }));
    assert(
      second.res.statusCode === 200 && arweave.fetchCalls === 1 && fs.existsSync(path.join(cacheDir, `${HASH}.bin`)),
      '53. a book opened again is read from the disk cache, not downloaded again'
    );

    // Someone with disk access alters the cached file: GCM refuses it, and the
    // server downloads the book once more rather than failing the reader.
    const cachedFile = path.join(cacheDir, `${HASH}.bin`);
    const bytes = fs.readFileSync(cachedFile);
    bytes[10] ^= 0xff;
    fs.writeFileSync(cachedFile, bytes);
    const healed = await call(await body({ wallet: ARCHIVIST }));
    assert(
      healed.res.statusCode === 200 && isPdf(healed.res) && arweave.fetchCalls === 2,
      '54. a cached file altered on disk fails its auth tag and is downloaded again'
    );

    reset();
    // The Action releases a key that does not open this book (wrong envelope):
    // the tag check refuses it, and nothing is sent.
    lit.respond = actionWraps('uploader', { keyBytes: OTHER_K });
    const wrongKey = await call(await body({ wallet: ARCHIVIST }));
    assert(
      wrongKey.res.statusCode === 502 && wrongKey.res.body.error === 'decrypt_failed' && !isPdf(wrongKey.res),
      '55. a key that does not open the book is a 502 decrypt_failed, and nothing is sent'
    );

    reset();
    // An answer wrapped to some other key than this server's: unusable here.
    lit.respond = async () => ({ response: { wrappedKey: await wrapTo(BROWSER_SPKI.toString('base64'), K), grantedVia: 'uploader' }, has_error: false });
    const elsewhere = await call(await body({ wallet: ARCHIVIST }));
    assert(
      elsewhere.res.statusCode === 502 && elsewhere.res.body.error === 'unwrap_failed',
      "56. a key wrapped to anything but this server's key is a 502 unwrap_failed"
    );

    reset();
    arweave.down = true;
    const noNodes = await call(await body({ wallet: ARCHIVIST }));
    assert(
      noNodes.res.statusCode === 503 && noNodes.res.body.error === 'arweave_unavailable',
      '57. Arweave unreachable is a 503 arweave_unavailable'
    );

    reset();
    rows.get(HASH).storageProvider = 'irys';
    const notStored = await call(await body({ wallet: ARCHIVIST }));
    assert(
      notStored.res.statusCode === 409 && notStored.res.body.error === 'not_stored' && notStored.forwarded === 0,
      '58. a book not stored on Arweave is refused before any Lit call'
    );

    reset();
    const notPdf = await call(await body({ wallet: ARCHIVIST, signedFor: NOTPDF_SEALED }), NOTPDF_HASH);
    assert(
      notPdf.res.statusCode === 500 && notPdf.res.body.error === 'watermark_failed' && !Buffer.isBuffer(notPdf.res.body),
      '59. a book that cannot be watermarked is never sent unmarked (500 watermark_failed)'
    );

    // Every slot busy and no room to wait: refused before Lit is paid.
    const slots = createOpenSlots({ max: 1, maxQueue: 0 });
    reset({ openSlots: slots });
    const holder = await slots.acquire();
    const busy = await call(await body({ wallet: ARCHIVIST }));
    holder();
    assert(
      busy.res.statusCode === 503 && busy.res.body.error === 'server_busy' && busy.forwarded === 0,
      '60. with every open slot taken, the server says busy before spending a Lit credit'
    );
  }

  section('Logging');
  {
    const echoed = logged.filter((line) =>
      sentBodies.some((b) => line.includes(b.authSignature) || line.includes(b.authMessage.split('\n')[1]))
    );
    assert(echoed.length === 0, '31. nothing logged contains a signature or a requesting address', echoed[0]);
    const keyMaterial = [K, OTHER_K, NOTPDF_K].flatMap((k) => [k.toString('hex'), k.toString('base64')]);
    assert(
      !logged.some((line) => keyMaterial.some((k) => line.includes(k))),
      '31b. nothing logged contains a book key'
    );
  }

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.error('Test execution failed:', err);
  process.exit(1);
});
