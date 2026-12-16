import pg from 'pg';

try { process.loadEnvFile(process.env.EMN_ENV_FILE ?? '.env'); } catch { /* optional */ }
const dryRun = process.argv.includes('--dry-run');
const url = process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const cutoff = new Date('2026-12-16T19:30:00.000Z');
const exactError = 'recipient eligibility changed before submission';

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const rows = await client.query<{ id: string; workspaceId: string; campaignName: string; emailAccountId: string }>(`
    SELECT outbound."id", outbound."workspaceId", outbound."campaignId", campaign."name" AS "campaignName",
      outbound."emailAccountId", outbound."createdAt"
    FROM "OutboundEmail" AS outbound
    JOIN "SequenceEnrollment" AS enrollment ON enrollment."id" = outbound."enrollmentId"
      AND enrollment."workspaceId" = outbound."workspaceId" AND enrollment."status" = 'ACTIVE'
    JOIN "Campaign" AS campaign ON campaign."id" = outbound."campaignId"
    WHERE outbound."status" = 'CANCELLED'
      AND outbound."lastError" = $1
      AND outbound."updatedAt" >= $2
    ORDER BY outbound."emailAccountId", outbound."createdAt", outbound."id"
  `, [exactError, cutoff]);
  const countsByCampaign = new Map<string, number>();
  for (const row of rows.rows) countsByCampaign.set(row.campaignName, (countsByCampaign.get(row.campaignName) ?? 0) + 1);
  console.log(`${dryRun ? 'Would requeue' : 'Requeueing'} ${rows.rowCount ?? rows.rows.length} outbound email(s).`);
  for (const [campaign, count] of countsByCampaign) console.log(`${campaign}: ${count}`);
  if (dryRun) {
    console.log('Dry run complete; no records were written.');
  } else {
    const now = new Date();
    await client.query('BEGIN');
    try {
    const nextByMailbox = new Map<string, Date>();
    for (const row of rows.rows) {
      const scheduledFor = nextByMailbox.get(row.emailAccountId) ?? now;
        const changed = await client.query(`UPDATE "OutboundEmail" outbound
        SET "status" = 'QUEUED', "scheduledFor" = $3, "sendStartedAt" = NULL
        WHERE outbound."id" = $1 AND outbound."workspaceId" = $2
          AND outbound."status" = 'CANCELLED' AND outbound."lastError" = $4
          AND outbound."updatedAt" >= $5
          AND EXISTS (SELECT 1 FROM "SequenceEnrollment" enrollment
            WHERE enrollment."id" = outbound."enrollmentId" AND enrollment."workspaceId" = outbound."workspaceId"
              AND enrollment."status" = 'ACTIVE')
          RETURNING outbound."id"`, [row.id, row.workspaceId, scheduledFor, exactError, cutoff]);
      if (changed.rowCount) {
        console.log(`Requeued ${row.id}`);
        nextByMailbox.set(row.emailAccountId, new Date(scheduledFor.getTime() + 60_000));
      }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }
} finally {
  await client.end();
}
