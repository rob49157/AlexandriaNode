const express = require('express');

const {
  getRentalStatus,
  getDecryptParams,
  getBookRentalInfo,
  getRenterRentals,
} = require('../controller/rental.controller');
const { openBook } = require('../controller/unlock.controller');

const router = express.Router();

// GET /api/rental/status/:arweaveHash/:address
// Live rental permission for one reader, read from Rent.sol.
router.get('/rental/status/:arweaveHash/:address', getRentalStatus);

// GET /api/rental/book/:arweaveHash
// Price, delisting, and whether the book is rentable at all.
router.get('/rental/book/:arweaveHash', getBookRentalInfo);

// GET /api/rental/renter/:address
// Every rental this wallet made, newest first: active ones and past ones.
// From the indexed BookRented events. Informational, not an access check.
router.get('/rental/renter/:address', getRenterRentals);

// GET /api/rental/decrypt-params/:arweaveHash/:address
// Rental-gated. Serves what the reader signs over (the sealed envelope, this
// server's session key hash) and the expiry or review deadline the Reader enforces.
//
// The gate here is defense in depth, not the security boundary — `address` is
// unauthenticated, and the real check happens inside the Lit Action against the
// arweaveHash sealed in the ciphertext. See the comment on getDecryptParams.
router.get('/rental/decrypt-params/:arweaveHash/:address', getDecryptParams);

// POST /api/rental/open/:arweaveHash
// A reader's signed (EIP-4361) request to read a book. The Lit Action checks the
// chain and releases the book key to this server, which answers with the PDF
// watermarked for that reader. No key ever reaches the browser. Each signed
// message works once. See controller/unlock.controller.js and KEY-BINDING.md R10.
//
// POST /api/rental/unlock, which returned the key wrapped to a browser key, was
// removed on 2026-11-29: a reader's own client could name a key it can read.
router.post('/rental/open/:arweaveHash', openBook);

module.exports = router;
