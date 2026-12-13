// The server's session key: the RSA key the decryption Lit Action wraps book keys
// to (KEY-BINDING.md R10). Its sha256 is pinned in the Action, so the Action will
// not wrap a book key to any other key.
//
//   node scripts/server-session-key.js           show the current key's hash (no secrets printed)
//   node scripts/server-session-key.js --new     create the key file if there is none
//   node scripts/server-session-key.js --new --replace   replace it (see below)
//
// The private key never leaves the file: this prints only the public key's hash,
// which is what goes in SERVER_SESSION_KEY_HASHES in the frontend's
// src/services/litAction.js.
//
// Replacing the key changes the hash, so the Action changes, so its CID changes:
//   1. add the NEW hash to SERVER_SESSION_KEY_HASHES next to the old one
//   2. npm run test:lit-action, then npm run lit:register -- --register (frontend)
//   3. set LIT_DECRYPT_ACTION_CID in .env, then replace the key file and restart
//   4. later, drop the old hash (another CID) and remove the old CIDs from the group

require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const { generateServerSessionKey, getServerSessionKey, keyFile } = require('../services/serverSessionKey.service');

const args = process.argv.slice(2);
const file = path.resolve(keyFile());

function show() {
  const key = getServerSessionKey();
  if (!key) {
    console.log(`No server session key at ${file}.`);
    console.log('Create one with: node scripts/server-session-key.js --new');
    return;
  }
  console.log(`Server session key: ${file}`);
  console.log(`sha256 of its public key (pin this in the Action's SERVER_SESSION_KEY_HASHES):`);
  console.log(`  ${key.publicKeyHash}`);
}

if (!args.includes('--new')) {
  show();
  process.exit(0);
}

if (fs.existsSync(file) && !args.includes('--replace')) {
  console.error(`${file} already exists. Pass --replace to make a new one, and read the`);
  console.error('steps at the top of this script first: the Action pins the old key.');
  process.exit(1);
}

const { pem, publicKeyHash } = generateServerSessionKey();
fs.mkdirSync(path.dirname(file), { recursive: true });
// Written whole and readable by this user only (where the OS supports it).
const tmp = `${file}.tmp`;
fs.writeFileSync(tmp, pem, { mode: 0o600 });
fs.renameSync(tmp, file);

console.log(`Wrote a new RSA-3072 server session key to ${file}`);
console.log('Keep it like the Arweave wallet file: never commit it, never share it.');
console.log(`\nsha256 of its public key, for SERVER_SESSION_KEY_HASHES in the frontend's litAction.js:`);
console.log(`  ${publicKeyHash}`);
