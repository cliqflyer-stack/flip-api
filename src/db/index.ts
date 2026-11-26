import { Pool, neonConfig } from '@neondatabase/serverless';
import { drizzle as drizzleNeon, type NeonDatabase } from 'drizzle-orm/neon-serverless';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { isNeonUrl } from './driver.js';
import * as schema from './schema.js';
import * as dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import ws from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load env from api/.env or root .env/.env.local
const envPaths = [
  path.resolve(__dirname, '../../.env'),
  path.resolve(__dirname, '../../../.env'),
  path.resolve(__dirname, '../../../.env.local'),
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), '.env.local'),
  path.resolve(process.cwd(), 'api/.env'),
];

for (const p of envPaths) {
  if (fs.existsSync(p)) {
    dotenv.config({ path: p });
  }
}

const connectionString = process.env.DATABASE_URL || '';

if (!connectionString) {
  console.warn('⚠️ WARNING: DATABASE_URL is not set in environment.');
}

type Database = NeonDatabase<typeof schema>;

// Neon needs its WebSocket driver; any other Postgres (e.g. AWS RDS) uses node-postgres.
function connect(): { pool: Pool; db: Database } {
  if (!connectionString || isNeonUrl(connectionString)) {
    neonConfig.webSocketConstructor = ws;
    const neonPool = new Pool({ connectionString });
    return { pool: neonPool, db: drizzleNeon(neonPool, { schema }) };
  }

  const caPath = process.env.DB_CA_CERT;
  const pgPool = new pg.Pool({
    connectionString,
    ssl: caPath ? { ca: fs.readFileSync(caPath, 'utf8') } : undefined,
  });
  pgPool.on('error', (err) => console.error('Idle Postgres client error:', err.message));
  // Both drivers expose the same query API; the casts keep one public type.
  return {
    pool: pgPool as unknown as Pool,
    db: drizzlePg(pgPool, { schema }) as unknown as Database,
  };
}

export const { pool, db } = connect();
