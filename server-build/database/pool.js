import mysql from 'mysql2/promise';
import { dbConfigured, env } from '../config/env.js';
export const pool = dbConfigured ? mysql.createPool({ host: env.DB_HOST, port: env.DB_PORT, database: env.DB_NAME, user: env.DB_USER, password: env.DB_PASSWORD, charset: 'utf8mb4_unicode_ci', connectionLimit: env.DB_CONNECTION_LIMIT ? Number(env.DB_CONNECTION_LIMIT) : 5, ssl: env.DB_SSL ? {} : undefined }) : null;
export async function dbQuery(sql, params = []) { if (!pool)
    throw new Error('DATABASE_NOT_CONFIGURED'); const [rows] = await pool.execute(sql, params); return rows; }
export async function dbTransaction(work) { if (!pool)
    throw new Error('DATABASE_NOT_CONFIGURED'); const connection = await pool.getConnection(); try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
}
catch (error) {
    await connection.rollback();
    throw error;
}
finally {
    connection.release();
} }
export async function dbHealth() { if (!pool)
    return { configured: false, connected: false }; try {
    await pool.query('SELECT 1');
    return { configured: true, connected: true };
}
catch {
    return { configured: true, connected: false };
} }
export async function closePool() { if (pool)
    await pool.end(); }
