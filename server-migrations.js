import 'dotenv/config';
import mysql from 'mysql2/promise';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

// Hostinger starts server.js directly, so the CLI-only migration command was
// never run during deployment. Apply only the known pending, non-destructive
// marketing migration at startup. Existing migration markers are respected.
export async function applyPendingRuntimeMigrations() {
  const host = process.env.DB_HOST;
  const user = process.env.DB_USER;
  const database = process.env.DB_NAME;
  if (!host || !user || !database) {
    console.warn('Database migration check skipped: DB_HOST, DB_USER or DB_NAME is missing.');
    return;
  }

  const connection = await mysql.createConnection({
    host,
    port: Number(process.env.DB_PORT || 3306),
    user,
    password: process.env.DB_PASSWORD,
    database,
    charset: 'utf8mb4_unicode_ci',
    multipleStatements: true,
  });
  try {
    await connection.query("CREATE TABLE IF NOT EXISTS schema_migrations (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,version VARCHAR(120) NOT NULL UNIQUE,applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
    const version = '018_marketing_foundation';
    const [rows] = await connection.execute('SELECT id FROM schema_migrations WHERE version=? LIMIT 1', [version]);
    if (Array.isArray(rows) && rows.length) return;

    const sql = await readFile(path.join(process.cwd(), 'database', 'migrations', `${version}.sql`), 'utf8');
    await connection.beginTransaction();
    try {
      await connection.query(sql);
      await connection.execute('INSERT INTO schema_migrations(version) VALUES(?) ON DUPLICATE KEY UPDATE version=VALUES(version)', [version]);
      await connection.commit();
      console.log(`Applied pending migration ${version}`);
    } catch (error) {
      await connection.rollback();
      throw error;
    }
  } finally {
    await connection.end();
  }
}
