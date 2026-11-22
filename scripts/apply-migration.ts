// Usage: npx tsx scripts/apply-migration.ts drizzle/0002_flyer_scoped_products.sql
import fs from 'fs';
import path from 'path';
import { pool } from '../src/db/index.js';

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Pass the migration SQL file path');
  const sql = fs.readFileSync(path.resolve(file), 'utf8');
  await pool.query(sql);
  console.log(`Applied ${file}`);
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await pool.end();
  process.exit(1);
});
