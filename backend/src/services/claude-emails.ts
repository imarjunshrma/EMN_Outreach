import { z } from 'zod';
import { db, Prisma } from '../core/db.js';
import { audit, type Actor } from '../core/audit.js';
import { AppError, BadRequest, NotFound } from '../core/errors.js';
import { canContact } from './compliance.js';
import { bodyContentProblem } from '../../../shared/src/template.js';
import type { UploadedMessage } from '../../../shared/src/uploaded-email-sequences.js';

/**
 * Claude-written campaigns.
 * The person gives Claude a prompt in chat; Claude (through MCP) reads the campaign's sendable prospects,
 * writes finished emails for each one and saves them here. Emails are stored as the campaign's uploaded
 * sequence set, so delivery, enrollment, threading and preview reuse the uploaded-sheet pipeline unchanged.
 * Saving never sends, never invokes Outvexa AI and never invalidates the campaign approval.
 */

type StoredMessage = UploadedMessage & { by?: 'claude' | 'user'; at?: string };

const MessageSchema = z.object({
  subject: z.string().trim().min(1).max(300),
  body: z.string().trim().min(1).max(10000),
});

export const ClaudeEmailBatchSchema = z.object({
  emails: z.array(z.object({
    leadId: z.uuid(),
    steps: z.array(MessageSchema).min(1).max(4),
    force: z.boolean().default(false),
  })).min(1).max(50),
});

export const ClaudeEmailEditSchema = z.object({ steps: z.array(MessageSchema).min(1).max(4) });

export const ClaudeEmailQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  leadId: z.uuid().optional(),
});

export const ClaudeProspectQuery = z.object({
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  after: z.uuid().optional(),
  missingOnly: z.enum(['true', 'false']).default('true').transform(v => v === 'true'),
});

const WRITABLE_STATES = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'RUNNING', 'PAUSED', 'COMPLETED'];
const OPEN_LEAD_STATUSES = ['NEW', 'RESEARCHED', 'QUALIFIED'] as const;

async function claudeCampaign(workspaceId: string, campaignId: string) {
  const c = await db().campaign.findFirst({
    where: { id: campaignId, workspaceId },
    select: { id: true, name: true, status: true, claudeWritten: true, writingPrompt: true, emailSequenceUploadId: true, icpId: true,
      lists: { select: { listId: true } }, sequence: { select: { steps: { orderBy: { order: 'asc' }, select: { order: true, delayDays: true, threadMode: true } } } } },
  });
  if (!c) throw NotFound('Campaign');
  if (!c.claudeWritten || !c.emailSequenceUploadId) throw BadRequest('VALIDATION_FAILED', 'This campaign is not a Claude-written campaign. Create it with the "Written by Claude" content source.');
  return { ...c, uploadId: c.emailSequenceUploadId, steps: c.sequence?.steps ?? [] };
}

function savedSteps(messages: StoredMessage[]) {
  return messages.map((message, index) => ({
    order: index + 1, subject: message.subject, body: message.body,
    author: message.by ?? null, updatedAt: message.at ?? null,
  }));
}

export async function listClaudeEmails(workspaceId: string, campaignId: string, q: z.infer<typeof ClaudeEmailQuery>) {
  const campaign = await claudeCampaign(workspaceId, campaignId);
  const where = { workspaceId, uploadId: campaign.uploadId, leadId: q.leadId, NOT: { messages: { equals: [] } } } satisfies Prisma.UploadedEmailSequenceWhereInput;
  const research = {
    where: { workspaceId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 3,
    select: {
      id: true, summary: true, completedAt: true,
      evidence: { where: { workspaceId }, select: { url: true, title: true } },
      claims: { where: { workspaceId, status: 'SUPPORTED' }, select: { text: true, category: true, confidence: true, evidence: { select: { url: true } } } },
    },
  } satisfies Prisma.ResearchReportFindManyArgs;
  const [total, rows] = await db().$transaction([
    db().uploadedEmailSequence.count({ where }),
    db().uploadedEmailSequence.findMany({
      where, orderBy: { leadId: 'asc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize,
      select: {
        leadId: true, email: true, messages: true,
        lead: { select: {
          firstName: true, lastName: true, title: true, website: true, linkedinUrl: true, city: true, country: true,
          researchReports: research,
          company: { select: { name: true, domain: true, industry: true, description: true, researchReports: research } },
        } },
      },
    }),
  ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  const data = rows.map(({ leadId, email, messages, lead }) => {
    const { company, researchReports, ...prospect } = lead;
    const steps = savedSteps(messages as StoredMessage[]);
    const { researchReports: companyResearch, ...companyInfo } = company ?? {};
    return {
      leadId, email, ...prospect, company: company?.name ?? null, companyInfo: company ? companyInfo : null,
      steps, research: { lead: researchReports, company: companyResearch ?? [] },
      updatedAt: steps.flatMap(step => step.updatedAt ? [step.updatedAt] : []).sort().at(-1) ?? null,
    };
  });
  return { campaignId, data, page: q.page, pageSize: q.pageSize, total, totalPages: Math.max(1, Math.ceil(total / q.pageSize)) };
}

function contentProblem(message: { subject: string; body: string }, index: number) {
  const label = index === 0 ? 'Initial email' : `Follow-up ${index}`;
  if (Array.from(message.subject).some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) return `${label}: subject contains control characters`;
  if (message.body.includes('\0')) return `${label}: body contains invalid characters`;
  if (/\{\{[^}]*\}\}/.test(`${message.subject}\n${message.body}`)) return `${label}: must be finished copy without {{template}} variables`;
  const problem = bodyContentProblem(message.body);
  return problem ? `${label}: ${problem}` : null;
}

/** Why a lead must not be written for (or emailed by) this campaign; null when it is sendable. */
async function blockReason(workspaceId: string, campaign: { id: string; icpId: string | null }, lead: {
  id: string; emailNormalized: string; country: string | null; lawfulBasis: string; status: string; emailVerificationStatus: string; emailVerifiedAt: Date | null;
  qualificationReview: string | null; qualificationReviewScoreId: string | null;
}) {
  if (!(OPEN_LEAD_STATUSES as readonly string[]).includes(lead.status)) return `lead status ${lead.status}`;
  if (lead.emailVerificationStatus !== 'VALID') return `email verification ${lead.emailVerificationStatus}`;
  const elsewhere = await db().sequenceEnrollment.findFirst({ where: { workspaceId, leadId: lead.id, campaignId: { not: campaign.id } }, select: { campaign: { select: { name: true } } } });
  if (elsewhere) return `already in campaign "${elsewhere.campaign.name}"`;
  const ok = await canContact(workspaceId, lead as Parameters<typeof canContact>[1], { icpId: campaign.icpId });
  return ok.allowed ? null : ok.reasons.join('; ');
}

const leadSelect = {
  id: true, email: true, emailNormalized: true, firstName: true, lastName: true, title: true, website: true, linkedinUrl: true, city: true, country: true,
  customFields: true, status: true, emailVerificationStatus: true, emailVerifiedAt: true, lawfulBasis: true, qualificationReview: true, qualificationReviewScoreId: true,
  company: { select: { name: true, domain: true, industry: true } },
} satisfies Prisma.LeadSelect;

/**
 * Sendable prospects for Claude to write for, in compact form (low token use).
 * Only VALID, never-contacted, compliant leads that are not in any other campaign are returned.
 * Cursor paging: pass the returned nextAfter as `after` for the next page.
 */
export async function claudeProspects(workspaceId: string, campaignId: string, q: z.infer<typeof ClaudeProspectQuery>) {
  const c = await claudeCampaign(workspaceId, campaignId);
  const listIds = c.lists.map(l => l.listId);
  const items: Array<Record<string, unknown>> = [];
  let after = q.after;
  let scanned = 0;
  let skipped = 0;
  let exhausted = false;
  while (items.length < q.pageSize && scanned < 2000) {
    const batch = listIds.length ? await db().lead.findMany({
      where: { workspaceId, id: after ? { gt: after } : undefined, listMembers: { some: { workspaceId, listId: { in: listIds } } } },
      orderBy: { id: 'asc' }, take: 200, select: leadSelect,
    }) : [];
    if (!batch.length) { exhausted = true; break; }
    const written = new Set((await db().uploadedEmailSequence.findMany({
      where: { workspaceId, uploadId: c.uploadId, leadId: { in: batch.map(l => l.id) } }, select: { leadId: true },
    })).map(r => r.leadId));
    for (const lead of batch) {
      after = lead.id;
      scanned++;
      if (q.missingOnly && written.has(lead.id)) continue;
      if (await blockReason(workspaceId, c, lead)) { skipped++; continue; }
      const custom = (lead.customFields ?? {}) as Record<string, unknown>;
      items.push({
        leadId: lead.id, email: lead.email, firstName: lead.firstName, lastName: lead.lastName, title: lead.title,
        company: (custom.co as string | undefined) ?? lead.company?.name ?? null, companyDomain: lead.company?.domain ?? null, industry: lead.company?.industry ?? null,
        website: lead.website, linkedinUrl: lead.linkedinUrl, city: lead.city, country: lead.country, hasEmails: written.has(lead.id),
      });
      if (items.length >= q.pageSize) break;
    }
  }
  return {
    campaignId: c.id, campaign: c.name, writingPrompt: c.writingPrompt, steps: c.steps,
    items, nextAfter: exhausted ? null : after ?? null, scanned, skippedNotSendable: skipped,
  };
}

/** Progress: how many sendable list members already have Claude-written emails. */
export async function claudeProgress(workspaceId: string, campaignId: string) {
  const c = await claudeCampaign(workspaceId, campaignId);
  const listIds = c.lists.map(l => l.listId);
  const [members, written, editedRows] = await Promise.all([
    listIds.length ? db().leadListMember.findMany({ where: { workspaceId, listId: { in: listIds } }, select: { leadId: true }, distinct: ['leadId'] }).then(r => r.length) : 0,
    db().uploadedEmailSequence.count({ where: { workspaceId, uploadId: c.uploadId } }),
    db().$queryRaw<Array<{ n: bigint }>>`SELECT COUNT(*) AS n FROM "UploadedEmailSequence" WHERE "workspaceId" = ${workspaceId}::uuid AND "uploadId" = ${c.uploadId}::uuid AND messages @> '[{"by":"user"}]'::jsonb`,
  ]);
  return { campaignId: c.id, status: c.status, writingPrompt: c.writingPrompt, listMembers: members, leadsWithEmails: written, editedInPanel: Number(editedRows[0]?.n ?? 0n) };
}

async function saveOne(workspaceId: string, c: Awaited<ReturnType<typeof claudeCampaign>>, leadId: string, steps: Array<{ subject: string; body: string }>, by: 'claude' | 'user', force: boolean) {
  if (!WRITABLE_STATES.includes(c.status)) throw new AppError('CAMPAIGN_STATE', `Cannot write emails for a ${c.status} campaign.`, 409);
  if (steps.length > Math.max(1, c.steps.length)) throw BadRequest('VALIDATION_FAILED', `This campaign has ${c.steps.length} step(s); got ${steps.length} emails.`);
  steps.forEach((m, i) => { const p = contentProblem(m, i); if (p) throw BadRequest('VALIDATION_FAILED', p); });
  const lead = await db().lead.findFirst({ where: { id: leadId, workspaceId }, select: leadSelect });
  if (!lead) throw NotFound('Lead');
  const existing = await db().uploadedEmailSequence.findUnique({ where: { uploadId_leadId: { uploadId: c.uploadId, leadId }, workspaceId }, select: { messages: true } });
  if (!existing || by === 'claude') {
    const inList = await db().leadListMember.findFirst({ where: { workspaceId, leadId, listId: { in: c.lists.map(l => l.listId) } }, select: { leadId: true } });
    if (!inList) throw BadRequest('VALIDATION_FAILED', 'Lead is not in this campaign\'s lead lists.');
  }
  const enrollment = await db().sequenceEnrollment.findFirst({ where: { workspaceId, campaignId: c.id, leadId }, select: { currentStepOrder: true } });
  if ((!existing || by === 'claude') && !enrollment) {
    // Never prepare content for someone this campaign must not email (no bounce risk, no duplicates).
    const reason = await blockReason(workspaceId, c, lead);
    if (reason) return { leadId, status: 'skipped' as const, reason };
  }
  const prior = (existing?.messages as StoredMessage[] | undefined) ?? [];
  if (by === 'claude' && !force && prior.some(m => m.by === 'user')) return { leadId, status: 'preserved' as const, reason: 'edited in the panel' };
  if (by === 'user' && steps.length < prior.length) {
    throw BadRequest('VALIDATION_FAILED', `Provide all ${prior.length} existing steps with a subject and body.`);
  }
  const sent = enrollment?.currentStepOrder ?? 0; // steps already delivered keep their exact text
  const at = new Date().toISOString();
  const messages: StoredMessage[] = steps.map((m, i) => i < sent && prior[i] ? prior[i] : { subject: m.subject, body: m.body, by, at });
  for (let i = steps.length; i < prior.length; i++) messages[i] = prior[i];
  const payload = messages as unknown as Prisma.InputJsonValue;
  if (existing) {
    const changed = await db().uploadedEmailSequence.updateMany({
      where: { workspaceId, uploadId: c.uploadId, leadId, messages: { equals: existing.messages as Prisma.InputJsonValue } },
      data: { messages: payload },
    });
    if (!changed.count) throw new AppError('CONFLICT', 'The saved emails changed. Read them again before editing.', 409);
  } else {
    await db().uploadedEmailSequence.create({ data: { workspaceId, uploadId: c.uploadId, leadId, email: lead.emailNormalized, messages: payload } });
  }
  return { leadId, status: existing ? 'updated' as const : 'created' as const, steps: messages.length, keptSentSteps: Math.min(sent, messages.length), emails: savedSteps(messages) };
}

/** Save up to 50 leads' emails written by Claude. Never sends and never changes campaign approval. */
export async function saveClaudeEmails(workspaceId: string, campaignId: string, input: z.infer<typeof ClaudeEmailBatchSchema>, actor: Actor) {
  const c = await claudeCampaign(workspaceId, campaignId);
  const results: Array<{ leadId: string; status: string; reason?: string }> = [];
  for (const e of input.emails) {
    try { results.push(await saveOne(workspaceId, c, e.leadId, e.steps, 'claude', e.force)); }
    catch (error) { results.push({ leadId: e.leadId, status: 'failed' as const, reason: error instanceof Error ? error.message : 'Could not be saved' }); }
  }
  const count = (s: string) => results.filter(r => r.status === s).length;
  const counts = { created: count('created'), updated: count('updated'), preserved: count('preserved'), skipped: count('skipped'), failed: count('failed') };
  await audit(workspaceId, actor, 'campaign.claude_emails_saved', { type: 'campaign', id: c.id }, counts);
  return { campaignId: c.id, counts, results };
}

/** Edit one lead's emails from the panel. Claude will not overwrite these unless asked with force. */
export async function editClaudeEmail(workspaceId: string, campaignId: string, leadId: string, input: z.infer<typeof ClaudeEmailEditSchema>, actor: Actor) {
  const c = await claudeCampaign(workspaceId, campaignId);
  const result = await saveOne(workspaceId, c, leadId, input.steps, 'user', true);
  if (result.status === 'skipped') throw BadRequest('VALIDATION_FAILED', `This lead cannot be emailed: ${result.reason}`);
  await audit(workspaceId, actor, 'campaign.claude_email_edited', { type: 'campaign', id: c.id }, { leadId });
  return result;
}

/** Remove a lead's emails (they will not be enrolled). Leads already enrolled keep what was sent. */
export async function removeClaudeEmail(workspaceId: string, campaignId: string, leadId: string, actor: Actor) {
  const c = await claudeCampaign(workspaceId, campaignId);
  const enrolled = await db().sequenceEnrollment.findFirst({ where: { workspaceId, campaignId: c.id, leadId }, select: { id: true } });
  if (enrolled) throw new AppError('CONFLICT', 'This lead is already enrolled. Stop the prospect instead.', 409);
  await db().uploadedEmailSequence.deleteMany({ where: { workspaceId, uploadId: c.uploadId, leadId } });
  await audit(workspaceId, actor, 'campaign.claude_email_removed', { type: 'campaign', id: c.id }, { leadId });
  return { ok: true };
}

/** Save the campaign's writing prompt. Content only guides Claude, so approval is not affected. */
export async function setWritingPrompt(workspaceId: string, campaignId: string, writingPrompt: string | null, actor: Actor) {
  const c = await claudeCampaign(workspaceId, campaignId);
  await db().campaign.update({ where: { id: c.id }, data: { writingPrompt: writingPrompt?.trim() || null } });
  await audit(workspaceId, actor, 'campaign.writing_prompt_saved', { type: 'campaign', id: c.id });
  return { ok: true, writingPrompt: writingPrompt?.trim() || null };
}
