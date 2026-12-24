// Load environment variables before anything else reads process.env
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');

const prisma = require('./config/db');
const uploadRoutes = require('./routes/upload.routes');
const searchRoutes = require('./routes/search.routes');
const rentalRoutes = require('./routes/rental.routes');
const stakeRoutes = require('./routes/stake.routes');
const chainRoutes = require('./routes/chain.routes');
const librarianRoutes = require('./routes/librarian.routes');
const storageRoutes = require('./routes/storage.routes');
const eventListener = require('./services/eventListener.service');
const storageWorker = require('./services/storage.service');
const { getServerSessionKey } = require('./services/serverSessionKey.service');
const { notFound, errorHandler } = require('./middleware/error.middleware');

const app = express();
const port = process.env.PORT || 3001;

// Security headers
app.use(helmet());
// Allow the Vite frontend (localhost:5173) to call this API from the browser.
// X-Granted-Via comes with an opened book (POST /api/rental/open): the Reader
// shows which door let the reader in. Browsers hide non-standard headers unless
// they are listed here.
app.use(cors({ exposedHeaders: ['X-Granted-Via'] }));
app.use(express.json());

app.get('/', (req, res) => {
  res.send('Hello, World!');
});

// Basic health check the frontend can hit to confirm the connection
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'alexandria-backend', time: new Date().toISOString() });
});

// API routes
app.use('/api', uploadRoutes);
app.use('/api', searchRoutes);
app.use('/api', rentalRoutes);
app.use('/api', stakeRoutes);
app.use('/api', chainRoutes);
app.use('/api', librarianRoutes);
app.use('/api', storageRoutes);

// 404 + global error handler — must be registered last, after all routes.
app.use(notFound);
app.use(errorHandler);

// Connect to Postgres, then start the HTTP server
async function start() {
  try {
    await prisma.$connect();
    console.log('Connected to Postgres via Prisma');
  } catch (err) {
    console.error('Failed to connect to the database:', err);
    process.exit(1);
  }

  const server = app.listen(port, () => {
    console.log(`Server is successfully running on http://localhost:${port}`);
  });

  // The decryption Lit Action wraps book keys only to a key it pins. Say which
  // key this server has, so a mismatch is found here and not by a reader.
  try {
    const sessionKey = getServerSessionKey();
    if (sessionKey) {
      console.log(`[open] server session key ${sessionKey.publicKeyHash} (must be in the Action's SERVER_SESSION_KEY_HASHES)`);
    } else {
      console.warn('[open] no server session key: opening books is off. Run: node scripts/server-session-key.js --new');
    }
  } catch (err) {
    console.error(`[open] the server session key could not be read: ${err.message}`);
  }

  // On-chain event listener. Started after the server is up and never awaited:
  // a cold backfill walks millions of blocks, and the API must serve traffic
  // throughout. Set EVENT_LISTENER_ENABLED=false to run the API without it
  // (offline development, or when the RPC quota matters more than fresh status).
  const listenerEnabled = process.env.EVENT_LISTENER_ENABLED !== 'false';
  if (listenerEnabled) {
    try {
      eventListener.start();
    } catch (err) {
      // A misconfigured listener must not stop the API from serving reads.
      console.error('[events] listener failed to start:', err.message);
    }
  } else {
    console.log('[events] listener disabled (EVENT_LISTENER_ENABLED=false)');
  }

  // Arweave storage worker: takes uploads from pending_confirmation (header
  // posted) to stored, verified, and registered. Never awaited, like the
  // listener. With STORAGE_WORKER_ENABLED=false uploads are still accepted: the
  // header is posted, mined, and PAID, but no chunks are sent until a worker
  // runs. How long nodes keep accepting chunks for a mined tx is unmeasured
  // (plan §9 Q10), so do not leave the worker off while uploads come in.
  if (process.env.STORAGE_WORKER_ENABLED !== 'false') {
    try {
      storageWorker.start();
    } catch (err) {
      console.error('[storage] worker failed to start:', err.message);
    }
  } else {
    console.log('[storage] worker disabled (STORAGE_WORKER_ENABLED=false)');
  }

  // Graceful shutdown: stop the listener, close the HTTP server and Prisma
  const shutdown = async (signal) => {
    console.log(`\n${signal} received, shutting down gracefully...`);
    eventListener.stop();
    storageWorker.stop();
    server.close(async () => {
      await prisma.$disconnect();
      console.log('HTTP server closed and database disconnected');
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start();
