import { app } from './app.js';
import { env } from './config/env.js';
import { closePool } from './database/pool.js';
const server = app.listen(env.PORT, () => console.log(`Flirra Node server listening on ${env.APP_URL}`));
const shutdown = async (signal) => { console.log(`Received ${signal}; shutting down`); server.close(async () => { await closePool(); process.exit(0); }); };
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
