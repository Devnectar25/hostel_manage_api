import { config } from './config.js';
import { app } from './app.js';
import { db } from './core/db.js';
import { startJobs } from './jobs.js';
import { checkNewPassword } from './core/auth.js';
import { nowIso } from './core/util.js';

// A new production database has no one who can sign in: create the platform owner from OWNER_EMAIL and OWNER_PASSWORD.
const { OWNER_EMAIL, OWNER_PASSWORD } = process.env;
if (OWNER_EMAIL && OWNER_PASSWORD && !db.val('SELECT COUNT(*) FROM users')) {
  const now = nowIso();
  db.insert('users', { name: 'Platform Owner', email: OWNER_EMAIL.trim().toLowerCase(), password_hash: checkNewPassword(OWNER_PASSWORD), portal: 'platform', status: 'active', vendor_id: null, created_at: now, updated_at: now });
  console.log(`Created the platform owner ${OWNER_EMAIL}`);
}

// On Vercel the platform runs the app per request; elsewhere it is a normal server with a job timer.
if (!process.env.VERCEL) {
  const server = app.listen(config.port, (err) => {
    if (err) { console.error(`Could not start on port ${config.port}: ${err.message}`); process.exit(1); }
    console.log(`API ready on http://localhost:${config.port}`);
    if (!db.val('SELECT COUNT(*) FROM users')) console.log('The database is empty. Run "npm run seed" to add demo data.');
  });
  if (process.env.JOBS !== 'off') startJobs();
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => server.close(() => process.exit(0)));
}
export default app;
