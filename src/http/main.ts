/** Startet die öffentlichen Front-Desk-Eingänge: `tsx src/http/main.ts` (PORT, DATABASE_URL, WHATSAPP_*). */
import { createPool } from '../db/pool.js';
import { createServer } from './server.js';

const pool = createPool();
const port = Number(process.env.PORT ?? 8080);
createServer({
  pool,
  whatsappAppSecret: process.env.WHATSAPP_APP_SECRET,
  whatsappVerifyToken: process.env.WHATSAPP_VERIFY_TOKEN,
}).listen(port, () => console.log(`WERKFLOW Front Desk hört auf Port ${port}`));
