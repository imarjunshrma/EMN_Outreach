import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db } from '../../backend/src/core/db.js';
import { resetDb, installFakes, createUserSession, addMailbox, addCampaignLead } from '../helpers/harness.js';

describe('final send authorization SQL with PostgreSQL', () => {
  beforeEach(async () => { await resetDb(); installFakes(); });

  afterEach(async () => { await resetDb(); });

  it.each([false, true])('executes final authorization with identity toggle %s', async (identityRequired) => {
    const session = await createUserSession(`auth-${identityRequired}@example.test`);
    const { workspaceId } = session;
    const outboundId = randomUUID(); const enrollmentId = randomUUID(); const campaignId = randomUUID(); const assessmentId = randomUUID();
    const now = new Date();
    const ws = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } });
    await db().workspace.update({ where: { id: workspaceId }, data: { settings: { ...(ws.settings as Record<string, unknown>), prospectAddressIdentityRequired: identityRequired, verificationFreshnessDays: 90 } } });
    const lead = await addCampaignLead(workspaceId, 'ada@gmail.com', { firstName: 'Ada', lastName: 'Lovelace', emailVerifiedAt: now });
    const account = await addMailbox(workspaceId);
    await db().campaign.create({ data: { id: campaignId, workspaceId, name: 'Authorization SQL fixture', status: 'RUNNING', timezone: 'UTC', useLeadTimezone: false, sendingWindow: {}, dailyNewLeadLimit: 10, dailySendLimit: 10, stopOnReply: true } as never });
    await db().sequenceEnrollment.create({ data: { id: enrollmentId, workspaceId, campaignId, leadId: lead.id, emailAccountId: account.id, status: 'ACTIVE', variantSeed: 1 } });
    await db().outboundEmail.create({ data: { id: outboundId, workspaceId, campaignId, enrollmentId, emailAccountId: account.id, stepId: randomUUID(), toAddress: 'ada@gmail.com', subject: 'fixture', bodyText: 'fixture', status: 'SENDING', scheduledFor: now, attempts: 0 } as never });
    await db().prospectAddressAssessment.create({ data: { id: assessmentId, workspaceId, leadId: lead.id, email: 'ada@gmail.com', fingerprint: 'fixture', status: 'INSUFFICIENT_EVIDENCE', confidence: 0, reason: 'No exact-address ownership listing.', evidence: [], expiresAt: new Date(now.getTime() + 86_400_000) } });

    const result = await db().$executeRaw`
      UPDATE "OutboundEmail" AS outbound SET "sendStartedAt" = ${now}
      FROM "SequenceEnrollment" AS enrollment, "Campaign" AS campaign, "Lead" AS lead
      WHERE outbound."id" = ${outboundId}::uuid AND outbound."workspaceId" = ${workspaceId}::uuid
        AND outbound."status" = 'SENDING' AND outbound."enrollmentId" = enrollment."id"
        AND campaign."id" = outbound."campaignId" AND campaign."status" = 'RUNNING'
        AND EXISTS (SELECT 1 FROM "Workspace" AS workspace WHERE workspace."id" = outbound."workspaceId"
          AND workspace."settings" IS NOT DISTINCT FROM ${JSON.stringify({ prospectAddressIdentityRequired: identityRequired, verificationFreshnessDays: 90 })}::jsonb)
        AND enrollment."status" = 'ACTIVE' AND lead."id" = enrollment."leadId"
        AND lead."emailNormalized" = outbound."toAddress"
        AND lead."emailVerificationStatus"::text = 'VALID'
        AND lead."emailVerifiedAt" = ${now}::timestamptz
        AND lead."status"::text = ${lead.status}
        AND EXISTS (SELECT 1 FROM "ProspectAddressAssessment" assessment
          WHERE assessment."id" = (SELECT latest."id" FROM "ProspectAddressAssessment" latest
            WHERE latest."workspaceId" = outbound."workspaceId" AND latest."leadId" = lead."id" AND latest."email" = outbound."toAddress"
            ORDER BY latest."checkedAt" DESC, latest."id" DESC LIMIT 1)
          AND assessment."id" = ${assessmentId}::uuid
          AND (NOT (${identityRequired}) OR assessment."status" = 'VERIFIED' OR (
            assessment."status" = 'INSUFFICIENT_EVIDENCE'
            AND NULLIF(btrim(lead."firstName"), '') IS NOT NULL AND NULLIF(btrim(lead."lastName"), '') IS NOT NULL
            AND lead."emailVerificationStatus" = 'VALID' AND lead."emailVerifiedAt" IS NOT NULL
            AND lead."emailVerifiedAt" <= clock_timestamp()
            AND lead."emailVerifiedAt" > clock_timestamp() - make_interval(days => (
              SELECT (identity_workspace."settings"->>'verificationFreshnessDays')::int
              FROM "Workspace" AS identity_workspace WHERE identity_workspace."id" = outbound."workspaceId"
            ))
          )) AND assessment."expiresAt" > clock_timestamp())
        AND NOT EXISTS (SELECT 1 FROM "SuppressionEntry" suppression WHERE suppression."workspaceId" = outbound."workspaceId" AND suppression."value" = outbound."toAddress")
        AND NOT EXISTS (SELECT 1 FROM "GlobalEmailSuppression" WHERE "email" = outbound."toAddress")
    `;
    expect(result).toBe(identityRequired ? 0 : 1);
    await db().$executeRaw`UPDATE "OutboundEmail" SET "status" = 'QUEUED' WHERE "id" = ${outboundId}::uuid`;
  });
});
