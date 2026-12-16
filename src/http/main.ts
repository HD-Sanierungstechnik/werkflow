/**
 * Startet WERKFLOW über HTTP: öffentliche Front-Desk-Eingänge und die Mitarbeiter-Oberfläche.
 * `tsx src/http/main.ts` mit PORT, DATABASE_URL, PUBLIC_BASE_URL, WHATSAPP_*.
 * Ist PUBLIC_BASE_URL eine https-Adresse, wird das Sitzungs-Cookie nur über HTTPS gesendet.
 */
import { createPool } from '../db/pool.js';
import { createServer } from './server.js';

const pool = createPool();
const port = Number(process.env.PORT ?? 8080);
const publicBaseUrl = process.env.PUBLIC_BASE_URL;
createServer({
  pool,
  whatsappAppSecret: process.env.WHATSAPP_APP_SECRET,
  whatsappVerifyToken: process.env.WHATSAPP_VERIFY_TOKEN,
  publicBaseUrl,
  secureCookies: publicBaseUrl?.startsWith('https://') ?? false,
}).listen(port, () => console.log(`WERKFLOW hört auf Port ${port}`));
