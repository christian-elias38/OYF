import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { logger } from './logger.js';

export const outbox = []; // tests read this instead of sending real email
export const smtpConfigured = Boolean(env.SMTP_HOST);

const transport = smtpConfigured
  ? nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } : undefined,
    })
  : null;

/**
 * Notifications carry a reference and a SAFE summary only: never private attachments or full records.
 * Returns true if the message was handed to the mail server (or captured in tests).
 */
export async function sendMail({ to, subject, text }) {
  if (env.NODE_ENV === 'test') {
    outbox.push({ to, subject, text });
    return true;
  }
  if (!transport) {
    logger.info({ subject }, 'SMTP not configured: email not sent');
    return false;
  }
  try {
    await transport.sendMail({ from: env.MAIL_FROM, to, subject, text });
    return true;
  } catch (err) {
    logger.error({ err, subject }, 'Email delivery failed');
    return false;
  }
}