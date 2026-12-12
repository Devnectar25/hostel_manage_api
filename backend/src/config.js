import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const env = process.env;
process.env.TZ = env.APP_TZ || 'Asia/Kolkata';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const production = env.NODE_ENV === 'production';
if (production && (env.APP_SECRET ?? '').length < 32) throw new Error('APP_SECRET (32+ characters) is required in production');

export const config = {
  root,
  production,
  port: Number(env.PORT || 4000),
  dataDir: path.resolve(root, env.DATA_DIR || './data'),
  publicUrl: (env.PUBLIC_URL || `http://localhost:${env.PORT || 4000}`).replace(/\/+$/, ''),
  secret: env.APP_SECRET || 'local-development-secret-not-for-production',
  showOtp: !production && env.DEV_SHOW_OTP !== 'false',
  inMemory: env.DB_MEMORY === '1',
};
fs.mkdirSync(path.join(config.dataDir, 'files'), { recursive: true });
fs.mkdirSync(path.join(config.dataDir, 'backups'), { recursive: true });
