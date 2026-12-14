import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const env = process.env;
process.env.TZ = env.APP_TZ || 'Asia/Kolkata';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Every Vercel deployment is treated as production: secure cookies, no codes shown on screen.
const production = env.NODE_ENV === 'production' || Boolean(env.VERCEL);
if (production && (env.APP_SECRET ?? '').length < 32) throw new Error('APP_SECRET (32+ characters) is required in production');
if (env.VERCEL && !env.DATABASE_URL) throw new Error('DATABASE_URL is required on Vercel');

export const config = {
  root,
  production,
  port: Number(env.PORT || 4000),
  // Serverless hosts only allow writing to the temp folder.
  dataDir: path.resolve(root, env.DATA_DIR || (env.VERCEL ? path.join(os.tmpdir(), 'hostel') : './data')),
  databaseUrl: env.DATABASE_URL || null,
  publicUrl: (env.PUBLIC_URL || `http://localhost:${env.PORT || 4000}`).replace(/\/+$/, ''),
  secret: env.APP_SECRET || 'local-development-secret-not-for-production',
  // Codes are shown on screen in development, or anywhere SHOW_OTP_ON_SCREEN=true (a demo with no SMS service).
  // Anyone who knows a phone number can then sign in as that person: never turn it on for real use.
  showOtp: env.SHOW_OTP_ON_SCREEN === 'true' || (!production && env.DEV_SHOW_OTP !== 'false'),
  inMemory: env.DB_MEMORY === '1',
  // Online payments go through Razorpay when both keys are set; otherwise a built-in test checkout is used.
  razorpay: env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET ? { keyId: env.RAZORPAY_KEY_ID.trim(), keySecret: env.RAZORPAY_KEY_SECRET.trim() } : null,
  timeZone: process.env.TZ,
};
fs.mkdirSync(config.dataDir, { recursive: true });
