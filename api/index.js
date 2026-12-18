import { createApp } from '../src/server.js';

function configuredApp(env) {
  const extraOrigins = [env.VERCEL_URL, env.VERCEL_BRANCH_URL, env.VERCEL_PROJECT_PRODUCTION_URL]
    .filter(Boolean).map(host => 'https://' + host);
  return createApp({
    databaseUrl: env.DATABASE_URL,
    origin: env.PUBLIC_ORIGIN,
    extraOrigins,
    setupToken: env.SETUP_TOKEN,
    cronSecret: env.CRON_SECRET,
    hosted: true,
    runJobs: false,
  });
}

let instance;
export default async function handler(req, res) {
  if (process.env.DATABASE_URL) {
    try {
      instance ??= configuredApp(process.env);
      const app = await instance;
      return await app.handler(req, res);
    } catch (error) {
      instance = undefined;
      console.error('Inisialisasi API gagal.', error.code || error.name);
      if (res.headersSent) return;
    }
  }
  res.writeHead(503, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify({ error: 'Database online belum siap. Hubungi owner untuk menyelesaikan konfigurasi.' }));
}
