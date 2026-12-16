import pg from 'pg';

try { process.loadEnvFile(process.env.EMN_ENV_FILE ?? '.env'); } catch { /* optional */ }
const dryRun = process.argv.includes('--dry-run');
const url = process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const matches = await client.query<{ id: string; campaignId: string; campaignName: string | null }>(`
    SELECT outbound."id", outbound."campaignId", campaign."name" AS "campaignName"
    FROM "OutboundEmail" AS outbound
    LEFT JOIN "Campaign" AS campaign ON campaign."id" = outbound."campaignId"
    WHERE outbound."status" = 'QUEUED'
      AND outbound."lastError" LIKE 'deferred: Prospect identity needs review%'
    ORDER BY campaign."name" NULLS LAST, outbound."campaignId", outbound."id"
  `);
  const groups = new Map<string, number>();
  for (const row of matches.rows) {
    const label = row.campaignName ?? row.campaignId;
    groups.set(label, (groups.get(label) ?? 0) + 1);
  }
  console.log(`${dryRun ? 'Would requeue' : 'Requeueing'} ${matches.rowCount ?? matches.rows.length} queued outbound email(s).`);
  for (const [campaign, count] of groups) console.log(`${campaign}: ${count}`);
  if (dryRun) {
    console.log('Dry run complete; no records were written.');
  } else {
    const now = new Date();
    await client.query('BEGIN');
    try {
      for (const row of matches.rows) {
        const updated = await client.query(`UPDATE "OutboundEmail"
          SET "scheduledFor" = $2, "lastError" = NULL
          WHERE "id" = $1 AND "status" = 'QUEUED'
            AND "lastError" LIKE 'deferred: Prospect identity needs review%'
          RETURNING "id"`, [row.id, now]);
        if (updated.rowCount) console.log(`Requeued ${row.id}`);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    console.log(`Requeue complete; eligible rows scheduled from ${now.toISOString()}.`);
  }
} finally {
  await client.end();
}
