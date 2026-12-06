import crypto from 'node:crypto';
import { dbQuery } from '../database/pool.js';
import { env, integrationEncryptionKey } from '../config/env.js';
const algorithm = 'aes-256-gcm';
const key = () => { const secret = process.env.INTEGRATION_ENCRYPTION_KEY || integrationEncryptionKey; return secret ? crypto.createHash('sha256').update(secret).digest() : null; };
export function encryptSecret(value) { const k = key(); if (!k)
    throw Object.assign(new Error('INTEGRATION_ENCRYPTION_KEY is not configured'), { code: 'ENCRYPTION_NOT_CONFIGURED' }); const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv(algorithm, k, iv); const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]); return `${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`; }
export function decryptSecret(value) { const k = key(); if (!k)
    throw new Error('INTEGRATION_ENCRYPTION_KEY is not configured'); const [iv, tag, data] = value.split('.'); const decipher = crypto.createDecipheriv(algorithm, k, Buffer.from(iv, 'base64url')); decipher.setAuthTag(Buffer.from(tag, 'base64url')); return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8'); }
const envMap = { smtp: { host: 'SMTP_HOST', port: 'SMTP_PORT', username: 'SMTP_USER', password: 'SMTP_PASSWORD', encryption: 'SMTP_ENCRYPTION', senderName: 'SMTP_SENDER_NAME', senderEmail: 'SMTP_FROM', replyTo: 'SMTP_REPLY_TO', enabled: 'SMTP_ENABLED' }, stripe: { mode: 'STRIPE_MODE', publishableKey: 'STRIPE_PUBLISHABLE_KEY', secretKey: 'STRIPE_SECRET_KEY', webhookSecret: 'STRIPE_WEBHOOK_SECRET', currency: 'STRIPE_CURRENCY', enabled: 'STRIPE_ENABLED' }, livekit: { serverUrl: 'LIVEKIT_URL', apiKey: 'LIVEKIT_API_KEY', apiSecret: 'LIVEKIT_API_SECRET', videoEnabled: 'LIVEKIT_VIDEO_ENABLED', streamingEnabled: 'LIVEKIT_STREAMING_ENABLED', enabled: 'LIVEKIT_ENABLED' }, google: { clientId: 'GOOGLE_CLIENT_ID', clientSecret: 'GOOGLE_CLIENT_SECRET', redirectUri: 'GOOGLE_CALLBACK_URL', enabled: 'GOOGLE_ENABLED' }, apple: { servicesId: 'APPLE_CLIENT_ID', teamId: 'APPLE_TEAM_ID', keyId: 'APPLE_KEY_ID', privateKey: 'APPLE_PRIVATE_KEY', redirectUri: 'APPLE_CALLBACK_URL', enabled: 'APPLE_ENABLED' } };
const secretFields = new Set(['password', 'secretKey', 'webhookSecret', 'apiSecret', 'clientSecret', 'privateKey']);
const required = { smtp: ['host', 'username', 'password', 'senderEmail'], stripe: ['secretKey'], livekit: ['serverUrl', 'apiKey', 'apiSecret'], google: ['clientId', 'clientSecret', 'redirectUri'], apple: ['servicesId', 'teamId', 'keyId', 'privateKey', 'redirectUri'] };
export async function integrationMetadata() { const rows = await dbQuery('SELECT setting_key,configured,verified_at,updated_at FROM integration_settings'); const saved = Object.fromEntries(rows.map(x => [x.setting_key, x])); return Object.keys(envMap).map(service => { const fields = required[service] || []; const configured = fields.length > 0 && fields.every((field) => { const n = envMap[service][field]; return Boolean(n && env[n]); }); return { service, configured: configured || Boolean(saved[service]?.configured), source: configured ? 'environment' : saved[service] ? 'database' : 'unconfigured', verifiedAt: saved[service]?.verified_at || null, updatedAt: saved[service]?.updated_at || null }; }); }
export async function saveIntegration(service, values) { if (!envMap[service])
    throw Object.assign(new Error('Unsupported integration'), { code: 'INVALID_INTEGRATION' }); const entries = Object.entries(values).filter(([k, v]) => Object.prototype.hasOwnProperty.call(envMap[service], k) && v !== '' && v !== null && v !== undefined); for (const [field, value] of entries) {
    const stored = secretFields.has(field) ? encryptSecret(String(value)) : String(value);
    await dbQuery('INSERT INTO integration_secrets(service,field_name,encrypted_value,plain_value) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE encrypted_value=VALUES(encrypted_value),plain_value=VALUES(plain_value)', [service, field, secretFields.has(field) ? stored : null, secretFields.has(field) ? null : stored]);
} await dbQuery('INSERT INTO integration_settings(setting_key,configured) VALUES(?,TRUE) ON DUPLICATE KEY UPDATE configured=TRUE', [service]); }
export function integrationEnvMap() { return envMap; }
export async function resolveIntegration(service) { const map = envMap[service]; if (!map)
    return {}; const result = {}; for (const [field, envName] of Object.entries(map)) {
    const value = envName ? env[envName] : undefined;
    if (value !== undefined && value !== '')
        result[field] = value;
} try {
    const rows = await dbQuery('SELECT field_name,encrypted_value,plain_value FROM integration_secrets WHERE service=?', [service]);
    for (const row of rows) {
        if (result[row.field_name] !== undefined)
            continue;
        result[row.field_name] = row.encrypted_value ? decryptSecret(row.encrypted_value) : row.plain_value;
    }
}
catch { } return result; }
