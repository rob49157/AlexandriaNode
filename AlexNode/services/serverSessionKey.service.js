// This server's own session key for opening books (KEY-BINDING.md R10).
//
// The decryption Lit Action wraps the book key `k` only to a session key whose
// hash is PINNED in the Action (SERVER_SESSION_KEY_HASHES in the frontend's
// src/services/litAction.js). Readers sign over this key, so `k` comes back to
// the backend, which decrypts and watermarks the book and sends the reader a
// PDF. No browser ever receives `k`. Because the Action pins the hash, someone
// holding the Lit reader key cannot have `k` wrapped to a key of their own:
// they would also need this private key.
//
// Stable, so it lives in a file (SERVER_SESSION_KEY_FILE, default
// .server-session-key.pem, gitignored), made once with
//   node scripts/server-session-key.js --new
// A new key means a new hash in the Action, so a new CID to register. Treat the
// file like the Arweave wallet: whoever has it AND the Lit reader key AND a
// renter's signature can unwrap that book's key.
//
// Without the file, opening books is "not configured" (503) rather than falling
// back to a key the Action would refuse.

const fs = require('fs');
const crypto = require('crypto');

const DEFAULT_FILE = '.server-session-key.pem';

let current = null;

function keyFile() {
  return process.env.SERVER_SESSION_KEY_FILE || DEFAULT_FILE;
}

/** The public half of a private key: base64 SPKI and its sha256 (what the Action pins). */
function describe(privateKey) {
  const spki = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  return {
    publicKeyBase64: spki.toString('base64'),
    // What the reader signs: urn:alexandria:session-key:sha256:<this>
    publicKeyHash: crypto.createHash('sha256').update(spki).digest('hex'),
  };
}

function load() {
  let pem;
  try {
    pem = fs.readFileSync(keyFile(), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const privateKey = crypto.createPrivateKey(pem);
  const details = privateKey.asymmetricKeyDetails || {};
  if (privateKey.asymmetricKeyType !== 'rsa' || !(details.modulusLength >= 2048)) {
    throw new Error(`${keyFile()} is not an RSA private key of at least 2048 bits`);
  }
  return { privateKey, ...describe(privateKey) };
}

/**
 * @returns {{ publicKeyBase64: string, publicKeyHash: string } | null} the public
 *   half only, or null while no key file exists (opening books is then off)
 */
function getServerSessionKey() {
  if (!current) current = load(); // a missing file is looked for again next time
  return current ? { publicKeyBase64: current.publicKeyBase64, publicKeyHash: current.publicKeyHash } : null;
}

/**
 * Open the key the Action wrapped to this server (WebCrypto RSA-OAEP, SHA-256).
 * The caller must zero the result (`fill(0)`) as soon as the book is decrypted.
 *
 * @param {string} wrappedBase64
 * @returns {Buffer} the 32-byte AES key
 * @throws when the key was not wrapped to this server's key
 */
function unwrapBookKey(wrappedBase64) {
  if (!current) throw new Error('no server session key');
  const key = crypto.privateDecrypt(
    { key: current.privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(wrappedBase64, 'base64')
  );
  if (key.length !== 32) {
    key.fill(0);
    throw new Error('the unwrapped key is not 32 bytes');
  }
  return key;
}

/**
 * A new RSA-3072 private key as PKCS#8 PEM, for scripts/server-session-key.js.
 * @returns {{ pem: string, publicKeyHash: string, publicKeyBase64: string }}
 */
function generateServerSessionKey() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  return { pem: privateKey.export({ type: 'pkcs8', format: 'pem' }), ...describe(privateKey) };
}

/** Tests only: forget the loaded key, so the next call reads the file again. */
function resetServerSessionKeyForTests() {
  current = null;
}

module.exports = {
  getServerSessionKey,
  unwrapBookKey,
  generateServerSessionKey,
  keyFile,
  resetServerSessionKeyForTests,
};
