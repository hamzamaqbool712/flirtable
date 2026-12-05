import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
export const smtpConfigured = Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASSWORD && env.SMTP_FROM);
const transport = smtpConfigured ? nodemailer.createTransport({ host: env.SMTP_HOST, port: env.SMTP_PORT, secure: env.SMTP_SECURE, auth: { user: env.SMTP_USER, password: env.SMTP_PASSWORD } }) : null;
export async function verifySmtp() { if (!transport)
    return { configured: false, verified: false }; try {
    await transport.verify();
    return { configured: true, verified: true };
}
catch {
    return { configured: true, verified: false };
} }
export async function sendAuthEmail(to, subject, html) { if (!transport || !env.SMTP_FROM)
    throw new Error('SMTP_NOT_CONFIGURED'); return transport.sendMail({ from: env.SMTP_FROM, to, subject, html }); }
