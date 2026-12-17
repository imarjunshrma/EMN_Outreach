import { db } from '../backend/src/core/db.js';
import pg from 'pg';
try { process.loadEnvFile(process.env.EMN_ENV_FILE ?? '.env'); } catch { /* optional */ }

const apply = process.argv.includes('--apply');
const dryRun = process.argv.includes('--dry-run') || !apply;
if (apply && process.argv.includes('--dry-run')) throw new Error('Choose either --dry-run or --apply.');

try {
  const url = process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const outbound = await client.query<{ id: string }>(`
    SELECT "id" FROM "OutboundEmail"
    WHERE "status" = 'QUEUED' AND "attempts" > 0
      AND ("lastError" ILIKE '%42P01%' OR "lastError" ILIKE '%42601%')
  `);
  const mailboxes = await client.query<{ id: string }>(`
    SELECT "id" FROM "EmailAccount"
    WHERE "status" = 'PAUSED' AND NOT "operatorPaused"
      AND "statusReason" LIKE 'Auto-paused after transient provider errors%'
  `);
  console.log(JSON.stringify({ mode: dryRun ? 'dry-run' : 'apply', queuedOutboundAttemptsToReset: outbound.rowCount ?? 0, mailboxAutoPausesToClear: mailboxes.rowCount ?? 0 }, null, 2));
  if (dryRun) process.exitCode = 0;
  else {
    await client.query('BEGIN');
    try {
      if (outbound.rows.length) await client.query(`UPDATE "OutboundEmail" SET "attempts" = 0 WHERE "status" = 'QUEUED' AND "id" = ANY($1::uuid[])`, [outbound.rows.map(row => row.id)]);
      if (mailboxes.rows.length) await client.query(`UPDATE "EmailAccount" SET "status" = 'CONNECTED', "statusReason" = NULL, "autoPauseUntil" = NULL WHERE "status" = 'PAUSED' AND NOT "operatorPaused" AND "id" = ANY($1::uuid[])`, [mailboxes.rows.map(row => row.id)]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    console.log('Applied repair.');
  }
  await client.end();
} finally {
  await db().$disconnect();
}
