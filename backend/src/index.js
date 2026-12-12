import { config } from './config.js';
import { app } from './app.js';
import { db } from './core/db.js';
import { startJobs } from './jobs.js';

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
