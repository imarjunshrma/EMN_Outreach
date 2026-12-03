import { db } from '../core/db.js';
import { acquireLock } from '../core/redis.js';
import { adapters } from '../core/container.js';
import { getSecret } from './integrations.js';
import { isSuppressed } from './compliance.js';
import { ProviderError } from '../../../integrations/src/http.js';

type Lead = Parameters<ReturnType<typeof adapters>['smartlead']['addLeads']>[2][number];

export async function exportSmartleadRecipients(workspaceId: string, key: string, campaignId: string, leads: Lead[]) {
  const eligible = [];
  for (const lead of leads) {
    if (!(await isSuppressed(workspaceId, lead.email)).suppressed) eligible.push(lead);
  }
  const claimed = await db().smartleadExportRecipient.createManyAndReturn({
    data: eligible.map(({ email }) => ({ workspaceId, campaignId, email, nextCheckAt: new Date(Date.now() + 60_000) })),
    skipDuplicates: true, select: { email: true },
  });
  const addresses = new Set(claimed.map(({ email }) => email));
  const fresh = eligible.filter(({ email }) => addresses.has(email));
  if (!fresh.length) return { uploaded: 0, alreadyTracked: eligible.length };
  try {
    const result = await adapters().smartlead.addLeads(key, campaignId, fresh);
    return { ...result, alreadyTracked: eligible.length - fresh.length, reconciling: fresh.length };
  } catch (error) {
    // A failed or partial response does not establish which rows Smartlead accepted.
    // The worker reconciles by email before any operator retries the export.
    if (error instanceof ProviderError && !error.retryable) throw error;
    return { uploaded: null, alreadyTracked: eligible.length - fresh.length, reconciling: fresh.length };
  }
}

export async function reconcileSmartleadExports() {
  const release = await acquireLock('smartlead-export-reconciliation', 300_000, { renewEveryMs: 30_000 });
  if (!release) return { checked: 0 };
  try {
    const rows = await db().$queryRaw<Array<{ workspaceId: string; campaignId: string; email: string; status: string; attempts: number }>>`
      SELECT export."workspaceId", export."campaignId", export."email", export."status", export."attempts"
      FROM "SmartleadExportRecipient" export
      WHERE export."status" IN ('PENDING', 'EXPORTED') AND export."nextCheckAt" <= CURRENT_TIMESTAMP
        AND (export."status" = 'PENDING'
          OR EXISTS (SELECT 1 FROM "GlobalEmailSuppression" WHERE "email" = export."email")
          OR EXISTS (
            SELECT 1 FROM "SuppressionEntry" local
            WHERE local."workspaceId" = export."workspaceId"
              AND ((local."type" = 'EMAIL' AND local."value" = export."email")
                OR (local."type" = 'DOMAIN' AND local."value" = reverse(split_part(reverse(export."email"), '@', 1))))
          ))
      ORDER BY export."nextCheckAt" ASC
      LIMIT 20
    `;
    for (const row of rows) {
      const { workspaceId, campaignId, email } = row;
      const where = { workspaceId_campaignId_email: { workspaceId, campaignId, email } };
      try {
        const integration = await getSecret(workspaceId, 'smartlead');
        if (!integration) throw new Error('Smartlead is disconnected');
        const adapter = adapters().smartlead;
        const remote = await adapter.findLead(integration.secret, email);
        const membership = remote?.campaigns.find((item) => String(item.campaign_id) === campaignId);
        const suppressed = (await isSuppressed(workspaceId, email)).suppressed;
        if (suppressed && remote && membership) {
          await adapter.blockAddress(integration.secret, email, membership.client_id ?? null);
          try {
            await adapter.removeFromCampaign(integration.secret, campaignId, remote.id);
          } catch (error) {
            if (!(error instanceof ProviderError) || error.status !== 404) throw error;
            const current = await adapter.findLead(integration.secret, email);
            if (current?.campaigns.some((item) => String(item.campaign_id) === campaignId)) throw error;
          }
        }
        const status = membership ? (suppressed ? 'SUPPRESSED' : 'EXPORTED')
          : row.status === 'EXPORTED' ? 'REMOVED'
            : row.attempts >= 7 ? 'UNCONFIRMED' : 'PENDING';
        await db().smartleadExportRecipient.update({
          where, data: { status, attempts: status === 'PENDING' ? { increment: 1 } : 0, nextCheckAt: new Date(Date.now() + (status === 'PENDING' ? 120_000 : 0)) },
        });
      } catch (error) {
        const delay = Math.min(3_600_000, 60_000 * 2 ** Math.min(row.attempts, 6));
        const retryAfter = error instanceof ProviderError ? error.retryAfterMs ?? 0 : 0;
        await db().smartleadExportRecipient.update({
          where, data: { attempts: { increment: 1 }, nextCheckAt: new Date(Date.now() + Math.max(delay, Math.min(retryAfter, 86_400_000))) },
        });
      }
    }
    return { checked: rows.length };
  } finally {
    await release();
  }
}
