import 'dotenv/config';
import app from './app.js';
import { pool } from './config/db.js';

const port = process.env.PORT || 3000;

if (!process.env.VERCEL) {
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${port}`);
  });

  async function shutdown(signal) {
    console.log(`${signal} received. Closing server...`);
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

export default app;