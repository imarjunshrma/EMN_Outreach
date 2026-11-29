/**
 * Read-only report for a live autonomous-preparation validation cohort.
 *
 *   node --import tsx scripts/autonomous-validation-report.ts --workspace <uuid> --campaign <uuid> [--since <ISO time>] [--out report.json]
 *
 * Runs every query inside one READ ONLY transaction, so it cannot change any data. It prints, per prospect:
 * the preparation outcome (GENERATED / NO_RELEVANT_OPPORTUNITY / INSUFFICIENT_CONTEXT / held), the four
 * opportunity dimensions, failed QA checks, the draft text, and provider usage and cost. It also prints the
 * safety counters that must be zero for a drafts-only run: outbound emails and sequence enrollments.
 * No secrets, API keys or page contents are printed.
 */
import { writeFileSync } from 'node:fs';
import { db } from '../backend/src/core/db.js';

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1]; };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const workspaceId = arg('workspace');
const campaignId = arg('campaign');
const since = arg('since') ? new Date(arg('since')!) : new Date(0);
if (!workspaceId || !campaignId || !uuid.test(workspaceId) || !uuid.test(campaignId) || Number.isNaN(since.getTime())) {
  console.error('Usage: node --import tsx scripts/autonomous-validation-report.ts --workspace <uuid> --campaign <uuid> [--since <ISO time>] [--out <file>]');
  process.exit(2);
}

type Check = { id: string; status: string; detail?: string };
type Explanation = { opportunityDecision?: { decision: string; dimensions: Record<string, { met: boolean; detail: string }>; sourceFacts: Array<{ quote: string }>; hypotheses: string[] };
  senderIdentity?: unknown; excludedServiceScope?: unknown; sourceAccess?: unknown } | null;

const report = await db().$transaction(async (tx) => {
  await tx.$executeRaw`SET TRANSACTION READ ONLY`;
  const campaign = await tx.campaign.findFirstOrThrow({ where: { id: campaignId, workspaceId }, select: { name: true, status: true, maxAiCostPerLeadUsd: true } });
  const rows = await tx.leadPersonalization.findMany({
    where: { workspaceId, campaignId, updatedAt: { gte: since } }, orderBy: { updatedAt: 'asc' },
    include: { lead: { select: { email: true, company: { select: { name: true, website: true } } } } },
  });
  const executions = await tx.aiExecution.findMany({
    where: { workspaceId, campaignId, createdAt: { gte: since } },
    select: { leadId: true, task: true, provider: true, model: true, status: true, inputTokens: true, outputTokens: true, costUsd: true, costIsEstimate: true },
  });
  const safety = {
    outboundEmails: await tx.outboundEmail.count({ where: { workspaceId, campaignId } }),
    sequenceEnrollments: await tx.sequenceEnrollment.count({ where: { workspaceId, campaignId } }),
    sentMessages: await tx.outboundEmail.count({ where: { workspaceId, campaignId, status: 'SENT' } }),
  };
  return { campaign, rows, executions, safety };
}, { timeout: 60_000 });

const outcome = (row: (typeof report.rows)[number]) => row.status === 'GENERATED' ? 'GENERATED'
  : row.error?.startsWith('NO_RELEVANT_OPPORTUNITY') ? 'NO_RELEVANT_OPPORTUNITY'
  : row.error?.startsWith('INSUFFICIENT_CONTEXT') ? 'INSUFFICIENT_CONTEXT'
  : row.status;
const money = (value: unknown) => Number(value ?? 0);
const usageFor = (leadId: string | null) => report.executions.filter(e => e.leadId === leadId);
const prospects = report.rows.map(row => {
  const explanation = row.scoreExplanation as Explanation;
  const checks = ((row.quality as { checks?: Check[] } | null)?.checks ?? []).filter(check => check.status === 'fail');
  const usage = usageFor(row.leadId);
  return {
    company: row.lead.company?.name ?? row.lead.email, website: row.lead.company?.website ?? null,
    outcome: outcome(row), status: row.status, reason: row.error,
    opportunity: explanation?.opportunityDecision ? {
      decision: explanation.opportunityDecision.decision,
      dimensions: Object.fromEntries(Object.entries(explanation.opportunityDecision.dimensions).map(([k, v]) => [k, v.met ? 'met' : `missing: ${v.detail}`])),
      sourceFacts: explanation.opportunityDecision.sourceFacts.map(f => f.quote), hypotheses: explanation.opportunityDecision.hypotheses,
    } : null,
    failedChecks: checks.map(check => `${check.id}: ${check.detail ?? ''}`),
    senderIdentity: explanation?.senderIdentity ?? null, excludedServiceScope: explanation?.excludedServiceScope ?? null, sourceAccess: explanation?.sourceAccess ?? null,
    draft: row.status === 'GENERATED' ? { subject: row.subject, openingLine: row.openingLine, body: row.body, cta: row.cta } : null,
    usage: { calls: usage.length, failedCalls: usage.filter(e => e.status !== 'SUCCEEDED').length,
      costUsd: Number(usage.reduce((sum, e) => sum + money(e.costUsd), 0).toFixed(6)), estimated: usage.some(e => e.costIsEstimate) },
  };
});
const byModel = Object.values(report.executions.reduce<Record<string, { provider: string; model: string; calls: number; inputTokens: number; outputTokens: number; costUsd: number }>>((acc, e) => {
  const key = `${e.provider}:${e.model}`;
  acc[key] ??= { provider: e.provider, model: e.model, calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  acc[key].calls++; acc[key].inputTokens += e.inputTokens; acc[key].outputTokens += e.outputTokens; acc[key].costUsd += money(e.costUsd);
  return acc;
}, {}));
const totals = {
  prospects: prospects.length,
  outcomes: prospects.reduce<Record<string, number>>((acc, p) => ({ ...acc, [p.outcome]: (acc[p.outcome] ?? 0) + 1 }), {}),
  costUsd: Number(byModel.reduce((sum, m) => sum + m.costUsd, 0).toFixed(6)),
  costIncludesEstimates: report.executions.some(e => e.costIsEstimate),
};
const result = { campaign: report.campaign, since: since.toISOString(), totals, byModel, safety: report.safety,
  safe: report.safety.outboundEmails === 0 && report.safety.sequenceEnrollments === 0 && report.safety.sentMessages === 0, prospects };
const out = arg('out');
if (out) writeFileSync(out, JSON.stringify(result, null, 2), { mode: 0o600 });
console.log(JSON.stringify(result, null, 2));
if (!result.safe) process.exitCode = 1;
await db().$disconnect?.();
