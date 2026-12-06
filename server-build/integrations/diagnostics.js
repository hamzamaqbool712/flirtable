import Stripe from 'stripe';
import { RoomServiceClient } from 'livekit-server-sdk';
import { resolveIntegration } from './config.js';
import { verifySmtp, sendAuthEmail } from './smtp.js';
export function validateProviderUrl(value) {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        throw Object.assign(new Error('A valid provider URL is required'), { code: 'INVALID_PROVIDER_URL' });
    }
    if (!['http:', 'https:'].includes(url.protocol))
        throw Object.assign(new Error('Provider URL must use HTTP or HTTPS'), { code: 'INVALID_PROVIDER_URL' });
    const host = url.hostname.toLowerCase();
    if (process.env.NODE_ENV === 'production' && (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local') || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)))
        throw Object.assign(new Error('Private provider destinations are not allowed'), { code: 'SSRF_BLOCKED' });
    return url;
}
const timeout = async (work, ms = 10000) => { const promise = typeof work === 'function' ? work() : work; return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('Provider request timed out'), { code: 'PROVIDER_TIMEOUT' })), ms))]); };
export async function testIntegration(service) {
    const config = await resolveIntegration(service);
    if (config.enabled === 'false' || config.enabled === false)
        return { service, status: 'disabled', message: 'Integration is disabled' };
    if (service === 'smtp') {
        const result = await timeout(verifySmtp());
        return { service, status: result.verified ? 'connected' : result.configured ? 'connection_failed' : 'not_configured', message: result.verified ? 'SMTP transport accepted verification' : 'SMTP transport could not be verified' };
    }
    if (service === 'stripe') {
        if (!config.secretKey)
            return { service, status: 'not_configured', message: 'Stripe secret key is not configured' };
        const stripe = new Stripe(config.secretKey, { apiVersion: '2025-08-27.basil' });
        const account = await timeout(stripe.accounts.retrieve());
        return { service, status: 'connected', message: 'Stripe API authenticated', accountId: account.id, mode: config.mode || 'unspecified' };
    }
    if (service === 'livekit') {
        if (!config.serverUrl || !config.apiKey || !config.apiSecret)
            return { service, status: 'not_configured', message: 'LiveKit credentials are incomplete' };
        const url = validateProviderUrl(config.serverUrl);
        const client = new RoomServiceClient(url.toString().replace(/\/$/, ''), config.apiKey, config.apiSecret);
        const rooms = await timeout(client.listRooms());
        return { service, status: 'connected', message: 'LiveKit API authenticated', activeRooms: rooms.length };
    }
    if (service === 'google') {
        if (!config.clientId || !config.clientSecret || !config.redirectUri)
            return { service, status: 'not_configured', message: 'Google OAuth configuration is incomplete' };
        validateProviderUrl(config.redirectUri);
        return { service, status: 'configured', message: 'Google OAuth configuration is valid; end-to-end login requires a provider callback' };
    }
    if (service === 'apple') {
        if (!config.servicesId || !config.teamId || !config.keyId || !config.privateKey || !config.redirectUri)
            return { service, status: 'not_configured', message: 'Apple OAuth configuration is incomplete' };
        validateProviderUrl(config.redirectUri);
        return { service, status: 'configured', message: 'Apple OAuth configuration is valid; end-to-end login requires a provider callback' };
    }
    throw Object.assign(new Error('Unsupported integration'), { code: 'INVALID_INTEGRATION' });
}
export async function sendIntegrationTestEmail(to, subject, message) {
    if (!to || !subject || !message)
        throw Object.assign(new Error('Recipient, subject and message are required'), { code: 'VALIDATION_ERROR' });
    const result = await timeout(sendAuthEmail(to, subject, `<p>${message.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</p>`));
    return { accepted: Array.isArray(result?.accepted) ? result.accepted : [], rejected: Array.isArray(result?.rejected) ? result.rejected : [], messageId: result?.messageId || null };
}
