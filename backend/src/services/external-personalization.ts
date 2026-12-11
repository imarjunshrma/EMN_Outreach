import { z } from 'zod';
import { db, Prisma } from '../core/db.js';
import { AppError, NotFound } from '../core/errors.js';
import { audit, type Actor } from '../core/audit.js';

export const ExternalDraftBatchSchema = z.object({
  drafts: z.array(z.object({
    leadId: z.uuid(), enrollmentId: z.uuid().optional(), stepId: z.uuid(),
    subject: z.string().trim().min(1).max(998), body: z.string().trim().min(1).max(30000),
    openingLine: z.string().max(2000).optional(), cta: z.string().max(1000).optional(),
    researchSummary: z.string().max(5000).optional(), evidence: z.array(z.object({ url: z.url().max(2048), detail: z.string().max(2000).optional() })).max(20).optional(),
    rationale: z.string().max(3000).optional(), force: z.boolean().default(false),
  })).min(1).max(50),
});

export async function campaignProspects(workspaceId: string, campaignId: string, page: number, pageSize: number, includeResearch: boolean) {
  const campaign = await db().campaign.findFirst({ where: { id: campaignId, workspaceId }, select: { id: true } });
  if (!campaign) throw NotFound('Campaign');
  const [idRows, totalRows] = await Promise.all([
    db().$queryRaw<Array<{ leadId: string }>>(Prisma.sql`SELECT l."id" AS "leadId" FROM "Lead" l WHERE l."workspaceId" = ${workspaceId}::uuid AND (
      EXISTS (SELECT 1 FROM "SequenceEnrollment" e WHERE e."workspaceId" = ${workspaceId}::uuid AND e."campaignId" = ${campaignId}::uuid AND e."leadId" = l."id") OR
      EXISTS (SELECT 1 FROM "CampaignList" cl JOIN "LeadListMember" lm ON lm."listId" = cl."listId" AND lm."workspaceId" = cl."workspaceId" WHERE cl."workspaceId" = ${workspaceId}::uuid AND cl."campaignId" = ${campaignId}::uuid AND lm."leadId" = l."id")
    ) ORDER BY l."id" ASC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`),
    db().$queryRaw<Array<{ total: bigint }>>(Prisma.sql`SELECT COUNT(DISTINCT l."id") AS total FROM "Lead" l WHERE l."workspaceId" = ${workspaceId}::uuid AND (
      EXISTS (SELECT 1 FROM "SequenceEnrollment" e WHERE e."workspaceId" = ${workspaceId}::uuid AND e."campaignId" = ${campaignId}::uuid AND e."leadId" = l."id") OR
      EXISTS (SELECT 1 FROM "CampaignList" cl JOIN "LeadListMember" lm ON lm."listId" = cl."listId" AND lm."workspaceId" = cl."workspaceId" WHERE cl."workspaceId" = ${workspaceId}::uuid AND cl."campaignId" = ${campaignId}::uuid AND lm."leadId" = l."id")
    )`),
  ]);
  const ids = idRows.map(r => r.leadId);
  const [leads, enrollments] = await Promise.all([
    db().lead.findMany({ where: { workspaceId, id: { in: ids } }, include: { company: true, ...(includeResearch ? { researchReports: { orderBy: { createdAt: 'desc' as const }, take: 1, include: { evidence: { select: { url: true, title: true, sourceType: true, fetchedAt: true } } } } } : {}) } }),
    db().sequenceEnrollment.findMany({ where: { workspaceId, campaignId, leadId: { in: ids } }, select: { id: true, leadId: true, status: true } }),
  ]);
  const leadById = new Map(leads.map(l => [l.id, l]));
  const enrollmentByLead = new Map(enrollments.map(e => [e.leadId, e]));
  const drafts = await db().leadPersonalization.findMany({ where: { workspaceId, campaignId, leadId: { in: ids } }, select: { leadId: true, stepId: true, status: true, updatedAt: true, manuallyEdited: true } });
  const byLead = new Map<string, typeof drafts>();
  for (const d of drafts) byLead.set(d.leadId, [...(byLead.get(d.leadId) ?? []), d]);
  const total = Number(totalRows[0]?.total ?? 0n);
  return { data: ids.flatMap(leadId => { const lead = leadById.get(leadId); if (!lead) return []; const enrollment = enrollmentByLead.get(leadId); return [{ enrollmentId: enrollment?.id ?? null, campaignId, leadId: lead.id,
    enrollmentStatus: enrollment?.status ?? null, ...lead, company: lead.company, existingDrafts: byLead.get(lead.id) ?? [],
    missingInformation: [!lead.firstName && 'firstName', !lead.company?.name && 'company', !lead.website && 'website'].filter(Boolean),
    invalidEmail: lead.emailVerificationStatus === 'INVALID',
  }]; }), page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

export async function upsertCampaignDrafts(workspaceId: string, campaignId: string, input: z.infer<typeof ExternalDraftBatchSchema>, actor: Actor) {
  const campaign = await db().campaign.findFirst({ where: { id: campaignId, workspaceId }, select: { id: true } });
  if (!campaign) throw NotFound('Campaign');
  const results = [];
  for (const draft of input.drafts) {
    try {
      const result = await db().$transaction(async tx => {
        const [lead, step, enrollment, campaignMembership, existing] = await Promise.all([
          tx.lead.findFirst({ where: { id: draft.leadId, workspaceId }, select: { id: true } }),
          tx.sequenceStep.findFirst({ where: { id: draft.stepId, workspaceId, sequence: { campaignId, workspaceId } }, select: { id: true, order: true } }),
          draft.enrollmentId ? tx.sequenceEnrollment.findFirst({ where: { id: draft.enrollmentId, workspaceId, campaignId, leadId: draft.leadId }, select: { id: true } }) : tx.sequenceEnrollment.findFirst({ where: { workspaceId, campaignId, leadId: draft.leadId }, select: { id: true } }),
          tx.leadListMember.findFirst({ where: { workspaceId, leadId: draft.leadId, list: { campaigns: { some: { workspaceId, campaignId } } } }, select: { leadId: true } }),
          tx.leadPersonalization.findUnique({ where: { campaignId_leadId_stepId: { campaignId, leadId: draft.leadId, stepId: draft.stepId } } }),
        ]);
        if (!lead) throw new AppError('NOT_FOUND', 'Lead does not belong to this workspace.', 404);
        if (!step) throw new AppError('VALIDATION_FAILED', 'Sequence step does not belong to this campaign.', 400);
        if (draft.enrollmentId && !enrollment) throw new AppError('VALIDATION_FAILED', 'Enrollment does not match this campaign and prospect.', 400);
        if (!enrollment && !campaignMembership) throw new AppError('VALIDATION_FAILED', 'Prospect is not in a selected campaign lead list or enrolled in this campaign.', 400);
        if (existing && !draft.force && (existing.manuallyEdited || existing.status === 'APPROVED')) {
          return { leadId: draft.leadId, stepId: draft.stepId, status: 'preserved', reason: existing.status === 'APPROVED' ? 'approved draft protected' : 'manually edited draft protected', personalizationId: existing.id };
        }
        const context = { source: 'external_mcp_client', researchSummary: draft.researchSummary ?? null, evidence: draft.evidence ?? [], rationale: draft.rationale ?? null };
        const values = { subject: draft.subject, body: draft.body, openingLine: draft.openingLine ?? null, cta: draft.cta ?? null,
          status: 'GENERATED' as const, manuallyEdited: true, qualityPassed: false, quality: Prisma.DbNull,
          scoreExplanation: context, error: null, approvedAt: null, approvedById: null, approvedContentHash: null };
        const saved = existing
          ? await tx.leadPersonalization.update({ where: { id: existing.id }, data: { ...values, revision: { increment: 1 } } })
          : await tx.leadPersonalization.create({ data: { workspaceId, campaignId, leadId: draft.leadId, stepId: draft.stepId, ...values } });
        await audit(workspaceId, actor, existing ? 'personalization.external_draft_updated' : 'personalization.external_draft_created', { type: 'personalization', id: saved.id }, { leadId: draft.leadId, stepId: draft.stepId }, tx);
        return { leadId: draft.leadId, enrollmentId: enrollment?.id ?? null, stepId: draft.stepId, stepOrder: step.order, status: existing ? 'updated' : 'created', personalizationId: saved.id, updatedAt: saved.updatedAt };
      });
      results.push(result);
    } catch (error) {
      results.push({ leadId: draft.leadId, stepId: draft.stepId, status: 'failed', error: error instanceof Error ? error.message : 'Draft could not be saved.' });
    }
  }
  return { campaignId, results, counts: { created: results.filter(r => r.status === 'created').length, updated: results.filter(r => r.status === 'updated').length, preserved: results.filter(r => r.status === 'preserved').length, failed: results.filter(r => r.status === 'failed').length } };
}

export async function campaignProgress(workspaceId: string, campaignId: string) {
  if (!(await db().campaign.findFirst({ where: { id: campaignId, workspaceId }, select: { id: true } }))) throw NotFound('Campaign');
  const [eligibleRows, grouped] = await Promise.all([
    db().$queryRaw<Array<{ total: bigint }>>(Prisma.sql`SELECT COUNT(DISTINCT l."id") AS total FROM "Lead" l WHERE l."workspaceId" = ${workspaceId}::uuid AND (
      EXISTS (SELECT 1 FROM "SequenceEnrollment" e WHERE e."workspaceId" = ${workspaceId}::uuid AND e."campaignId" = ${campaignId}::uuid AND e."leadId" = l."id") OR
      EXISTS (SELECT 1 FROM "CampaignList" cl JOIN "LeadListMember" lm ON lm."listId" = cl."listId" AND lm."workspaceId" = cl."workspaceId" WHERE cl."workspaceId" = ${workspaceId}::uuid AND cl."campaignId" = ${campaignId}::uuid AND lm."leadId" = l."id")
    )`),
    db().leadPersonalization.groupBy({ by: ['status'], where: { workspaceId, campaignId }, _count: { _all: true } }),
  ]);
  const eligible = Number(eligibleRows[0]?.total ?? 0n);
  const byStatus = Object.fromEntries(grouped.map(g => [g.status, g._count._all]));
  const external = await db().leadPersonalization.count({ where: { workspaceId, campaignId, manuallyEdited: true, scoreExplanation: { path: ['source'], equals: 'external_mcp_client' } } });
  return { campaignId, totalEligibleProspects: eligible, draftsSaved: external, draftsRequiringAttention: (byStatus.BLOCKED ?? 0) + (byStatus.NEEDS_RESEARCH ?? 0) + (byStatus.FAILED ?? 0), byStatus };
}
