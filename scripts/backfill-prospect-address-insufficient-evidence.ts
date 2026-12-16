import pg from 'pg';

try { process.loadEnvFile(process.env.EMN_ENV_FILE ?? '.env'); } catch { /* optional */ }
const dryRun = process.argv.includes('--dry-run');
const url = process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const candidates = await client.query<{
    id: string; workspaceId: string; leadId: string; email: string; previousOutcome: string;
    reason: string; evidence: unknown; firstName: string; lastName: string;
  }>(`
    SELECT assessment."id", assessment."workspaceId", assessment."leadId", assessment."email",
      assessment."status"::text AS "previousOutcome", assessment."reason", assessment."evidence",
      lead."firstName", lead."lastName"
    FROM "ProspectAddressAssessment" assessment
    JOIN "Lead" lead ON lead."workspaceId" = assessment."workspaceId" AND lead."id" = assessment."leadId"
    WHERE assessment."status" = 'NEEDS_REVIEW'
      AND assessment."reason" = 'No official contact listing established ownership of the exact address.'
      AND assessment."evidence" = '[]'::jsonb
      AND NULLIF(btrim(lead."firstName"), '') IS NOT NULL
      AND NULLIF(btrim(lead."lastName"), '') IS NOT NULL
      AND lead."emailNormalized" = assessment."email"
    ORDER BY assessment."workspaceId", assessment."leadId", assessment."checkedAt", assessment."id"
  `);
  console.log(`${dryRun ? 'Would change' : 'Changing'} ${candidates.rowCount ?? candidates.rows.length} ProspectAddressAssessment record(s).`);
  if (dryRun) {
    for (const row of candidates.rows) console.log(JSON.stringify({ id: row.id, workspaceId: row.workspaceId,
      leadId: row.leadId, email: row.email, previousOutcome: row.previousOutcome,
      newOutcome: 'INSUFFICIENT_EVIDENCE' }));
    console.log('Dry run complete; no records were written.');
  } else {
    await client.query('BEGIN');
    try {
      for (const row of candidates.rows) {
        const updated = await client.query(`UPDATE "ProspectAddressAssessment"
          SET "status" = 'INSUFFICIENT_EVIDENCE', "reason" = 'No exact-address ownership listing was found; identity evidence is insufficient.'
          WHERE "id" = $1 AND "status" = 'NEEDS_REVIEW' RETURNING "id"`, [row.id]);
        if (updated.rowCount) console.log(JSON.stringify({ id: row.id, workspaceId: row.workspaceId,
          leadId: row.leadId, email: row.email, previousOutcome: row.previousOutcome,
          newOutcome: 'INSUFFICIENT_EVIDENCE' }));
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    console.log(`Changed ${candidates.rowCount ?? candidates.rows.length} record(s).`);
  }
} finally {
  await client.end();
}
