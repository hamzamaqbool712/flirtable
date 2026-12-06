import nodemailer from 'nodemailer';
import { env, dbConfigured } from '../config/env.js';
import { resolveIntegration } from './config.js';
export const smtpConfigured = Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASSWORD && env.SMTP_FROM) || dbConfigured;
async function transport() { const c = await resolveIntegration('smtp'); if (!c.host || !c.username || !c.password || !c.senderEmail)
    return null; return nodemailer.createTransport({ host: c.host, port: Number(c.port || 587), secure: String(c.encryption || '').toLowerCase() === 'ssl', requireTLS: String(c.encryption || '').toLowerCase() !== 'ssl', auth: { user: c.username, password: c.password } }); }
export async function verifySmtp() { const t = await transport(); if (!t)
    return { configured: false, verified: false }; try {
    await t.verify();
    return { configured: true, verified: true };
}
catch {
    return { configured: true, verified: false };
} }
export async function sendAuthEmail(to, subject, html) { const c = await resolveIntegration('smtp'), t = await transport(); if (!t || !c.senderEmail)
    throw new Error('SMTP_NOT_CONFIGURED'); return t.sendMail({ from: c.senderEmail, to, replyTo: c.replyTo, subject, html }); }
