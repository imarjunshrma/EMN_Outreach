import { googleManagesMailboxAuthentication } from '../../../shared/src/provider-registry.js';
import { matchingUploadedLeadIds, uploadedMessages } from './uploaded-email-sequences.js';
import { blockBrowserE2eDelivery } from '../core/browser-e2e-safety.js';
import { bounceFailureClass, CampaignSendingPolicy, mailboxAuthenticationReason, mailboxSendingPolicy, providerFailureClass } from './deliverability.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { db, Prisma } from '../core/db.js';
import { adapters } from '../core/container.js';
import { randomToken, sha256, verifyPayload } from '../core/crypto.js';
import { AppError, BadRequest, NotFound } from '../core/errors.js';
import { audit, notifyWorkspace, publish, WORKER_ACTOR, type Actor } from '../core/audit.js';
import { enqueue, queue, QUEUES } from '../core/queues.js';
import { acquireLock } from '../core/redis.js';
import { logger } from '../core/logger.js';
import { ProviderError } from '../../../integrations/src/http.js';
import { buildMime } from '../../../integrations/src/email/mime.js';
import { campaignLinks, campaignMessage, finishCampaignBody, normalizeCampaignText } from './campaign-rendering.js';
import { renderTemplate, lintTemplate, bodyContentProblem } from '../../../shared/src/template.js';
import { DEFAULT_WINDOW, SendingWindowSchema, computeNextStepAt, isInWindow, isIanaTimezone, isValidZone, nextWindowStart, spreadInWindow, startOfDayIn, startOfNextDayIn, type SendingWindow } from '../../../shared/src/schedule.js';
import { addSuppression } from './compliance.js';
import { canContactCampaign } from './prospect-address.js';
import { getAuth, markNeedsReauth } from './accounts.js';
import { readSettings, unsubscribeToken } from './workspace.js';
import { factCheck, generateEmail, leadVars } from './intelligence.js';
import { emitEvent } from './automation.js';
import { variantSeedFor, contentHashOf, createBatch, cancelPreparationBatches, isAutoSendCampaign, WAITING_MARKER } from './personalization.js';
import { buildSnapshot } from './ai-studio.js';
import { CampaignAiOverridesSchema } from '../../../shared/src/ai-studio.js';
import { captureCampaignTaskExecution } from './ai.js';
import { queryableIds } from '../../../shared/src/autonomous-evidence.js';

// =====================================================================================
// Campaign management
// =====================================================================================

export const CampaignSettingsSchema = z.object({
  name: z.string().min(1).max(150),
  timezone: z.string().refine(isIanaTimezone, 'Unknown IANA timezone').default('UTC'),
  useLeadTimezone: z.boolean().default(true),
  sendingWindow: SendingWindowSchema.default(DEFAULT_WINDOW),
  dailyNewLeadLimit: z.number().int().min(1).max(1000).default(25),
  dailySendLimit: z.number().int().min(1).max(5000).default(100),
  sendingPolicy: CampaignSendingPolicy.nullable().optional(),
  stopOnReply: z.boolean().default(true),
  stopOnAutoReply: z.boolean().default(false),
  reviewMode: z.enum(['NONE', 'AI_CONTENT_ONLY', 'ALL']).default('AI_CONTENT_ONLY'),
  requireFactCheck: z.boolean().default(true),
  trackOpens: z.boolean().default(false),
  trackClicks: z.boolean().default(false),
  requireVerifiedEmail: z.boolean().default(true),
  minLeadScore: z.number().int().min(0).max(100).nullable().default(null),
  maxBounceRatePct: z.number().min(0.5).max(50).default(5),
  maxComplaints: z.number().int().min(1).max(100).default(1),
  usePregeneratedAi: z.boolean().default(true),
  scheduledStartAt: z.union([z.iso.datetime({ offset: true }).transform(value => new Date(value)), z.date()]).nullable().default(null),
});

// Zod applies nested defaults even after partial(). PATCH must preserve omitted settings.
const campaignSettingsShape = CampaignSettingsSchema.shape;
const patchSettingsShape = Object.fromEntries(Object.entries(campaignSettingsShape).map(([key, schema]) => [
  key, schema instanceof z.ZodDefault ? schema.unwrap() : schema,
])) as {
  [K in keyof typeof campaignSettingsShape]: typeof campaignSettingsShape[K] extends z.ZodDefault<infer Inner>
    ? Inner : typeof campaignSettingsShape[K];
};
export const CampaignUpdateSchema = z.object(patchSettingsShape).partial();

export const CampaignCreateSchema = CampaignSettingsSchema.extend({ emailSequenceUploadId: z.uuid().optional(), contentSource: z.enum(['ai', 'uploaded', 'single', 'claude']).optional(), writingPrompt: z.string().trim().max(20000).optional(),
  singleMessage: z.object({ subject: z.string().trim().min(1).max(300), body: z.string().trim().min(1).max(10000), listId: z.uuid(), accountId: z.uuid() }).optional() });

export const CampaignAiSchema = z.object({
  aiProfileId: z.string().uuid().nullable().optional(),
  icpId: z.string().uuid().nullable().optional(),
  aiOverrides: CampaignAiOverridesSchema.optional(),
  maxAiCostPerLeadUsd: z.number().min(0).max(100).nullable().optional(),
  usePregeneratedAi: z.boolean().optional(),
});

export const StepSchema = z.object({
  delayDays: z.number().int().min(0).max(90),
  threadMode: z.enum(['NEW_THREAD', 'REPLY_IN_THREAD']).default('REPLY_IN_THREAD'),
  personalizationMode: z.enum(['TEMPLATE_ONLY', 'AI_FIRST_LINE', 'AI_FULL']).default('TEMPLATE_ONLY'),
  condition: z.enum(['ALWAYS', 'IF_OPENED', 'IF_NOT_OPENED']).default('ALWAYS'),
  aiInstructions: z.string().max(5000).nullable().optional(),
  variants: z.array(z.object({ label: z.string().min(1).max(5), subject: z.string().max(300), body: z.string().min(1).max(10000), weight: z.number().int().min(1).max(100).default(1), aiInstructions: z.string().max(5000).nullable().optional() })).min(1).max(5),
});
export const SequenceSchema = z.object({ steps: z.array(StepSchema).min(1).max(10) });

const EDITABLE_STATES = ['DRAFT', 'PREPARING', 'PENDING_APPROVAL', 'APPROVED', 'RUNNING', 'PAUSED'];

async function getCampaignOr404(workspaceId: string, id: string) {
  const c = await db().campaign.findFirst({ where: { id, workspaceId } });
  if (!c) throw NotFound('Campaign');
  return c;
}

/**
 * An existing list whose members are exactly `leadIds`, so a campaign built from an uploaded email sheet
 * reuses it instead of copying the same leads into yet another list. User-made lists win over earlier
 * "Email sheet" lists; the oldest match wins otherwise.
 */
async function findListWithExactLeads(tx: Prisma.TransactionClient, workspaceId: string, leadIds: string[]): Promise<string | undefined> {
  if (!leadIds.length) return undefined;
  const containing = await tx.leadListMember.groupBy({ by: ['listId'], where: { workspaceId, leadId: { in: leadIds } }, _count: { _all: true } });
  const fullMatches = containing.filter((r) => r._count._all === leadIds.length).map((r) => r.listId);
  if (!fullMatches.length) return undefined;
  const sizes = await tx.leadListMember.groupBy({ by: ['listId'], where: { workspaceId, listId: { in: fullMatches } }, _count: { _all: true } });
  const exact = new Set(sizes.filter((r) => r._count._all === leadIds.length).map((r) => r.listId));
  if (!exact.size) return undefined;
  const lists = await tx.leadList.findMany({ where: { workspaceId, id: { in: [...exact] } }, select: { id: true, name: true }, orderBy: { createdAt: 'asc' } });
  return (lists.find((l) => !l.name.startsWith('Email sheet: ')) ?? lists[0])?.id;
}

export async function createCampaign(workspaceId: string, input: z.infer<typeof CampaignCreateSchema>, actor: Actor) {
  const { contentSource, singleMessage, writingPrompt, ...settings } = input;
  const singleEmail = contentSource === 'single';
  const claudeWritten = contentSource === 'claude';
  if ((singleEmail && input.emailSequenceUploadId) || (!singleEmail && singleMessage) || (claudeWritten && input.emailSequenceUploadId)) {
    throw BadRequest('VALIDATION_FAILED', 'Choose one campaign content source.');
  }
  const defaultSteps: Array<{ order: number; delayDays: number; threadMode: 'NEW_THREAD' | 'REPLY_IN_THREAD'; subject: string; body: string }> = [
    { order: 1, delayDays: 0, threadMode: 'NEW_THREAD', subject: 'Quick question, {{firstName|there}}', body: 'Hi {{firstName|there}},\n\n[Write your message here]\n\nBest,\n{{sender.name}}' }, // a campaign cannot be approved until this is replaced
    { order: 2, delayDays: 3, threadMode: 'REPLY_IN_THREAD', subject: 'Re: Quick question', body: 'Hi {{firstName|there}},\n\nJust following up on my note. Would it be useful if I shared a short example of our work, or should I close the loop?\n\nBest,\n{{sender.name}}' },
    { order: 3, delayDays: 5, threadMode: 'REPLY_IN_THREAD', subject: 'Re: Quick question', body: 'Hi {{firstName|there}},\n\nOne more thought: if improving short-form content or paid social is on your roadmap, I can share a relevant example. Would that be useful?\n\nBest,\n{{sender.name}}' },
    { order: 4, delayDays: 7, threadMode: 'REPLY_IN_THREAD', subject: 'Re: Quick question', body: 'Hi {{firstName|there}},\n\nI will leave it here for now. If this becomes relevant later, happy to reconnect. Should I close this out?\n\nBest,\n{{sender.name}}' },
  ];
  const c = await db().$transaction(async tx => {
    let listId: string | undefined;
    if (singleMessage) {
      const list = await tx.leadList.findFirst({ where: { workspaceId, id: singleMessage.listId }, select: { id: true } });
      if (!list) throw NotFound('Lead list');
      const mailbox = await tx.emailAccount.findFirst({ where: { workspaceId, id: singleMessage.accountId, status: 'CONNECTED', operatorPaused: false }, select: { id: true } });
      if (!mailbox) throw BadRequest('ACCOUNT_NOT_CONNECTED', 'Select a connected sending mailbox.');
      listId = list.id;
    }
    const steps = singleEmail
      ? [{ ...defaultSteps[0], ...(singleMessage ? { subject: singleMessage.subject, body: singleMessage.body } : {}) }]
      : defaultSteps;
    if (input.emailSequenceUploadId) {
      const upload = await tx.emailSequenceUpload.findFirst({ where: { id: input.emailSequenceUploadId, workspaceId }, select: { id: true } });
      if (!upload) throw NotFound('Email sequence upload');
      const leads = await tx.uploadedEmailSequence.findMany({ where: { workspaceId, uploadId: upload.id, lead: { workspaceId } }, select: { leadId: true, email: true, lead: { select: { emailNormalized: true } } } });
      const matched = leads.filter(row => row.email === row.lead.emailNormalized);
      if (!matched.length) throw BadRequest('VALIDATION_FAILED', 'This upload has no sequences matching current workspace recipients.');
      const leadIds = [...new Set(matched.map(({ leadId }) => leadId))];
      listId = await findListWithExactLeads(tx, workspaceId, leadIds);
      if (!listId) {
        const list = await tx.leadList.create({ data: { workspaceId, name: `Email sheet: ${input.name.slice(0, 65)} · ${randomUUID().slice(0, 8)}` } });
        listId = list.id;
        await tx.leadListMember.createMany({ data: leadIds.map((leadId) => ({ workspaceId, listId: list.id, leadId })) });
      }
    }
    const emailSequenceUploadId = input.emailSequenceUploadId ?? (contentSource === 'uploaded' || claudeWritten
      ? (await tx.emailSequenceUpload.create({ data: { workspaceId, fileName: claudeWritten ? 'Claude-written emails' : 'Campaign email sheets', summary: claudeWritten ? { claudeWritten: true } : {}, errors: [] } })).id
      : undefined);
    return tx.campaign.create({
      data: {
        workspaceId, ...settings, singleEmail, ...(singleEmail ? { reviewMode: 'NONE' as const, usePregeneratedAi: false } : {}),
        // Claude-written campaigns: the person reviews in the panel whenever they like; content is never held per email.
        ...(claudeWritten ? { claudeWritten: true, writingPrompt: writingPrompt || null, reviewMode: 'NONE' as const, usePregeneratedAi: false } : {}), emailSequenceUploadId, sendingPolicy: input.sendingPolicy ?? Prisma.DbNull, sendingWindow: input.sendingWindow as Prisma.InputJsonValue,
        ...(listId ? { lists: { create: { workspaceId, listId } } } : {}),
        ...(singleMessage ? { accounts: { create: { workspaceId, emailAccountId: singleMessage.accountId } } } : {}),
        sequence: { create: { workspaceId, steps: { create: steps.map(step => ({
          workspaceId, order: step.order, delayDays: step.delayDays, threadMode: emailSequenceUploadId ? 'NEW_THREAD' : step.threadMode,
          variants: { create: { workspaceId, label: 'A', subject: emailSequenceUploadId ? '' : step.subject, body: emailSequenceUploadId ? 'Uploaded email' : step.body } },
        })) } } },
      },
    });
  });
  await audit(workspaceId, actor, 'campaign.created', { type: 'campaign', id: c.id });
  return c;
}

export async function appendCampaignSheet(workspaceId: string, id: string, uploadId: string, actor: Actor) {
  const result = await db().$transaction(async tx => {
    // Serialize appends with other campaign writes, including approval and start.
    const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Campaign" WHERE id = ${id}::uuid AND "workspaceId" = ${workspaceId}::uuid FOR UPDATE
    `;
    if (!locked) throw NotFound('Campaign');
    const c = await tx.campaign.findUniqueOrThrow({ where: { id }, include: { lists: true, emailSequenceUpload: { select: { summary: true } } } });
    if (!c.emailSequenceUploadId) throw BadRequest('VALIDATION_FAILED', 'Choose the Uploaded Email Sheet campaign type.');
    if (!['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PAUSED', 'COMPLETED'].includes(c.status)) {
      throw new AppError('CAMPAIGN_STATE', 'Pause a running campaign before adding sheets.', 409);
    }
    const source = await tx.emailSequenceUpload.findFirst({ where: { id: uploadId, workspaceId }, select: { id: true } });
    if (!source) throw NotFound('Email sequence upload');

    const incoming = await tx.$queryRaw<Array<{ leadId: string; duplicate: boolean }>>`
      SELECT s."leadId", EXISTS (
        SELECT 1 FROM "UploadedEmailSequence" prior
        WHERE prior."workspaceId" = s."workspaceId" AND prior."uploadId" = ${c.emailSequenceUploadId}::uuid
          AND (prior."leadId" = s."leadId" OR prior.email = s.email)
      ) AS duplicate
      FROM "UploadedEmailSequence" s
      JOIN "Lead" l ON l.id = s."leadId" AND l."workspaceId" = s."workspaceId" AND l."emailNormalized" = s.email
      WHERE s."workspaceId" = ${workspaceId}::uuid AND s."uploadId" = ${uploadId}::uuid
    `;
    if (!incoming.length) throw BadRequest('VALIDATION_FAILED', 'This upload has no sequences matching current workspace recipients.');
    const leadIds = incoming.filter(row => !row.duplicate).map(row => row.leadId);
    const counts = { added: leadIds.length, duplicates: incoming.length - leadIds.length };
    if (!counts.added) return counts;

    const linkedLists = c.lists.map(link => link.listId);
    const covered = new Set((await tx.leadListMember.findMany({
      where: { workspaceId, listId: { in: linkedLists }, leadId: { in: leadIds } },
      select: { leadId: true }, distinct: ['leadId'],
    })).map(row => row.leadId));
    const missing = leadIds.filter(leadId => !covered.has(leadId));
    const prior = c.emailSequenceUpload?.summary as { campaignId?: string; listId?: string } | null;
    let listId = prior?.campaignId === id && prior.listId && linkedLists.includes(prior.listId) ? prior.listId : undefined;
    const reusableListId = !linkedLists.length ? await findListWithExactLeads(tx, workspaceId, missing) : undefined;
    if (reusableListId) {
      await tx.campaignList.create({ data: { workspaceId, campaignId: id, listId: reusableListId } });
    } else if (missing.length) {
      if (!listId) {
        const list = await tx.leadList.create({ data: { workspaceId, name: `Email sheet: ${c.name.slice(0, 65)} · ${randomUUID().slice(0, 8)}` } });
        listId = list.id;
        await tx.campaignList.create({ data: { workspaceId, campaignId: id, listId } });
      }
      const audienceListId = listId;
      await tx.leadListMember.createMany({ data: missing.map(leadId => ({ workspaceId, listId: audienceListId, leadId })), skipDuplicates: true });
    }

    // The approved content hash references an immutable set. Publish a new set only after copying both batches.
    const snapshot = await tx.emailSequenceUpload.create({
      data: { workspaceId, fileName: 'Campaign email sheets', summary: { campaignId: id, ...(listId ? { listId } : {}) }, errors: [] },
    });
    await tx.$executeRaw`
      INSERT INTO "UploadedEmailSequence" ("workspaceId", "uploadId", "leadId", email, messages)
      SELECT "workspaceId", ${snapshot.id}::uuid, "leadId", email, messages
      FROM "UploadedEmailSequence"
      WHERE "workspaceId" = ${workspaceId}::uuid AND "uploadId" = ${c.emailSequenceUploadId}::uuid
    `;
    await tx.$executeRaw`
      INSERT INTO "UploadedEmailSequence" ("workspaceId", "uploadId", "leadId", email, messages)
      SELECT "workspaceId", ${snapshot.id}::uuid, "leadId", email, messages
      FROM "UploadedEmailSequence"
      WHERE "workspaceId" = ${workspaceId}::uuid AND "uploadId" = ${uploadId}::uuid AND "leadId" = ANY(${leadIds}::uuid[])
    `;
    await tx.campaign.update({
      where: { id }, data: {
        emailSequenceUploadId: snapshot.id, schedulerState: Prisma.DbNull,
        ...(c.status === 'DRAFT' ? {} : {
          status: 'PENDING_APPROVAL', approvedContentHash: null, approvedAt: null, approvedById: null,
          completedAt: null, pauseReason: 'Email sheets added. Approval required.',
        }),
      },
    });
    return counts;
  }, { timeout: 30_000 });
  if (result.added) await audit(workspaceId, actor, 'campaign.email_sheet_added', { type: 'campaign', id }, { uploadId, ...result });
  return result;
}

/** Any edit to an approved campaign sends it back for approval and stops sending until re-approved. */
async function invalidateApproval(campaignId: string) {
  const c = await db().campaign.findUniqueOrThrow({ where: { id: campaignId } });
  if (['APPROVED', 'RUNNING', 'PAUSED'].includes(c.status)) {
    await db().campaign.update({ where: { id: campaignId }, data: { status: 'PENDING_APPROVAL', approvedContentHash: null, approvedAt: null, approvedById: null, pauseReason: 'Edited after approval — re-approval required', pausedAt: new Date() } });
  }
}

export async function updateCampaign(workspaceId: string, id: string, input: Partial<z.infer<typeof CampaignSettingsSchema>>, actor: Actor) {
  const c = await getCampaignOr404(workspaceId, id);
  if (!EDITABLE_STATES.includes(c.status)) throw new AppError('CAMPAIGN_STATE', `Cannot edit a ${c.status} campaign`, 409);
  await db().campaign.update({ where: { id }, data: { ...input, sendingPolicy: input.sendingPolicy === null ? Prisma.DbNull : input.sendingPolicy, sendingWindow: input.sendingWindow as Prisma.InputJsonValue | undefined } });
  await invalidateApproval(id);
  await audit(workspaceId, actor, 'campaign.updated', { type: 'campaign', id }, { fields: Object.keys(input) });
  return getCampaign(workspaceId, id);
}

export async function saveSequence(workspaceId: string, id: string, input: z.infer<typeof SequenceSchema>, actor: Actor) {
  const c = await getCampaignOr404(workspaceId, id);
  if (!EDITABLE_STATES.includes(c.status)) throw new AppError('CAMPAIGN_STATE', `Cannot edit a ${c.status} campaign`, 409);
  if (c.singleEmail && (input.steps.length !== 1 || input.steps[0].variants.length !== 1
    || input.steps[0].personalizationMode !== 'TEMPLATE_ONLY' || input.steps[0].condition !== 'ALWAYS')) {
    throw BadRequest('VALIDATION_FAILED', 'Single email campaigns use one message with no follow-ups or AI.');
  }
  if (c.emailSequenceUploadId && (input.steps.length !== 4 || input.steps.some(step => step.personalizationMode !== 'TEMPLATE_ONLY' || step.condition !== 'ALWAYS'))) {
    throw BadRequest('VALIDATION_FAILED', 'Uploaded sequences use four schedule slots, unconditional timing and uploaded content only.');
  }
  const seq = await db().sequence.findUniqueOrThrow({ where: { campaignId: id }, include: { steps: { include: { variants: true } } } });
  await db().$transaction(async (tx) => {
    for (let i = 0; i < input.steps.length; i++) {
      const s = input.steps[i];
      const order = i + 1;
      const step = await tx.sequenceStep.upsert({
        where: { sequenceId_order: { sequenceId: seq.id, order } },
        update: { delayDays: order === 1 ? 0 : s.delayDays, threadMode: order === 1 ? 'NEW_THREAD' : s.threadMode, personalizationMode: s.personalizationMode, condition: order === 1 ? 'ALWAYS' : s.condition, aiInstructions: s.aiInstructions?.trim() || null },
        create: { workspaceId, sequenceId: seq.id, order, delayDays: order === 1 ? 0 : s.delayDays, threadMode: order === 1 ? 'NEW_THREAD' : s.threadMode, personalizationMode: s.personalizationMode, condition: order === 1 ? 'ALWAYS' : s.condition, aiInstructions: s.aiInstructions?.trim() || null },
      });
      for (const v of s.variants) {
        const vd = { subject: v.subject, body: v.body, weight: v.weight, aiInstructions: v.aiInstructions?.trim() || null };
        await tx.sequenceStepVariant.upsert({ where: { stepId_label: { stepId: step.id, label: v.label } }, update: vd, create: { workspaceId, stepId: step.id, label: v.label, ...vd } });
      }
      const keep = new Set(s.variants.map((v) => v.label));
      const removeVariants = await tx.sequenceStepVariant.findMany({ where: { stepId: step.id, label: { notIn: [...keep] } }, include: { _count: { select: { outboundEmails: true } } } });
      for (const rv of removeVariants) {
        if (rv._count.outboundEmails > 0) throw new AppError('CONFLICT', `Variant ${rv.label} of step ${order} has already been sent and cannot be removed`, 409);
        await tx.sequenceStepVariant.delete({ where: { id: rv.id } });
      }
    }
    const extra = await tx.sequenceStep.findMany({ where: { sequenceId: seq.id, order: { gt: input.steps.length } }, include: { _count: { select: { outboundEmails: true } } } });
    for (const st of extra) {
      if (st._count.outboundEmails > 0) throw new AppError('CONFLICT', `Step ${st.order} has already been sent and cannot be removed`, 409);
      await tx.sequenceStep.delete({ where: { id: st.id } });
    }
  });
  await invalidateApproval(id);
  await audit(workspaceId, actor, 'campaign.sequence_saved', { type: 'campaign', id }, { steps: input.steps.length });
  return getCampaign(workspaceId, id);
}

export async function setCampaignLists(workspaceId: string, id: string, listIds: string[], actor: Actor) {
  await getCampaignOr404(workspaceId, id);
  const lists = await db().leadList.findMany({ where: { workspaceId, id: { in: listIds } } });
  if (lists.length !== new Set(listIds).size) throw NotFound('List');
  await db().$transaction([
    db().campaignList.deleteMany({ where: { campaignId: id } }),
    db().campaignList.createMany({ data: lists.map((l) => ({ workspaceId, campaignId: id, listId: l.id })) }),
  ]);
  await invalidateApproval(id);
  await audit(workspaceId, actor, 'campaign.lists_set', { type: 'campaign', id }, { listIds });
}

export async function setCampaignAccounts(workspaceId: string, id: string, accountIds: string[], actor: Actor) {
  await getCampaignOr404(workspaceId, id);
  const accounts = await db().emailAccount.findMany({ where: { workspaceId, id: { in: accountIds } } });
  if (accounts.length !== new Set(accountIds).size) throw NotFound('Email account');
  await db().$transaction([
    db().campaignEmailAccount.deleteMany({ where: { campaignId: id } }),
    db().campaignEmailAccount.createMany({ data: accounts.map((a) => ({ workspaceId, campaignId: id, emailAccountId: a.id })) }),
  ]);
  await invalidateApproval(id);
  await audit(workspaceId, actor, 'campaign.accounts_set', { type: 'campaign', id }, { accountIds });
}

export async function getCampaign(workspaceId: string, id: string) {
  const c = await db().campaign.findFirst({
    where: { id, workspaceId },
    include: {
      sequence: { include: { steps: { orderBy: { order: 'asc' }, include: { variants: { orderBy: { label: 'asc' } } } } } },
      lists: { include: { list: { select: { id: true, name: true, _count: { select: { members: true } } } } } },
      accounts: { include: { emailAccount: { select: { id: true, emailAddress: true, status: true, provider: true, sendingProvider: true, operatorPaused: true, sendingWindow: true } } } },
      serviceSelections: { include: { serviceVersion: { include: { service: { select: { id: true, name: true } } } } } },
    },
  });
  if (!c) throw NotFound('Campaign');
  return c;
}

export async function listCampaigns(workspaceId: string) {
  const cs = await db().campaign.findMany({ where: { workspaceId }, orderBy: { createdAt: 'desc' } });
  const counts = await db().emailEvent.groupBy({ by: ['campaignId', 'type'], where: { workspaceId, campaignId: { in: cs.map((c) => c.id) } }, _count: { _all: true } });
  const enr = await db().sequenceEnrollment.groupBy({ by: ['campaignId'], where: { workspaceId }, _count: { _all: true } });
  return cs.map((c) => {
    const get = (t: string) => counts.find((x) => x.campaignId === c.id && x.type === t)?._count._all ?? 0;
    return { ...c, stats: { enrolled: enr.find((e) => e.campaignId === c.id)?._count._all ?? 0, sent: get('SENT'), replied: get('REPLIED'), bounced: get('BOUNCED_HARD'), unsubscribed: get('UNSUBSCRIBED') } };
  });
}

type FullCampaign = Awaited<ReturnType<typeof getCampaign>>;

export function contentHash(c: FullCampaign): string {
  const payload = {
    ...(c.emailSequenceUploadId ? { uploaded: c.emailSequenceUploadId } : {}),
    settings: [c.name, c.timezone, c.useLeadTimezone, c.sendingWindow, c.dailyNewLeadLimit, c.dailySendLimit, c.stopOnReply, c.stopOnAutoReply, c.reviewMode, c.requireFactCheck, c.trackOpens, c.trackClicks, c.requireVerifiedEmail, c.minLeadScore, c.maxBounceRatePct, c.maxComplaints],
    ...(c.sendingPolicy ? { sendingPolicy: CampaignSendingPolicy.parse(c.sendingPolicy) } : {}),
    steps: c.sequence?.steps.map((s) => [s.order, s.delayDays, s.threadMode, s.personalizationMode, s.condition, s.aiInstructions, s.variants.map((v) => [v.label, v.subject, v.body, v.weight, v.aiInstructions])]),
    ai: [c.aiProfileId, c.icpId, c.aiOverrides, c.maxAiCostPerLeadUsd?.toString() ?? null, c.usePregeneratedAi, c.scheduledStartAt?.toISOString() ?? null],
    lists: c.lists.map((l) => l.listId).sort(),
    accounts: c.accounts.map((a) => a.emailAccountId).sort(),
    services: c.serviceSelections.map((s) => [s.serviceVersionId, s.isPreferred]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  };
  return sha256(JSON.stringify(payload));
}

export async function validateCampaign(workspaceId: string, id: string) {
  const c = await getCampaign(workspaceId, id);
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  const blocking: string[] = [];
  const warnings: string[] = [];
  const steps = c.sequence?.steps ?? [];
  if (!steps.length) blocking.push('Sequence has no steps');
  if (steps.some((s) => s.personalizationMode !== 'TEMPLATE_ONLY')) {
    const approvedServiceCount = await db().campaignServiceSelection.count({ where: { workspaceId, campaignId: id, serviceVersion: { status: 'APPROVED', service: { isArchived: false } } } });
    if (!approvedServiceCount) blocking.push('AI-personalized campaigns need at least one approved EMN service selected under AI personalization.');
  }
  for (const s of steps) {
    for (const v of c.emailSequenceUploadId ? [] : s.variants) {
      if ((s.order === 1 || s.threadMode === 'NEW_THREAD') && !v.subject.trim()) blocking.push(`Step ${s.order} variant ${v.label} needs a subject`);
      const unknown = [...lintTemplate(v.subject), ...lintTemplate(v.body)];
      if (unknown.length) blocking.push(`Step ${s.order} variant ${v.label} uses unknown variables: ${[...new Set(unknown)].join(', ')}`);
      // The AI writes the whole email in AI_FULL mode (the template is its guidance); otherwise this text is what gets sent.
      const problem = s.personalizationMode === 'AI_FULL' ? null : bodyContentProblem(v.body.replace(/\{\{\s*aiFirstLine\s*\}\}/g, ''));
      if (problem) blocking.push(`Step ${s.order} variant ${v.label}: ${problem}. Write the email before submitting.`);
      if (s.personalizationMode === 'AI_FIRST_LINE' && !v.body.includes('aiFirstLine')) warnings.push(`Step ${s.order} variant ${v.label} uses AI first line but the body has no {{aiFirstLine}} placeholder`);
    }
    if (s.condition !== 'ALWAYS') blocking.push(`Step ${s.order} must use an unconditional schedule. Open signals cannot control sending.`);
  }
  if (c.emailSequenceUploadId && !(await db().uploadedEmailSequence.findFirst({
    where: { workspaceId, uploadId: c.emailSequenceUploadId }, select: { leadId: true },
  }))) blocking.push('Add at least one email sheet with valid recipients.');
  if (!c.lists.length) blocking.push('Select at least one lead list');
  const connected = c.accounts.filter(({ emailAccount }) => emailAccount.status === 'CONNECTED' && !emailAccount.operatorPaused
    && (emailAccount.sendingWindow as { participateInRotation?: boolean })?.participateInRotation !== false);
  if (!connected.length) blocking.push('Select at least one connected sending mailbox');
  if (c.accounts.length > connected.length) warnings.push(`${c.accounts.length - connected.length} selected mailbox(es) are not connected and will not send`);
  if (connected.length) {
    // Same authoritative verdict as enrollment and send time: a campaign is blocked only if no selected mailbox can send.
    const domainRows = await db().domain.findMany({ where: { workspaceId }, select: { name: true, spfStatus: true, dkimStatus: true, dmarcStatus: true, lastCheckedAt: true, sendingHoldReason: true, authSummary: true } });
    const byName = new Map(domainRows.map(d => [d.name.toLowerCase(), d]));
    const connections = await campaignSmtpConfigs(workspaceId, connected.map(({ emailAccountId }) => emailAccountId));
    const unauthenticated = connected.map(({ emailAccount }) => ({ email: emailAccount.emailAddress,
      reason: mailboxAuthenticationReason(byName.get(emailAccount.emailAddress.split('@').at(-1)?.toLowerCase() ?? '') ?? null, { ...emailAccount, connectionConfig: connections.get(emailAccount.id) }) })).filter(m => m.reason);
    if (unauthenticated.length === connected.length) blocking.push(`No selected mailbox passes domain authentication. ${unauthenticated.map(m => `${m.email}: ${m.reason}`).join(' ')}`.slice(0, 2000));
    else if (unauthenticated.length) warnings.push(`${unauthenticated.length} selected mailbox(es) will not send until domain authentication passes: ${unauthenticated.map(m => `${m.email}: ${m.reason}`).join(' ')}`.slice(0, 2000));
  }
  if (!ws.postalAddress?.trim() && readSettings(ws.settings).emailFooterEnabled) blocking.push('Set the sender postal address in Settings → Compliance (required in the email footer)');
  if (steps.some((s) => s.personalizationMode !== 'TEMPLATE_ONLY')) {
    // Counts API keys or the selected Claude/Codex subscription (workspace AI source or this campaign's own choice).
    const avail = await (await import('./ai-source.js')).aiAvailability(workspaceId, id);
    if (!avail.ok) blocking.push(avail.problem ?? 'AI personalization is used but no AI source is ready');
  }
  if (c.trackOpens || c.trackClicks) warnings.push('Open/click tracking is enabled: tracking pixels and rewritten links can reduce deliverability and require a privacy notice. Open data is an estimate (image blocking, privacy proxies).');
  if ((c.aiOverrides as { autoSend?: unknown } | null)?.autoSend === true && steps.some((s) => s.personalizationMode !== 'TEMPLATE_ONLY')) {
    if (!c.usePregeneratedAi) blocking.push('Automatic sending needs pre-generated AI personalization: turn it on in the campaign AI settings.');
    warnings.push('Automatic sending is on: prospects are researched on the web and emails that pass every evidence, opportunity, fact-check and sender check are sent without review. Held prospects are skipped. Expect web research cost per prospect.');
  }
  if (c.reviewMode === 'NONE' && steps.some((s) => s.personalizationMode !== 'TEMPLATE_ONLY')) blocking.push('AI-written emails require explicit human approval after evidence, fact-check and quality review; review mode NONE is not allowed for AI-personalized campaigns.');

  // Recipient eligibility preview (sampled)
  const members = await db().leadListMember.findMany({ where: { workspaceId, listId: { in: c.lists.map((l) => l.listId) } }, include: { lead: true }, take: 2000, distinct: ['leadId'] });
  let eligible = 0;
  const reasons = new Map<string, number>();
  for (const m of members) {
    if (c.emailSequenceUploadId && !(await uploadedMessages(workspaceId, c.emailSequenceUploadId, m.lead.id, m.lead.emailNormalized)).length) {
      reasons.set('No matching uploaded sequence', (reasons.get('No matching uploaded sequence') ?? 0) + 1);
      continue;
    }
    const r = await canContactCampaign(workspaceId, m.lead, { icpId: c.icpId });
    if (c.minLeadScore !== null && (m.lead.currentScore ?? -1) < c.minLeadScore) { r.reasons.push(`score below ${c.minLeadScore}`); r.allowed = false; }
    if (r.allowed) eligible++;
    for (const reason of r.reasons) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  if (!members.length && c.lists.length) blocking.push('The selected lead lists are empty. Add recipients before submitting.');
  if (members.length && eligible === 0) blocking.push('No recipients are currently eligible (see exclusion reasons)');
  return { blocking, warnings, recipients: { total: members.length, eligible, excluded: Object.fromEntries(reasons) } };
}

export async function submitCampaign(workspaceId: string, id: string, actor: Actor) {
  const c = await getCampaignOr404(workspaceId, id);
  if (!['DRAFT', 'PENDING_APPROVAL'].includes(c.status)) throw new AppError('CAMPAIGN_STATE', `Cannot submit a ${c.status} campaign`, 409);
  const v = await validateCampaign(workspaceId, id);
  if (v.blocking.length) throw new AppError('CAMPAIGN_INVALID', 'Campaign has blocking issues', 400, v);
  await db().campaign.update({ where: { id, status: c.status, emailSequenceUploadId: c.emailSequenceUploadId }, data: { status: 'PENDING_APPROVAL' } });
  await audit(workspaceId, actor, 'campaign.submitted', { type: 'campaign', id });
  await notifyWorkspace(workspaceId, 'MANAGER', { type: 'campaign.approval_needed', title: `Campaign "${c.name}" needs approval`, link: `/campaigns/${id}` });
  return v;
}

export async function approveCampaign(workspaceId: string, id: string, actor: Actor) {
  const c = await getCampaignOr404(workspaceId, id);
  if (c.status !== 'PENDING_APPROVAL') throw new AppError('CAMPAIGN_STATE', 'Only campaigns pending approval can be approved', 409);
  const v = await validateCampaign(workspaceId, id);
  if (v.blocking.length) throw new AppError('CAMPAIGN_INVALID', 'Campaign has blocking issues', 400, v);
  const full = await getCampaign(workspaceId, id);
  const hash = contentHash(full);
  // Freeze the AI configuration: later edits to AI Studio settings or prompt profiles never silently
  // change what this approved campaign generates.
  const built = await buildSnapshot(workspaceId, id);
  const usesAi = full.sequence?.steps.some((step) => step.personalizationMode !== 'TEMPLATE_ONLY') ?? false;
  const taskExecution = usesAi ? await captureCampaignTaskExecution(workspaceId, ['PERSONALIZATION', 'FACT_CHECK'], id) : {};
  const executionSnapshotId = randomUUID();
  const snapshot = { ...built, taskExecution, executionSnapshotId };
  const last = await db().sequenceVersion.findFirst({ where: { campaignId: id }, orderBy: { version: 'desc' } });
  const version = (last?.version ?? 0) + 1;
  const stale = usesAi ? await db().leadPersonalization.count({ where: { campaignId: id, status: { in: ['GENERATED', 'APPROVED'] } } }) : 0;
  await db().$transaction([
    db().campaign.update({ where: { id, status: 'PENDING_APPROVAL', emailSequenceUploadId: c.emailSequenceUploadId }, data: { status: 'APPROVED', approvedContentHash: hash, approvedAt: new Date(), approvedById: actor.userId ?? null, pauseReason: null, aiConfigSnapshot: snapshot as unknown as Prisma.InputJsonValue, aiSnapshotAt: new Date() } }),
    // Existing AI drafts were generated under the prior live configuration. Preserve their text,
    // but hold them until they are regenerated and explicitly reviewed against this snapshot.
    ...(usesAi ? [db().leadPersonalization.updateMany({ where: { campaignId: id, status: { in: ['GENERATED', 'APPROVED'] } }, data: { status: 'BLOCKED', error: 'Campaign configuration was frozen after this draft was generated. Regenerate and review it against the approved snapshot.', qualityPassed: false, approvedById: null, approvedAt: null, approvedContentHash: null } })] : []),
    db().sequenceVersion.create({ data: { id: executionSnapshotId, workspaceId, campaignId: id, version, contentHash: hash, approvedById: actor.userId ?? null, snapshot: { ...(full.emailSequenceUploadId ? { emailSequenceUploadId: full.emailSequenceUploadId } : {}), settings: campaignSettingsOf(full), steps: stepsOf(full), lists: full.lists.map((l) => l.listId), accounts: full.accounts.map((a) => a.emailAccountId), aiConfigSnapshot: snapshot, serviceVersions: snapshot.selectedServices.map((s) => ({ serviceVersionId: s.serviceVersionId, version: s.version, name: s.name })), ai: { aiProfileId: full.aiProfileId, icpId: full.icpId, aiOverrides: full.aiOverrides, maxAiCostPerLeadUsd: full.maxAiCostPerLeadUsd?.toString() ?? null, usePregeneratedAi: full.usePregeneratedAi, profileVersion: snapshot.profile?.version ?? null, writingVersion: snapshot.writing.version, researchVersion: snapshot.research.version, knowledgeVersion: snapshot.knowledge.version } } as unknown as Prisma.InputJsonValue } }),
  ]);
  await audit(workspaceId, actor, 'campaign.approved', { type: 'campaign', id }, { contentHash: hash, sequenceVersion: version, approvedPersonalizations: stale });
  return { approved: true, contentHash: hash, sequenceVersion: version };
}

async function assertHash(workspaceId: string, id: string) {
  const full = await getCampaign(workspaceId, id);
  if (!full.approvedContentHash || contentHash(full) !== full.approvedContentHash) throw new AppError('CAMPAIGN_STATE', 'Campaign content changed since approval; approve again', 409);
  return full;
}

/** Preparation uses the personalization queue and never enrolls a prospect or schedules delivery. */
export async function activatePreparation(workspaceId: string, id: string, actor: Actor, autonomous = true, afterLeadId?: string, previousBatchId?: string) {
  const release = await acquireLock(`campaign:prepare:${id}`, 300_000);
  if (!release) throw new AppError('CONFLICT', 'Campaign preparation is already being queued', 409);
  try {
    const campaign = await getCampaignOr404(workspaceId, id);
    if (previousBatchId) {
      const latest = await db().personalizationBatch.findFirst({
        where: { workspaceId, campaignId: id, options: { path: ['prepareProspects'], equals: true } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, status: true },
      });
      if (campaign.status !== 'PREPARING' || latest?.id !== previousBatchId || latest.status !== 'COMPLETED') {
        return { skipped: true };
      }
    }
    if (campaign.singleEmail) throw BadRequest('VALIDATION_FAILED', 'Single email campaigns use the saved message.');
    if (campaign.emailSequenceUploadId) throw BadRequest('VALIDATION_FAILED', 'Uploaded-sheet campaigns use the imported content.');
    if (!['DRAFT', 'PREPARING'].includes(campaign.status)) throw new AppError('CAMPAIGN_STATE', 'Only draft campaigns can activate preparation', 409);
    await (await import('./billing.js')).assertEntitled(workspaceId, 'active');
    const changed = await db().campaign.updateMany({ where: { workspaceId, id, status: campaign.status }, data: { status: 'PREPARING', pausedAt: null, pauseReason: null } });
    if (!changed.count) throw new AppError('CONFLICT', 'Campaign state changed', 409);
    try {
      const batch = await createBatch(workspaceId, id, { force: false, onlyMissing: true }, actor, { prepareProspects: true, autonomous, afterLeadId });
      await audit(workspaceId, actor, 'campaign.preparation_activated', { type: 'campaign', id }, { batchId: batch.batchId });
      await publish(workspaceId, 'campaign.updated', { campaignId: id });
      return { status: 'PREPARING', ...batch };
    } catch (error) {
      if (campaign.status === 'DRAFT') await db().campaign.updateMany({ where: { workspaceId, id, status: 'PREPARING' }, data: { status: 'DRAFT', pausedAt: campaign.pausedAt, pauseReason: campaign.pauseReason } });
      throw error;
    }
  } finally {
    await release();
  }
}

export async function startCampaign(workspaceId: string, id: string, actor: Actor) {
  blockBrowserE2eDelivery('campaign.activate');
  const c = await getCampaignOr404(workspaceId, id);
  if (!['APPROVED', 'PAUSED'].includes(c.status)) throw new AppError('CAMPAIGN_STATE', `Cannot start a ${c.status} campaign — it must be approved first`, 409);
  await (await import('./billing.js')).assertEntitled(workspaceId, 'activeCampaigns');
  await (await import('./tenancy.js')).assertEmailVerified(actor.userId);
  await assertHash(workspaceId, id);
  const now = new Date();
  const startedAt = c.startedAt ?? now;
  await db().$transaction(async tx => {
    const changed = await tx.campaign.updateMany({
      where: { id, workspaceId, status: c.status, updatedAt: c.updatedAt },
      data: { status: 'RUNNING', startedAt, pausedAt: null, pauseReason: null, schedulerState: {
        checkedAt: now.toISOString(), outcome: c.scheduledStartAt && c.scheduledStartAt > now ? 'scheduled' : 'processing',
        reason: null, jobId: campaignStartJobId(c), enrollCursor: stateOf(c).enrollCursor ?? null,
      } satisfies SchedulerState as Prisma.InputJsonValue },
    });
    if (!changed.count) throw new AppError('CONFLICT', 'Campaign state changed', 409);
    await tx.sequenceEnrollment.updateMany({ where: { workspaceId, campaignId: id, status: 'PAUSED', stopReason: 'campaign paused' }, data: { status: 'ACTIVE', stopReason: null } });
  });
  try {
    await registerCampaignStart(c, now);
  } catch {
    // The periodic scheduler recovers from the durable campaign row.
    await recordSchedulerState(c, { outcome: c.scheduledStartAt && c.scheduledStartAt > now ? 'scheduled' : 'processing', jobId: campaignStartJobId(c),
      reason: 'Scheduler queue registration failed. The periodic scheduler will recover it from the saved campaign.', enrollCursor: stateOf(c).enrollCursor ?? null }, now).catch(() => undefined);
    logger.warn({ ...campaignLog(c), queue: QUEUES.scheduler, jobId: campaignStartJobId(c), outcome: 'enqueue_failed' }, 'campaign start registration');
  }
  await audit(workspaceId, actor, c.status === 'PAUSED' ? 'campaign.resumed' : 'campaign.started', { type: 'campaign', id });
  await publish(workspaceId, 'campaign.updated', { campaignId: id });
  return { status: 'RUNNING' };
}

export async function pauseCampaign(workspaceId: string, id: string, reason: string, actor: Actor) {
  const c = await getCampaignOr404(workspaceId, id);
  if (c.status === 'PREPARING') {
    const release = await acquireLock(`campaign:prepare:${id}`, 300_000);
    if (!release) throw new AppError('CONFLICT', 'Preparation is being queued. Try pausing again shortly.', 409);
    try {
      await db().$transaction(async tx => {
        const changed = await tx.campaign.updateMany({ where: { id, workspaceId, status: 'PREPARING' }, data: { status: 'DRAFT', pausedAt: new Date(), pauseReason: 'AI preparation paused' } });
        if (!changed.count) throw new AppError('CONFLICT', 'Campaign state changed', 409);
        await cancelPreparationBatches(tx, workspaceId, id);
      });
      await audit(workspaceId, actor, 'campaign.preparation_stopped', { type: 'campaign', id });
      await publish(workspaceId, 'campaign.updated', { campaignId: id });
      return { status: 'DRAFT' };
    } finally { await release(); }
  }
  if (c.status !== 'RUNNING') throw new AppError('CAMPAIGN_STATE', 'Only active campaigns can be paused', 409);
  await db().$transaction(async tx => {
    const changed = await tx.campaign.updateMany({ where: { id, workspaceId, status: 'RUNNING' }, data: { status: 'PAUSED', pausedAt: new Date(), pauseReason: reason } });
    if (!changed.count) throw new AppError('CONFLICT', 'Campaign state changed', 409);
    await tx.sequenceEnrollment.updateMany({ where: { workspaceId, campaignId: id, status: 'ACTIVE' }, data: { status: 'PAUSED', stopReason: 'campaign paused' } });
  });
  await audit(workspaceId, actor, 'campaign.paused', { type: 'campaign', id }, { reason });
  await emitEvent(workspaceId, 'campaign.paused', `${id}:${Date.now()}`, { campaignId: id, reason });
  await publish(workspaceId, 'campaign.updated', { campaignId: id });
  return { status: 'PAUSED' };
}

export async function archiveCampaign(workspaceId: string, id: string, actor: Actor) {
  const c = await getCampaignOr404(workspaceId, id);
  if (c.status === 'RUNNING') throw new AppError('CAMPAIGN_STATE', 'Pause the campaign before archiving', 409);
  await db().campaign.update({ where: { id }, data: { status: 'ARCHIVED' } });
  await stopCampaignEnrollments(id, 'STOPPED_MANUAL', 'campaign archived');
  await audit(workspaceId, actor, 'campaign.archived', { type: 'campaign', id });
}

export async function deleteCampaign(workspaceId: string, id: string, actor: Actor) {
  const c = await getCampaignOr404(workspaceId, id);
  const sent = await db().outboundEmail.count({ where: { campaignId: id, status: 'SENT' } });
  if (c.status !== 'DRAFT' || sent > 0) throw new AppError('CAMPAIGN_STATE', 'Only draft campaigns that never sent can be deleted; archive instead', 409);
  await db().campaign.delete({ where: { id } });
  await audit(workspaceId, actor, 'campaign.deleted', { type: 'campaign', id });
}

async function stopCampaignEnrollments(campaignId: string, status: 'STOPPED_MANUAL', reason: string) {
  await db().sequenceEnrollment.updateMany({ where: { campaignId, status: { in: ['ACTIVE', 'PAUSED'] } }, data: { status, stopReason: reason, completedAt: new Date() } });
  await db().outboundEmail.updateMany({ where: { campaignId, status: { in: ['PENDING', 'AWAITING_APPROVAL', 'QUEUED'] } }, data: { status: 'CANCELLED', lastError: reason } });
}

export async function listRecipients(workspaceId: string, id: string, q: { page: number; pageSize: number; status?: string }) {
  await getCampaignOr404(workspaceId, id);
  const where: Prisma.SequenceEnrollmentWhereInput = { workspaceId, campaignId: id, ...(q.status ? { status: q.status as never } : {}) };
  const [items, total] = await Promise.all([
    db().sequenceEnrollment.findMany({ where, orderBy: { enrolledAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize, include: { lead: { select: { id: true, email: true, firstName: true, lastName: true, status: true } }, emailAccount: { select: { emailAddress: true } } } }),
    db().sequenceEnrollment.count({ where }),
  ]);
  return { items, total };
}

export async function listOutbound(workspaceId: string, q: { page: number; pageSize: number; campaignId?: string; status?: string; awaitingApproval?: boolean }) {
  const where: Prisma.OutboundEmailWhereInput = {
    workspaceId, ...(q.campaignId ? { campaignId: q.campaignId } : {}), ...(q.status ? { status: q.status as never } : {}), ...(q.awaitingApproval ? { status: 'AWAITING_APPROVAL' } : {}),
  };
  const [items, total] = await Promise.all([
    db().outboundEmail.findMany({ where, orderBy: { updatedAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize, include: { enrollment: { include: { lead: { select: { id: true, email: true, firstName: true, lastName: true } } } }, step: { select: { order: true } }, variant: { select: { label: true } }, campaign: { select: { id: true, name: true } }, emailAccount: { select: { emailAddress: true } } } }),
    db().outboundEmail.count({ where }),
  ]);
  return { items, total };
}

function managedOutboundBody(signature: string | null | undefined, footer: string) {
  return { managedSignature: signature ? normalizeCampaignText(`\n\n${signature}`) : '', managedFooter: normalizeCampaignText(footer) };
}

function editableOutboundBody(body: string, managed: ReturnType<typeof managedOutboundBody>) {
  let content = normalizeCampaignText(body);
  while (true) {
    const candidate = content.trimEnd();
    const suffix = [managed.managedFooter.trimEnd(), managed.managedSignature.trimEnd()]
      .find(value => value && candidate.endsWith(value));
    if (!suffix) return content;
    content = candidate.slice(0, -suffix.length);
  }
}

async function outboundManagedParts(o: {
  id: string; workspaceId: string; toAddress: string; bodyText: string | null;
  managedSignature: string | null; managedFooter: string | null;
  enrollment: { leadId: string }; emailAccount: { signatureText: string | null };
}) {
  if (o.managedSignature !== null && o.managedFooter !== null) {
    return { managedSignature: o.managedSignature, managedFooter: o.managedFooter };
  }
  // Older prepared messages have no metadata. Recover their signed footer and the exact mailbox signature.
  const body = normalizeCampaignText(o.bodyText ?? '');
  const legacyFooterStart = body.lastIndexOf('\n\n--\n');
  const legacyFooter = legacyFooterStart < 0 ? '' : body.slice(legacyFooterStart);
  const token = legacyFooter.match(/\nIf you'd prefer not to hear from me again, unsubscribe here: https?:\/\/[^\s]+\/u\/([\w-]+\.[\w-]+)$/)?.[1];
  const signed = token ? verifyPayload<{ w: string; e: string; l: string; o: string }>(process.env.SESSION_SECRET ?? '', token) : null;
  if (signed?.w === o.workspaceId && signed.o === o.id && signed.e === o.toAddress && signed.l === o.enrollment.leadId) {
    return managedOutboundBody(o.emailAccount.signatureText, legacyFooter);
  }
  const workspace = await db().workspace.findUniqueOrThrow({ where: { id: o.workspaceId } });
  const unsubscribeUrl = `${process.env.APP_URL}/u/${unsubscribeToken(o.workspaceId, o.toAddress, o.enrollment.leadId, o.id)}`;
  return managedOutboundBody(o.emailAccount.signatureText, buildFooter(workspace, unsubscribeUrl));
}

export async function getOutbound(workspaceId: string, id: string) {
  const o = await db().outboundEmail.findFirst({ where: { id, workspaceId }, include: { enrollment: { include: { lead: true } }, campaign: { select: { id: true, name: true, requireFactCheck: true } }, step: true, variant: true, emailAccount: { select: { emailAddress: true, signatureText: true } } } });
  if (!o) throw NotFound('Outbound email');
  const claimIds = queryableIds(o.usedClaimIds);
  const claims = claimIds.length ? await db().researchClaim.findMany({ where: { workspaceId, id: { in: claimIds } }, include: { evidence: { select: { url: true } } } }) : [];
  const managed = o.status === 'AWAITING_APPROVAL' ? await outboundManagedParts(o) : null;
  return { ...o, claims, ...(managed ? {
    editableBodyText: editableOutboundBody(o.bodyText ?? '', managed),
    managedBodyText: managed.managedSignature + managed.managedFooter,
  } : {}) };
}

export async function reviewOutbound(workspaceId: string, id: string, input: { decision: 'approve' | 'reject'; subject?: string; bodyText?: string; reason?: string }, actor: Actor) {
  const o = await db().outboundEmail.findFirst({ where: { id, workspaceId }, include: { campaign: true, enrollment: true, emailAccount: { select: { signatureText: true } } } });
  if (!o) throw NotFound('Outbound email');
  if (input.decision === 'approve' && o.campaign.status === 'PREPARING') throw new AppError('CAMPAIGN_STATE', 'Campaign email sending is off', 409);
  if (o.status !== 'AWAITING_APPROVAL') throw new AppError('CONFLICT', `This email is ${o.status}`, 409);
  if (o.lastError?.includes('needs revalidation under the current evidence and quality policy')) throw new AppError('QUALITY_CHECK_FAILED', 'Regenerate and approve this content in the campaign personalization review before sending.', 409);
  if (o.lastError === WAITING_MARKER || !o.bodyText) throw new AppError('CONFLICT', 'This email is waiting for its personalized content. Review and approve it in the campaign\'s AI personalization tab.', 409);
  if (input.decision === 'reject') {
    await db().outboundEmail.update({ where: { id }, data: { status: 'CANCELLED', approvalStatus: 'REJECTED', lastError: input.reason ?? 'rejected by reviewer' } });
    await db().sequenceEnrollment.update({ where: { id: o.enrollmentId }, data: { status: 'STOPPED_MANUAL', stopReason: 'email rejected in review', completedAt: new Date() } });
    await audit(workspaceId, actor, 'outbound.rejected', { type: 'outbound', id }, { reason: input.reason });
    return { status: 'CANCELLED' };
  }
  const factCheckStatus = o.factCheckStatus;
  const factCheckReport = o.factCheckReport;
  const managed = await outboundManagedParts(o);
  const originalContent = editableOutboundBody(o.bodyText, managed);
  const content = input.bodyText === undefined ? originalContent : editableOutboundBody(input.bodyText, managed);
  const edited = content !== originalContent || (input.subject !== undefined && input.subject !== o.subject);
  const subject = input.subject ?? o.subject;
  const bodyText = content + managed.managedSignature + managed.managedFooter;
  if (/\{\{[^}]+\}\}/.test(`${subject}\n${bodyText}`)) throw BadRequest('UNRESOLVED_VARIABLES', 'Email still contains {{variables}}');
  if (edited && o.campaign.emailSequenceUploadId) throw BadRequest('VALIDATION_FAILED', 'Upload a new sheet to change imported content.');
  if (edited && o.aiGenerated) throw new AppError('QUALITY_CHECK_FAILED', 'Edit AI-generated content in the campaign personalization editor so evidence, fact-check and quality gates run again.', 409);
  if (factCheckStatus === 'FAILED') {
    await db().outboundEmail.update({ where: { id }, data: { subject, bodyText, ...managed, factCheckStatus, factCheckReport: factCheckReport as Prisma.InputJsonValue } });
    throw new AppError('FACT_CHECK_FAILED', 'The email contains statements the fact-checker could not verify. Edit them out before approving.', 400, factCheckReport);
  }
  await db().outboundEmail.update({ where: { id }, data: { subject, bodyText, ...managed, status: 'QUEUED', approvalStatus: 'APPROVED', approvedById: actor.userId ?? null, approvedAt: new Date(), factCheckStatus, factCheckReport: (factCheckReport ?? undefined) as Prisma.InputJsonValue | undefined } });
  await enqueue(QUEUES.send, 'outbound.send', { workspaceId, outboundId: id }, { jobId: `send-${id}-${Date.now()}`, attempts: 5 });
  await audit(workspaceId, actor, 'outbound.approved', { type: 'outbound', id }, { edited });
  return { status: 'QUEUED' };
}

// =====================================================================================
// Stop rules
// =====================================================================================

type StopStatus = 'STOPPED_REPLIED' | 'STOPPED_BOUNCED' | 'STOPPED_UNSUBSCRIBED' | 'STOPPED_SUPPRESSED' | 'STOPPED_COMPLAINT' | 'STOPPED_INELIGIBLE' | 'STOPPED_MANUAL';

export async function stopEnrollmentsForLead(workspaceId: string, leadId: string, status: StopStatus, reason: string, onlyCampaignId?: string) {
  // Enrollments held for send reconciliation are included: a reply, opt-out or bounce must win over a later
  // reconciliation, otherwise proving the first send would resume follow-ups to a prospect who already responded.
  return db().$transaction(async tx => {
    const stopped = await tx.sequenceEnrollment.updateManyAndReturn({
      where: {
        workspaceId, leadId, ...(onlyCampaignId ? { campaignId: onlyCampaignId } : {}),
        OR: [{ status: { in: ['ACTIVE', 'PAUSED'] } }, { status: 'FAILED', stopReason: UNCERTAIN_REASON }],
      },
      data: { status, stopReason: reason, completedAt: new Date(), nextActionAt: null },
      select: { id: true },
    });
    if (stopped.length) await tx.outboundEmail.updateMany({
      where: { enrollmentId: { in: stopped.map(e => e.id) }, status: { in: ['PENDING', 'AWAITING_APPROVAL', 'QUEUED'] } },
      data: { status: 'CANCELLED', lastError: reason },
    });
    return stopped.length;
  });
}

export async function stopEnrollment(workspaceId: string, enrollmentId: string, actor: Actor) {
  const e = await db().sequenceEnrollment.findFirst({ where: { id: enrollmentId, workspaceId } });
  if (!e) throw NotFound('Enrollment');
  await stopEnrollmentsForLead(workspaceId, e.leadId, 'STOPPED_MANUAL', 'stopped by user', e.campaignId);
  await audit(workspaceId, actor, 'enrollment.stopped', { type: 'enrollment', id: enrollmentId });
}

// =====================================================================================
// Scheduler
// =====================================================================================

function windowOf(c: { sendingWindow: unknown }): SendingWindow {
  const p = SendingWindowSchema.safeParse(c.sendingWindow);
  return p.success ? p.data : DEFAULT_WINDOW;
}

export function recipientZone(campaign: { useLeadTimezone: boolean; timezone: string }, lead: { timezone: string | null }) {
  return campaign.useLeadTimezone && isValidZone(lead.timezone) ? lead.timezone! : campaign.timezone;
}

export function pickVariant<T extends { label: string; weight: number }>(variants: T[], seed: number): T {
  const sorted = [...variants].sort((a, b) => a.label.localeCompare(b.label));
  const total = sorted.reduce((s, v) => s + v.weight, 0);
  let x = seed % total;
  for (const v of sorted) { if (x < v.weight) return v; x -= v.weight; }
  return sorted[0];
}

async function checkThresholds(c: { id: string; workspaceId: string; name: string; maxBounceRatePct: number; maxComplaints: number }) {
  const [sent, bounced, complaints] = await Promise.all([
    db().emailEvent.count({ where: { campaignId: c.id, type: 'SENT' } }),
    db().emailEvent.count({ where: { campaignId: c.id, type: 'BOUNCED_HARD', OR: [{ outboundEmailId: null }, { outboundEmail: { sentAt: { not: null } } }] } }),
    db().emailEvent.count({ where: { campaignId: c.id, type: 'COMPLAINED' } }),
  ]);
  let reason: string | null = null;
  if (sent >= 20 && (bounced / sent) * 100 > c.maxBounceRatePct) reason = `Bounce rate ${((bounced / sent) * 100).toFixed(1)}% exceeded ${c.maxBounceRatePct}%`;
  if (complaints > 0 && complaints >= c.maxComplaints) reason = `${complaints} complaint(s) recorded (limit ${c.maxComplaints})`;
  if (reason) {
    try {
      await pauseCampaign(c.workspaceId, c.id, `Auto-paused: ${reason}`, WORKER_ACTOR);
    } catch (error) {
      if (error instanceof AppError && ['CAMPAIGN_STATE', 'CONFLICT'].includes(error.code)) return true;
      throw error;
    }
    await notifyWorkspace(c.workspaceId, 'MANAGER', { type: 'campaign.auto_paused', title: `Campaign "${c.name}" auto-paused`, body: reason, link: `/campaigns/${c.id}` });
    return true;
  }
  return false;
}

type ScheduledCampaign = Pick<FullCampaign, 'id' | 'workspaceId' | 'scheduledStartAt' | 'timezone'> & { schedulerState?: Prisma.JsonValue | null };

/** Durable, diagnostic-only record of the latest scheduler evaluation. It never gates sending. */
export type SchedulerState = {
  checkedAt: string;
  outcome: 'scheduled' | 'blocked' | 'processing' | 'completed' | 'failed';
  reason: string | null;
  jobId?: string | null;
  enrolled?: number;
  outboundCreated?: number;
  scanned?: number;
  skipped?: Record<string, number>;
  enrollCursor?: EnrollCursor | null;
};
type EnrollCursor = { addedAt: string; id: string };

/** Recipients examined per campaign per scheduler pass; the next pass resumes after the last one examined. */
export const ENROLL_SCAN_BUDGET = 250;

function campaignLog(c: ScheduledCampaign) {
  return { campaignId: c.id, workspaceId: c.workspaceId, scheduledStartAt: c.scheduledStartAt, timezone: c.timezone };
}

export function campaignStartJobId(c: Pick<ScheduledCampaign, 'id' | 'scheduledStartAt'>) {
  return `campaign-start-${c.id}-${c.scheduledStartAt?.getTime() ?? 'now'}`;
}

async function registerCampaignStart(c: ScheduledCampaign, now: Date, recovery = false) {
  const jobId = campaignStartJobId(c);
  const delay = Math.max(0, (c.scheduledStartAt?.getTime() ?? now.getTime()) - now.getTime());
  const existing = await queue(QUEUES.scheduler).getJob(jobId);
  if (existing) {
    // A start job that exhausted its attempts (e.g. it reached a worker from a previous release) is retried, not duplicated.
    if (await existing.getState() === 'failed') {
      await existing.retry();
      logger.info({ ...campaignLog(c), queue: QUEUES.scheduler, jobId, outcome: 'retried', recovery }, 'campaign start registration');
    }
    return;
  }
  await enqueue(QUEUES.scheduler, 'campaign.startDue', { workspaceId: c.workspaceId, campaignId: c.id }, { jobId, delay, timestamp: now.getTime() });
  logger.info({ ...campaignLog(c), queue: QUEUES.scheduler, jobId, outcome: delay ? 'delayed' : 'queued', recovery }, 'campaign start registration');
}

function stateOf(c: { schedulerState?: Prisma.JsonValue | null }): Partial<SchedulerState> {
  return c.schedulerState && typeof c.schedulerState === 'object' && !Array.isArray(c.schedulerState) ? c.schedulerState as Partial<SchedulerState> : {};
}

/**
 * Records an evaluation only while the campaign is still RUNNING, so a concurrent pause or completion wins.
 * Raw SQL on purpose: a diagnostic write must not bump Campaign.updatedAt every minute.
 */
async function recordSchedulerState(c: ScheduledCampaign, state: Omit<SchedulerState, 'checkedAt'>, now: Date) {
  const json = JSON.stringify({ ...state, checkedAt: now.toISOString() });
  await db().$executeRaw`UPDATE "Campaign" SET "schedulerState" = ${json}::jsonb WHERE "id" = ${c.id}::uuid AND "workspaceId" = ${c.workspaceId}::uuid AND "status" = 'RUNNING'`;
}

/** The periodic pass also recovers campaigns after lost queue registrations or worker downtime. */
export async function tick(now = new Date(), onlyCampaignId?: string, workspaceId?: string, jobId?: string) {
  blockBrowserE2eDelivery('campaign.tick');
  const campaigns = await db().campaign.findMany({ where: { status: 'RUNNING', id: onlyCampaignId, workspaceId } });
  const summary = { campaigns: campaigns.length, enrolled: 0, outboundCreated: 0, completed: 0, requeued: 0 };
  let failed = 0;
  for (const listed of campaigns) {
    const release = await acquireLock(`campaign:scheduler:${listed.workspaceId}:${listed.id}`, 60_000, { renewEveryMs: 20_000 });
    if (!release) continue;
    // Re-read under the lock: a pause, completion or another pass may have landed since the list was loaded.
    const c = await db().campaign.findFirst({ where: { id: listed.id, workspaceId: listed.workspaceId, status: 'RUNNING' } });
    if (!c) { await release(); continue; }
    const context = { ...campaignLog(c), queue: QUEUES.scheduler, jobId };
    const previous = stateOf(c);
    try {
      if (c.scheduledStartAt && c.scheduledStartAt > now) {
        await registerCampaignStart(c, now, true);
        await recordSchedulerState(c, { outcome: 'scheduled', reason: null, jobId: campaignStartJobId(c), enrollCursor: previous.enrollCursor ?? null }, now);
        continue;
      }
      if (await checkThresholds(c)) continue;
      const rawWs = await db().workspace.findUnique({ where: { id: c.workspaceId }, select: { settings: true } });
      const automation = readSettings(rawWs?.settings);
      if (automation.emergencyPause || !automation.automaticCampaignSending) {
        const reason = automation.emergencyPause ? 'Workspace emergency pause is active.' : 'Automatic campaign sending is off in workspace settings.';
        await recordSchedulerState(c, { outcome: 'blocked', reason, jobId, enrollCursor: previous.enrollCursor ?? null }, now);
        if (previous.reason !== reason) logger.info({ ...context, outcome: 'blocked', reason }, 'campaign scheduler pass');
        continue;
      }
      const bill = await import('./billing.js');
      const tstate = await bill.billingState(c.workspaceId);
      if (!tstate.active) {
        await pauseCampaign(c.workspaceId, c.id, `Auto-paused: ${tstate.reason ?? 'organization inactive'}`, WORKER_ACTOR);
        continue;
      }
      const full = await getCampaign(c.workspaceId, c.id);
      if (!full.approvedContentHash || contentHash(full) !== full.approvedContentHash) {
        await pauseCampaign(c.workspaceId, c.id, 'Auto-paused: content changed after approval', WORKER_ACTOR);
        continue;
      }
      const uploadedIds = full.emailSequenceUploadId ? await matchingUploadedLeadIds(c.workspaceId, full.emailSequenceUploadId) : undefined;
      const enrollment = await enrollNew(full, now, uploadedIds, previous.enrollCursor ?? null);
      // Claude-written campaigns keep running while list members still wait for their emails to be written.
      const pendingScope = full.claudeWritten ? undefined : uploadedIds;
      summary.enrolled += enrollment.created;
      const r = await advanceDue(full, now);
      summary.outboundCreated += r.created;
      summary.completed += r.completed;
      const remaining = await db().sequenceEnrollment.count({ where: { workspaceId: c.workspaceId, campaignId: c.id, status: { in: ['ACTIVE', 'PAUSED'] } } });
      const pendingMembers = await db().leadListMember.count({ where: { workspaceId: c.workspaceId, ...(pendingScope ? { leadId: { in: pendingScope } } : {}), listId: { in: full.lists.map((l) => l.listId) }, lead: { enrollments: { none: { campaignId: c.id } } } } });
      // A reason is only actionable when nothing else is progressing, or when recipients are waiting but cannot enroll.
      const reason = remaining === 0 || pendingMembers > 0 ? enrollment.reason : null;
      const counts = { enrolled: enrollment.created, outboundCreated: r.created, scanned: enrollment.scanned, skipped: enrollment.skipped, enrollCursor: enrollment.cursor };
      if (remaining === 0 && pendingMembers === 0 && enrollment.created === 0) {
        const [enrollmentCount, unfinished, failedRecipients] = await Promise.all([
          db().sequenceEnrollment.count({ where: { workspaceId: c.workspaceId, campaignId: c.id } }),
          db().outboundEmail.count({ where: { workspaceId: c.workspaceId, campaignId: c.id, status: { in: ['PENDING', 'AWAITING_APPROVAL', 'QUEUED', 'SENDING', 'UNCERTAIN'] } } }),
          db().sequenceEnrollment.count({ where: { workspaceId: c.workspaceId, campaignId: c.id, status: 'FAILED' } }),
        ]);
        if (enrollmentCount > 0 && !unfinished) {
          const state: SchedulerState = { ...counts, checkedAt: now.toISOString(), outcome: 'completed', jobId,
            reason: failedRecipients ? `${failedRecipients} recipient(s) failed. Review outbound errors.` : null };
          await db().campaign.updateMany({ where: { id: c.id, workspaceId: c.workspaceId, status: 'RUNNING' }, data: { status: 'COMPLETED', completedAt: now, schedulerState: state as Prisma.InputJsonValue } });
          logger.info({ ...context, outcome: 'completed', failedRecipients }, 'campaign scheduler pass');
          continue;
        }
      }
      await recordSchedulerState(c, { ...counts, outcome: reason ? 'blocked' : 'processing', reason, jobId }, now);
      if (enrollment.created || r.created || reason !== (previous.reason ?? null)) {
        logger.info({ ...context, outcome: reason ? 'blocked' : 'processed', enrolled: enrollment.created, outboundCreated: r.created, scanned: enrollment.scanned }, 'campaign scheduler pass');
      }
    } catch (error) {
      // Isolated per campaign: the remaining campaigns are still processed; the job is failed at the end.
      await recordSchedulerState(c, { outcome: 'failed', reason: 'Scheduler processing failed. Check failed scheduler jobs and worker logs.', jobId, enrollCursor: previous.enrollCursor ?? null }, now).catch(() => undefined);
      logger.error({ ...context, outcome: 'failed', errorCode: (error as { code?: string }).code }, 'tick failed for campaign');
      failed++;
    } finally {
      await release();
    }
  }
  if (!onlyCampaignId) summary.requeued = await sweepQueued(now);
  if (failed) throw new Error(`Scheduler processing failed for ${failed} campaign(s). See scheduler logs for job context.`);
  return summary;
}

async function campaignSmtpConfigs(workspaceId: string, ids: string[]) {
  const accounts = await db().emailAccount.findMany({
    where: { workspaceId, id: { in: ids }, provider: 'SMTP_IMAP' }, select: { id: true, connectionConfig: true },
  });
  return new Map(accounts.map(account => [account.id, account.connectionConfig]));
}

async function eligibleCampaignMailboxes(c: FullCampaign) {
  const connected = c.accounts.filter(({ emailAccount }) => emailAccount.status === 'CONNECTED' && !emailAccount.operatorPaused
    && (emailAccount.sendingWindow as { participateInRotation?: boolean })?.participateInRotation !== false);
  const domainRows = await db().domain.findMany({ where: { workspaceId: c.workspaceId }, select: { name: true, spfStatus: true, dkimStatus: true, dmarcStatus: true, lastCheckedAt: true, sendingHoldReason: true, authSummary: true } });
  const domains = new Map(domainRows.map(domain => [domain.name.toLowerCase(), domain]));
  const connections = await campaignSmtpConfigs(c.workspaceId, connected.map(({ emailAccountId }) => emailAccountId));
  // Per mailbox: on a domain shared by several providers, only mailboxes whose own provider verifies may enroll.
  return connected.filter(({ emailAccount }) => !mailboxAuthenticationReason(domains.get(emailAccount.emailAddress.split('@').at(-1)?.toLowerCase() ?? '') ?? null, { ...emailAccount, connectionConfig: connections.get(emailAccount.id) }));
}

type EnrollResult = { created: number; reason: string | null; scanned: number; skipped: Record<string, number>; cursor: EnrollCursor | null };

async function enrollNew(c: FullCampaign, now: Date, uploadedIds?: string[], resumeFrom: EnrollCursor | null = null): Promise<EnrollResult> {
  const idle = (reason: string): EnrollResult => ({ created: 0, reason, scanned: 0, skipped: {}, cursor: resumeFrom });
  const connected = c.accounts.filter(({ emailAccount }) => emailAccount.status === 'CONNECTED' && !emailAccount.operatorPaused);
  const accounts = (await eligibleCampaignMailboxes(c)).map(account => account.emailAccountId);
  if (!accounts.length) {
    return idle(connected.length
      ? 'No sending mailbox passes domain authentication (SPF/DKIM/DMARC) or rotation settings. Check Domains and Mailbox Health.'
      : 'No connected sending mailbox. Reconnect or unpause a campaign mailbox.');
  }
  const enrolledToday = await db().sequenceEnrollment.count({ where: { workspaceId: c.workspaceId, campaignId: c.id, enrolledAt: { gte: startOfDayIn(c.timezone, now) } } });
  let capacity = c.dailyNewLeadLimit - enrolledToday;
  if (capacity <= 0) return idle('Daily new-recipient limit reached. Enrollment resumes on the next campaign day.');
  const baseWhere: Prisma.LeadListMemberWhereInput = {
    workspaceId: c.workspaceId,
    leadId: uploadedIds ? { in: uploadedIds } : undefined,
    listId: { in: c.lists.map(l => l.listId) },
    lead: { enrollments: { none: { OR: [{ campaignId: c.id }, { status: 'ACTIVE' }] } } },
  };
  const load = new Map<string, number>(accounts.map((a) => [a, 0]));
  for (const g of await db().sequenceEnrollment.groupBy({ by: ['emailAccountId'], where: { workspaceId: c.workspaceId, campaignId: c.id, status: 'ACTIVE' }, _count: { _all: true } })) if (load.has(g.emailAccountId)) load.set(g.emailAccountId, g._count._all);
  let created = 0;
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: c.workspaceId }, select: { settings: true } });
  const automation = readSettings(ws.settings);
  let externalVerifierAvailable = false;
  if (automation.emailVerificationMode === 'external') {
    const { getSecret } = await import('./integrations.js');
    const providers = [...new Set([...automation.verifierOrder, ...(automation.verifierProvider === 'none' ? [] : [automation.verifierProvider])])];
    for (const provider of providers) if (await getSecret(c.workspaceId, provider)) { externalVerifierAvailable = true; break; }
  }
  // Keyset scan in (addedAt, id) order, resuming where the previous pass stopped and wrapping once.
  // This keeps per-pass work bounded and lets an ineligible cohort at the head of a list never starve later recipients.
  let cursor: EnrollCursor | null = resumeFrom;
  let wrapped = !resumeFrom;
  let scanned = 0;
  let exhausted = false;
  const seen = new Set<string>();
  const exclusions = new Map<string, number>();
  const exclude = (reason: string) => exclusions.set(reason, (exclusions.get(reason) ?? 0) + 1);
  while (capacity > 0 && scanned < ENROLL_SCAN_BUDGET) {
    const after: Prisma.LeadListMemberWhereInput | undefined = cursor ? { OR: [
      { addedAt: { gt: new Date(cursor.addedAt) } },
      { addedAt: new Date(cursor.addedAt), id: { gt: cursor.id } },
    ] } : undefined;
    const candidates = await db().leadListMember.findMany({
      where: after ? { AND: [baseWhere, after] } : baseWhere, include: { lead: true },
      orderBy: [{ addedAt: 'asc' }, { id: 'asc' }], take: Math.min(100, ENROLL_SCAN_BUDGET - scanned),
    });
    if (candidates.length === 0) {
      if (wrapped) { exhausted = true; cursor = null; break; }
      wrapped = true; cursor = null; continue;
    }
    for (const member of candidates) {
      cursor = { addedAt: member.addedAt.toISOString(), id: member.id };
      scanned++;
      const { lead } = member;
      if (seen.has(lead.id)) continue;
      seen.add(lead.id);
      if (c.emailSequenceUploadId && !(await uploadedMessages(c.workspaceId, c.emailSequenceUploadId, lead.id, lead.emailNormalized)).length) {
        exclude('no matching uploaded sequence');
        continue;
      }
      if (c.minLeadScore !== null && (lead.currentScore ?? -1) < c.minLeadScore) {
        exclude(`score below ${c.minLeadScore}`);
        continue;
      }
      const ok = await canContactCampaign(c.workspaceId, lead, { icpId: c.icpId });
      if (!ok.allowed) {
        for (const reason of ok.reasons) exclude(reason);
        // Queue verification only for potentially eligible addresses. The mail is held from
        // enrollment until the result is known; UNKNOWN and risky outcomes remain held.
        const freshnessMs = automation.verificationFreshnessDays * 86_400_000;
        const isStale = !lead.emailVerifiedAt || Date.now() - lead.emailVerifiedAt.getTime() >= freshnessMs
          || ok.reasons.includes('email verification is stale or has no verification timestamp');
        const needsCheck = lead.emailVerificationStatus !== 'INVALID' && isStale && !ok.reasons.some(reason =>
          reason.startsWith('suppressed (') || reason.startsWith('lead status ') || reason === 'email verification is pending');
        if (needsCheck && automation.emailVerificationMode === 'custom') {
          const fp = await import('./first-party-verification.js');
          const v = await fp.createVerification(c.workspaceId, lead.emailNormalized, { leadId: lead.id });
          if (!v.cached) await enqueue(QUEUES.verify, 'verify.address', { workspaceId: c.workspaceId, verificationId: v.id }, { jobId: `fpv-${v.id}`, attempts: 4, backoff: { type: 'emnVerify' } });
        } else if (needsCheck && automation.emailVerificationMode === 'external' && externalVerifierAvailable) {
          await enqueue(QUEUES.verify, 'verify.lead', { workspaceId: c.workspaceId, leadId: lead.id, freshDays: automation.verificationFreshnessDays }, { jobId: `campaign-verify-${lead.id}-${Math.floor(now.getTime() / (automation.verificationFreshnessDays * 86_400_000))}`, attempts: 3, backoff: { type: 'exponential', delay: 30_000 } });
        }
        continue;
      }
      // Fixed sender per prospect: least-loaded connected mailbox at enrollment time, never changed afterwards.
      const accountId = [...load.entries()].sort((a, b) => a[1] - b[1])[0][0];
      try {
        await db().sequenceEnrollment.create({ data: { workspaceId: c.workspaceId, campaignId: c.id, leadId: lead.id, emailAccountId: accountId, variantSeed: variantSeedFor(c.id, lead.id), nextActionAt: windowOf(c).spreadNewLeads === false ? nextWindowStart(now, windowOf(c), recipientZone(c, lead)) : spreadInWindow(now, windowOf(c), recipientZone(c, lead), enrolledToday + created, Math.max(1, c.dailyNewLeadLimit), Number.parseInt(sha256(`spread:${c.id}:${lead.id}`).slice(0, 8), 16) / 0x100000000) } });
        load.set(accountId, (load.get(accountId) ?? 0) + 1);
        capacity--; created++;
      } catch (e) {
        if ((e as { code?: string }).code !== 'P2002') throw e; // (campaignId, leadId) is unique: a concurrent pass already enrolled this lead
      }
      if (capacity <= 0) break;
    }
  }
  const skipped = Object.fromEntries(exclusions);
  const result = { created, scanned, skipped, cursor };
  if (created) return { ...result, reason: null };
  if (!exhausted) return { ...result, reason: `Checked ${scanned} recipient(s) this pass without finding an eligible one; scanning continues next pass.` };
  const topReasons = [...exclusions].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([reason, count]) => `${reason} (${count})`);
  return { ...result, reason: topReasons.length
    ? `No eligible unenrolled recipients. Review ${topReasons.join(', ')}.`
    : 'No eligible unenrolled recipients. Check list membership, uploaded recipients, and active sequences.' };
}

async function advanceDue(c: FullCampaign, now: Date) {
  const steps = c.sequence?.steps ?? [];
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: c.workspaceId }, select: { settings: true } });
  const automation = readSettings(ws.settings);
  const due = await db().sequenceEnrollment.findMany({ where: { campaignId: c.id, status: 'ACTIVE', nextActionAt: { lte: now } }, include: { lead: true }, take: 500 });
  let created = 0;
  let completed = 0;
  for (const e of due) {
    const order = e.currentStepOrder + 1;
    if (c.emailSequenceUploadId && !(await uploadedMessages(c.workspaceId, c.emailSequenceUploadId, e.leadId, e.lead.emailNormalized))[order - 1]) {
      await db().sequenceEnrollment.updateMany({ where: { id: e.id, status: 'ACTIVE', currentStepOrder: e.currentStepOrder }, data: {
        status: order === 1 ? 'STOPPED_INELIGIBLE' : 'COMPLETED', nextActionAt: null, completedAt: now,
      } });
      completed++;
      continue;
    }
    if (order > 1 && !automation.automaticFollowups) {
      // Keep the enrollment and its step position intact while pausing follow-up scheduling.
      await db().sequenceEnrollment.update({ where: { id: e.id }, data: { nextActionAt: new Date(now.getTime() + 60 * 60_000) } });
      continue;
    }
    const step = steps.find((s) => s.order === order);
    if (step && step.condition !== 'ALWAYS') {
      await db().sequenceEnrollment.update({ where: { id: e.id }, data: { nextActionAt: new Date(now.getTime() + 60 * 60_000) } });
      continue;
    }
    if (!step) {
      await db().sequenceEnrollment.update({ where: { id: e.id }, data: { status: 'COMPLETED', completedAt: now, nextActionAt: null } });
      completed++;
      continue;
    }
    const eligibility = await canContactCampaign(c.workspaceId, e.lead, { icpId: c.icpId });
    if (!eligibility.allowed) {
      await db().sequenceEnrollment.updateMany({
        where: { id: e.id, status: 'ACTIVE', nextActionAt: e.nextActionAt },
        data: { nextActionAt: eligibility.retryAt ?? new Date(now.getTime() + 3_600_000), stopReason: eligibility.reasons.join('; ').slice(0, 500) },
      });
      continue;
    }
    const variant = pickVariant(step.variants, e.variantSeed);
    const id = randomUUID();
    const domain = (await db().emailAccount.findUniqueOrThrow({ where: { id: e.emailAccountId } })).emailAddress.split('@')[1];
    try {
      const claimed = await db().$transaction(async tx => {
        const changed = await tx.sequenceEnrollment.updateMany({
          where: { id: e.id, workspaceId: c.workspaceId, status: 'ACTIVE', currentStepOrder: e.currentStepOrder, nextActionAt: e.nextActionAt },
          data: { nextActionAt: null, stopReason: null },
        });
        if (!changed.count) return false;
        await tx.outboundEmail.create({ data: { id, workspaceId: c.workspaceId, campaignId: c.id, enrollmentId: e.id, stepId: step.id, variantId: variant.id, emailAccountId: e.emailAccountId, idempotencyKey: `${e.id}:${step.id}`, internetMessageId: `<${id}@${domain}>`, toAddress: e.lead.emailNormalized, scheduledFor: now } });
        return true;
      });
      if (!claimed) continue;
      created++;
      await enqueue(QUEUES.prepare, 'outbound.prepare', { workspaceId: c.workspaceId, outboundId: id }, { jobId: `prepare-${id}` });
      logger.info({ ...campaignLog(c), recipientId: e.leadId, queue: QUEUES.prepare, jobId: `prepare-${id}`, outcome: 'queued' }, 'dispatch preparation queued');
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        // An email for this enrollment step already exists (e.g. legacy data). Stop re-claiming it every pass.
        await db().sequenceEnrollment.updateMany({ where: { id: e.id, workspaceId: c.workspaceId, status: 'ACTIVE', currentStepOrder: e.currentStepOrder }, data: { nextActionAt: null } });
        continue;
      }
      throw err;
    }
  }
  return { created, completed };
}

/** Re-enqueue QUEUED emails whose job may have been lost or deferred (window/limits/pause). */
async function sweepQueued(now: Date) {
  let recovered = 0;
  let after: string | undefined;
  while (recovered < 500) {
    const pending = await db().outboundEmail.findMany({
      where: { id: after ? { gt: after } : undefined, status: 'PENDING',
        campaign: { status: 'RUNNING', OR: [{ scheduledStartAt: null }, { scheduledStartAt: { lte: now } }] },
        scheduledFor: { lte: now }, updatedAt: { lte: new Date(now.getTime() - 60_000) } },
      orderBy: { id: 'asc' }, select: { id: true, workspaceId: true, updatedAt: true }, take: 100,
    });
    if (!pending.length) break;
    after = pending[pending.length - 1].id;
    for (const o of pending) {
      const originalId = `prepare-${o.id}`;
      const original = await queue(QUEUES.prepare).getJob(originalId);
      if (original && await original.getState() !== 'completed') continue;
      const jobId = original ? `${originalId}-recover-${o.updatedAt.getTime()}` : originalId;
      if (original && await queue(QUEUES.prepare).getJob(jobId)) continue;
      await enqueue(QUEUES.prepare, 'outbound.prepare', { workspaceId: o.workspaceId, outboundId: o.id }, { jobId });
      if (++recovered === 500) break;
    }
  }
  const stale = await db().outboundEmail.findMany({ where: { status: 'QUEUED', campaign: { status: 'RUNNING' }, scheduledFor: { lte: now }, updatedAt: { lte: new Date(now.getTime() - 60_000) } }, select: { id: true, workspaceId: true }, take: 500 });
  const stuck = await db().outboundEmail.findMany({ where: { status: 'SENDING', campaign: { status: { not: 'PREPARING' } }, sendStartedAt: { lte: new Date(now.getTime() - 3 * 60_000) } }, select: { id: true, workspaceId: true }, take: 100 });
  for (const o of [...stale, ...stuck]) await enqueue(QUEUES.send, 'outbound.send', { workspaceId: o.workspaceId, outboundId: o.id }, { jobId: `send-${o.id}-${Math.floor(now.getTime() / 60_000)}`, attempts: 5 });
  return recovered + stale.length + stuck.length;
}

// =====================================================================================
// Prepare: render → personalize → fact-check → review gate
// =====================================================================================

export function buildFooter(ws: { senderLegalName: string | null; name: string; postalAddress: string | null; settings?: unknown }, unsubscribeUrl: string) {
  // Workspaces may turn the visible footer off; recipients can still unsubscribe through the List-Unsubscribe header.
  if (ws.settings !== undefined && !readSettings(ws.settings).emailFooterEnabled) return '';
  return `\n\n--\n${ws.senderLegalName ?? ws.name}${ws.postalAddress ? `, ${ws.postalAddress.replace(/\n/g, ', ')}` : ''}\nIf you'd prefer not to hear from me again, unsubscribe here: ${unsubscribeUrl}`;
}

export async function prepareOutbound(workspaceId: string, outboundId: string) {
  const o = await db().outboundEmail.findFirst({ where: { id: outboundId, workspaceId }, include: { campaign: true, step: true, variant: true, emailAccount: true, enrollment: { include: { lead: { include: { company: true } } } } } });
  if (!o || o.status !== 'PENDING' || o.campaign.status === 'PREPARING') return { skipped: true };
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  const settings = readSettings(ws.settings);
  const lead = o.enrollment.lead;
  const unsubscribeUrl = `${process.env.APP_URL}/u/${unsubscribeToken(workspaceId, lead.emailNormalized, lead.id, o.id)}`;
  const managed = managedOutboundBody(o.emailAccount.signatureText, buildFooter(ws, unsubscribeUrl));
  // Guarded writes: a reply, unsubscribe or manual stop may cancel this email while content is being prepared.
  const fail = async (msg: string) => {
    const changed = await db().$transaction(async tx => {
      const updated = await tx.outboundEmail.updateMany({ where: { id: o.id, workspaceId, status: 'PENDING' }, data: { status: 'FAILED', lastError: msg } });
      if (updated.count) await tx.sequenceEnrollment.updateMany({ where: { id: o.enrollmentId, workspaceId, status: 'ACTIVE' }, data: { status: 'FAILED', stopReason: msg.slice(0, 200) } });
      return updated.count;
    });
    if (changed) logger.warn({ ...campaignLog(o.campaign), outboundId: o.id, recipientId: lead.id, queue: QUEUES.prepare, outcome: 'preparation_failed' }, 'campaign preparation outcome');
    return changed ? { failed: msg } : { skipped: true };
  };

  if (o.campaign.emailSequenceUploadId) {
    const message = (await uploadedMessages(workspaceId, o.campaign.emailSequenceUploadId, lead.id, o.toAddress))[o.step.order - 1];
    if (!message) return fail('No matching uploaded email for this recipient and step');
    const needsReview = o.campaign.reviewMode === 'ALL';
    const updated = await db().outboundEmail.updateMany({ where: { id: o.id, status: 'PENDING' }, data: {
      subject: message.subject,
      bodyText: normalizeCampaignText(message.body) + managed.managedSignature + managed.managedFooter,
      ...managed,
      status: needsReview ? 'AWAITING_APPROVAL' : 'QUEUED', approvalStatus: needsReview ? 'PENDING' : 'NOT_REQUIRED',
    } });
    if (!updated.count) return { skipped: true };
    if (needsReview) await publish(workspaceId, 'review.pending', { outboundId: o.id, campaignId: o.campaignId });
    else await enqueue(QUEUES.send, 'outbound.send', { workspaceId, outboundId: o.id }, { jobId: `send-${o.id}-first`, attempts: 5 });
    return { status: needsReview ? 'AWAITING_APPROVAL' : 'QUEUED', factCheckStatus: 'NOT_REQUIRED' };
  }

  // Previous emails in this enrollment (for threading & follow-up context)
  const previous = await db().outboundEmail.findMany({ where: { enrollmentId: o.enrollmentId, status: 'SENT' }, orderBy: { sentAt: 'asc' } });
  let aiFirstLine = '';
  let subject = o.variant.subject;
  let body = o.variant.body;
  let usedClaimIds: string[] = [];
  let aiGenerated = false;
  let preApproved = false;
  const allowAiForStep = o.step.order === 1 || settings.aiFollowupGeneration;
  // The legacy send-time generator has no structured prospect-fit/service-match decision. Do not
  // allow it to bypass the campaign personalization quality gate when pre-generation is disabled.
  if (allowAiForStep && o.step.personalizationMode !== 'TEMPLATE_ONLY' && !o.campaign.usePregeneratedAi) {
    return fail('AI send-time generation is on hold because it cannot satisfy the campaign evidence and service-match gates. Enable pre-generated AI personalization, review the prospect brief, and approve the generated content.');
  }
  if (allowAiForStep && o.step.personalizationMode !== 'TEMPLATE_ONLY' && o.campaign.usePregeneratedAi) {
    // Pre-generated, individually approved personalization. The engine never calls AI here, so an AI
    // failure can only delay this email — never produce an unreviewed or duplicate send.
    const p = await db().leadPersonalization.findUnique({ where: { campaignId_leadId_stepId: { campaignId: o.campaignId, leadId: lead.id, stepId: o.stepId } } });
    if (p?.status === 'APPROVED' && (p.quality as { policyVersion?: number } | null)?.policyVersion !== 2) {
      await db().outboundEmail.update({ where: { id: o.id }, data: { status: 'AWAITING_APPROVAL', approvalStatus: 'PENDING', lastError: 'Previously approved personalization needs revalidation under the current evidence and quality policy.' } });
      await publish(workspaceId, 'review.pending', { outboundId: o.id, campaignId: o.campaignId, personalization: true, revalidationRequired: true });
      return { status: 'AWAITING_REVALIDATION' };
    }
    if (!p || p.status !== 'APPROVED' || !p.body || p.approvedContentHash !== contentHashOf(p)) {
      const waiting = await db().outboundEmail.updateMany({ where: { id: o.id, status: 'PENDING' },
        data: { status: 'AWAITING_APPROVAL', approvalStatus: 'PENDING', lastError: WAITING_MARKER } });
      if (!waiting.count) return { skipped: true };
      const autoSend = isAutoSendCampaign(o.campaign);
      const frozenDraft = p?.status === 'BLOCKED' && p.error?.startsWith('Campaign configuration was frozen');
      if (!p || (!p.manuallyEdited && (['FAILED', 'QUEUED'].includes(p.status) || (autoSend && frozenDraft)))) {
        try {
          await enqueue(QUEUES.personalize, 'personalize.single', { workspaceId, campaignId: o.campaignId, leadId: lead.id, stepId: o.stepId, delivery: true }, { jobId: `pz-single-${o.id}-${p?.revision ?? 0}-${p?.status ?? 'new'}-${Math.floor(Date.now() / 3_600_000)}`, attempts: 3, backoff: { type: 'exponential', delay: 30_000 } });
        } catch (error) {
          await db().outboundEmail.updateMany({ where: { id: o.id, status: 'AWAITING_APPROVAL', lastError: WAITING_MARKER },
            data: { status: 'PENDING', approvalStatus: 'NOT_REQUIRED', lastError: null } });
          throw error;
        }
      }
      await publish(workspaceId, 'review.pending', { outboundId: o.id, campaignId: o.campaignId, personalization: true });
      return { status: 'AWAITING_PERSONALIZATION' };
    }
    if (o.step.personalizationMode === 'AI_FIRST_LINE') aiFirstLine = p.openingLine ?? '';
    else { if (p.subject && !previous.length) subject = p.subject; body = p.body; }
    usedClaimIds = p.usedClaimIds; aiGenerated = true; preApproved = true;
  }
  try {
    if (!allowAiForStep) { /* administrator disabled AI generation for follow-up steps; use the approved template */ }
    else if (preApproved) { /* content already generated, checked and approved */ } else if (o.step.personalizationMode === 'AI_FIRST_LINE') {
      const g = await generateEmail(workspaceId, { leadId: lead.id, mode: 'first_line', templateSubject: subject, templateBody: body, previousEmails: '', instructions: '' });
      aiFirstLine = g.firstLine ?? '';
      usedClaimIds = g.usedClaimIds; aiGenerated = true;
    } else if (o.step.personalizationMode === 'AI_FULL') {
      const g = await generateEmail(workspaceId, { leadId: lead.id, mode: previous.length ? 'followup' : 'full', templateSubject: subject, templateBody: body, previousEmails: previous.map((p) => `${p.subject}\n${p.bodyText}`).join('\n---\n'), instructions: '' });
      if (g.subject && !previous.length) subject = g.subject;
      if (!g.body?.trim()) return fail('AI returned an empty email; nothing was sent (the template is guidance only, never sent instead)');
      body = g.body;
      usedClaimIds = g.usedClaimIds; aiGenerated = true;
    }
  } catch (e) {
    return fail(`AI personalization failed: ${(e as Error).message}`);
  }

  const vars = leadVars(lead, {
    sender: { name: o.emailAccount.displayName ?? ws.senderLegalName ?? ws.name, email: o.emailAccount.emailAddress },
    aiFirstLine, bookingLink: settings.bookingLink ?? '', unsubscribeUrl,
  });
  const s = renderTemplate(subject, vars);
  const b = renderTemplate(body, vars);
  const missing = [...new Set([...s.missing, ...b.missing])];
  if (missing.length) return fail(`Missing template variables: ${missing.join(', ')}`);
  // Last line of defence: whatever produced the text (template, AI, approved personalization), never mail a non-message.
  const contentProblem = bodyContentProblem(b.text);
  if (contentProblem) return fail(`${contentProblem}; nothing was sent`);

  let finalSubject = s.text.trim();
  if (o.step.threadMode === 'REPLY_IN_THREAD' && previous.length) {
    const first = previous[0].subject ?? '';
    finalSubject = finalSubject || (first.toLowerCase().startsWith('re:') ? first : `Re: ${first}`);
  }
  const bodyText = normalizeCampaignText(b.text.trim()) + managed.managedSignature + managed.managedFooter;

  let factCheckStatus: 'NOT_REQUIRED' | 'PASSED' | 'FAILED' = 'NOT_REQUIRED';
  let factCheckReport: unknown = null;
  if (preApproved) factCheckStatus = 'PASSED'; // checked at personalization approval
  else if (aiGenerated && o.campaign.requireFactCheck) {
    try {
      const fc = await factCheck(workspaceId, lead.id, `${finalSubject}\n${b.text}`, settings.offerFacts);
      factCheckStatus = fc.passed ? 'PASSED' : 'FAILED';
      factCheckReport = fc.sentences;
    } catch (e) {
      return fail(`Fact-check failed to run: ${(e as Error).message}`);
    }
  }
  const needsReview = !preApproved && (o.campaign.reviewMode === 'ALL' || (o.campaign.reviewMode === 'AI_CONTENT_ONLY' && aiGenerated) || factCheckStatus === 'FAILED');
  const prepared = await db().outboundEmail.updateMany({
    where: { id: o.id, workspaceId, status: 'PENDING' },
    data: {
      subject: finalSubject, bodyText, ...managed, usedClaimIds, aiGenerated, factCheckStatus, factCheckReport: factCheckReport as Prisma.InputJsonValue ?? Prisma.JsonNull,
      status: needsReview ? 'AWAITING_APPROVAL' : 'QUEUED', approvalStatus: needsReview ? 'PENDING' : 'NOT_REQUIRED',
    },
  });
  if (!prepared.count) return { skipped: true };
  if (needsReview) {
    await publish(workspaceId, 'review.pending', { outboundId: o.id, campaignId: o.campaignId });
  } else {
    await enqueue(QUEUES.send, 'outbound.send', { workspaceId, outboundId: o.id }, { jobId: `send-${o.id}-first`, attempts: 5 });
  }
  return { status: needsReview ? 'AWAITING_APPROVAL' : 'QUEUED', factCheckStatus };
}

// =====================================================================================
// Send: gates → atomic claim → reconcile → provider send → finalize (idempotent)
// =====================================================================================

async function trackingRedirects(workspaceId: string, outboundId: string, text: string, base: string) {
  const redirects = new Map<string, string>();
  for (const url of campaignLinks(text).filter(value => !value.includes('/u/') && URL.canParse(value))) {
    const existing = await db().trackedLink.findFirst({ where: { workspaceId, outboundEmailId: outboundId, url }, select: { token: true } });
    const token = existing?.token ?? (await db().trackedLink.create({ data: { workspaceId, outboundEmailId: outboundId, url, token: randomToken(12) } })).token;
    redirects.set(url, `${base}/t/c/${token}`);
  }
  return redirects;
}

/** Counts accepted sends plus in-flight reservations so concurrent workers cannot overshoot a cap. */
async function reservedSendCountSince(where: Prisma.OutboundEmailWhereInput, since: Date) {
  const campaignCount = await db().outboundEmail.count({ where: { ...where, OR: [{ status: 'SENT', sentAt: { gte: since } }, { status: { in: ['SENDING', 'UNCERTAIN'] }, sendStartedAt: { gte: since } }] } });
  if (where.campaignId) return campaignCount;
  const { countWarmupReservations } = await import('./warmup.js');
  return campaignCount + await countWarmupReservations(String(where.workspaceId), since, where.emailAccountId as string | { in: string[] } | undefined);
}

async function maybePauseMailboxAfterProviderErrors(workspaceId: string, accountId: string, now: Date, error: string) {
  const mailbox = await db().emailAccount.findFirst({ where: { workspaceId, id: accountId, status: 'CONNECTED' }, select: { sendingWindow: true } });
  if (!mailbox) return;
  const settings = mailbox.sendingWindow as { temporaryFailureLimit?: number; recoveryCooldownMinutes?: number };
  const limit = settings.temporaryFailureLimit ?? 3;
  const lastAccepted = await db().outboundEmail.aggregate({ where: { workspaceId, emailAccountId: accountId, status: 'SENT' }, _max: { sentAt: true } });
  const since = new Date(Math.max(now.getTime() - 15 * 60_000, lastAccepted._max.sentAt?.getTime() ?? 0));
  const recent = await db().outboundEmail.findMany({
    where: { workspaceId, emailAccountId: accountId, updatedAt: { gt: since }, status: { in: ['QUEUED', 'FAILED'] }, lastError: { startsWith: 'Temporary submission failure:' } },
    select: { attempts: true },
  });
  const attempts = recent.reduce((total, row) => total + row.attempts, 0);
  if (attempts < limit) return;
  const paused = await db().emailAccount.updateMany({
    where: { id: accountId, workspaceId, status: 'CONNECTED' },
    data: { status: 'PAUSED', statusReason: `Auto-paused after transient provider errors (${attempts} attempts, threshold ${limit}).`, lastError: error.slice(0, 500), lastErrorAt: now,
      autoPauseUntil: new Date(now.getTime() + (settings.recoveryCooldownMinutes ?? 30) * 60_000) },
  });
  if (!paused.count) return;
  await audit(workspaceId, WORKER_ACTOR, 'email_account.auto_paused_provider_errors', { type: 'email_account', id: accountId }, { attempts, windowMinutes: 15 });
  await notifyWorkspace(workspaceId, 'ADMIN', { type: 'account.provider_error_pause', title: 'Mailbox paused after repeated provider errors', body: 'Review mailbox health and provider status before resuming.', link: '/mailbox-health' });
}

export type SendOutcome = 'sent' | 'reconciled' | 'deferred' | 'cancelled' | 'failed' | 'skipped';

const UNCERTAIN_REASON = 'Submission state unknown; not retried to avoid a duplicate. Review provider evidence.';

async function holdUncertain(workspaceId: string, outboundId: string, enrollmentId: string, at: Date) {
  const newlyHeld = await db().$transaction(async tx => {
    const held = await tx.outboundEmail.updateMany({
      where: { id: outboundId, workspaceId, status: 'SENDING' },
      data: { status: 'UNCERTAIN', uncertainAt: at, lastError: UNCERTAIN_REASON },
    });
    if (!held.count) return false;
    await tx.sequenceEnrollment.updateMany({
      where: { id: enrollmentId, workspaceId, status: { in: ['ACTIVE', 'PAUSED'] } },
      data: { status: 'FAILED', stopReason: UNCERTAIN_REASON, nextActionAt: null },
    });
    return true;
  });
  if (newlyHeld) {
    try {
      const recent = await db().outboundEmail.count({ where: { workspaceId, status: 'UNCERTAIN', resolvedAt: null, uncertainAt: { gte: new Date(at.getTime() - 3600_000) } } });
      if (recent === 1 || recent === 3) await notifyWorkspace(workspaceId, 'ADMIN', {
        type: 'outbound.uncertain', title: recent === 1 ? 'A send needs reconciliation' : 'Repeated uncertain sends',
        body: 'Review submission evidence before taking any action. Automatic resend is blocked.', link: '/mailbox-health/reconciliation',
      });
    } catch { logger.warn({ workspaceId, outboundId }, 'could not notify operators about an uncertain send'); }
  }
}

export async function sendOutbound(workspaceId: string, outboundId: string, now = new Date(), jobId?: string): Promise<{ outcome: SendOutcome; detail?: string }> {
  blockBrowserE2eDelivery('campaign.send');
  const o = await db().outboundEmail.findFirst({ where: { id: outboundId, workspaceId }, include: { campaign: true, step: true, emailAccount: true, enrollment: { include: { lead: true } } } });
  if (!o) return { outcome: 'skipped', detail: 'not found' };
  const context = { ...campaignLog(o.campaign), outboundId, recipientId: o.enrollment.leadId, queue: QUEUES.send, jobId };
  try {
    const result = await dispatchOutbound(o, now);
    logger.info({ ...context, outcome: result.outcome }, 'campaign dispatch outcome');
    return result;
  } catch (error) {
    logger.warn({ ...context, outcome: 'attempt_failed' }, 'campaign dispatch outcome');
    throw error;
  }
}

type DispatchRecord = Prisma.OutboundEmailGetPayload<{ include: {
  campaign: true; step: true; emailAccount: true; enrollment: { include: { lead: true } };
} }>;

async function dispatchOutbound(o: DispatchRecord, now: Date): Promise<{ outcome: SendOutcome; detail?: string }> {
  const { workspaceId, id: outboundId } = o;
  if (o.campaign.status === 'PREPARING') return { outcome: 'deferred', detail: 'campaign email sending is off' };
  if (o.status === 'UNCERTAIN' && o.resolvedAt) return { outcome: 'skipped', detail: 'operator decision recorded' };
  if (['SENT', 'CANCELLED', 'SKIPPED', 'FAILED', 'PENDING', 'AWAITING_APPROVAL'].includes(o.status)) return { outcome: 'skipped', detail: o.status };

  const recordSubmission = (submission: string, retryDecision: string, status?: number, suppressed = false, code?: string) => audit(
    workspaceId, WORKER_ACTOR, 'outbound.submission_decision', { type: 'outbound_email', id: o.id }, {
      provider: o.emailAccount.provider, mailboxId: o.emailAccountId, campaignId: o.campaignId,
      prospectId: o.enrollment.leadId, attempt: o.attempts + (o.status === 'QUEUED' ? 1 : 0),
      submission, providerStatus: status, providerCode: code && /^[A-Za-z_][A-Za-z_0-9.-]{0,49}$/.test(code) ? code : undefined,
      failureClass: submission === 'ACCEPTED' ? undefined : providerFailureClass(status, code), retryDecision, failoverDecision: 'DISABLED', suppressed, mailboxStatus: o.emailAccount.status,
    },
  ).catch(() => logger.warn({ workspaceId, outboundId }, 'could not persist submission audit'));

  if (o.status === 'QUEUED' && o.lastError?.startsWith('Temporary submission failure:') && o.scheduledFor > now) {
    return { outcome: 'deferred', detail: 'provider retry window has not elapsed' };
  }

  const cancel = async (reason: string, stop?: StopStatus) => {
    const changed = await db().outboundEmail.updateMany({ where: { id: o.id, workspaceId, status: 'QUEUED' }, data: { status: 'CANCELLED', lastError: reason } });
    if (!changed.count) return { outcome: 'skipped' as const, detail: 'send state changed' };
    if (stop) await stopEnrollmentsForLead(workspaceId, o.enrollment.leadId, stop, reason, o.campaignId);
    return { outcome: 'cancelled' as const, detail: reason };
  };
  const defer = async (until: Date, reason: string) => {
    await db().outboundEmail.updateMany({ where: { id: o.id, workspaceId, status: 'QUEUED' }, data: { scheduledFor: until, lastError: `deferred: ${reason}` } });
    return { outcome: 'deferred' as const, detail: reason };
  };

  if (o.status === 'QUEUED' && o.campaign.scheduledStartAt && o.campaign.scheduledStartAt > now) {
    return defer(o.campaign.scheduledStartAt, 'campaign start is scheduled for later');
  }
  if (o.status === 'QUEUED' && o.enrollment.status !== 'ACTIVE') {
    return cancel(`enrollment ${o.enrollment.status.toLowerCase()}`, 'STOPPED_INELIGIBLE');
  }
  if (o.status === 'QUEUED' && o.step.condition !== 'ALWAYS') {
    return defer(new Date(now.getTime() + 3600_000), 'open-based follow-up is held until the campaign is updated');
  }

  // ---- Tenant gate: suspended/cancelled tenants and exhausted monthly send allowances never send.
  if (o.status !== 'SENDING' && o.status !== 'UNCERTAIN') {
    const ent = await import('./entitlements.js');
    const st = await ent.tenantStateForWorkspace(workspaceId);
    if (!st.operational) return defer(new Date(now.getTime() + 3600_000), st.reason ?? 'organization inactive');
    try { await ent.assertMetered(st.organizationId, 'email_sends'); } catch {
      const { periodOf } = await import('./usage.js');
      return defer(periodOf(now).end, 'monthly email allowance used up');
    }
  }

  // ---- Crash recovery: a previous attempt may have sent the email before we recorded it.
  if (o.status === 'SENDING' || o.status === 'UNCERTAIN') {
    if (o.status === 'SENDING' && o.sendStartedAt && now.getTime() - o.sendStartedAt.getTime() < 2 * 60_000) return { outcome: 'skipped', detail: 'send in progress' };
    try {
      const found = await adapters().email[o.emailAccount.provider].findSentByOutboundId(await getAuth(o.emailAccountId), { outboundId: o.id, to: o.toAddress, since: o.sendStartedAt ?? o.createdAt });
      if (found) {
        await finalizeSent(o.id, { providerMessageId: found.providerMessageId, providerThreadId: found.providerThreadId, internetMessageId: found.internetMessageId || o.internetMessageId }, now, true);
        await recordSubmission('ACCEPTED', 'RECONCILED');
        return { outcome: 'reconciled' };
      }
    } catch (e) {
      await holdUncertain(workspaceId, o.id, o.enrollmentId, now);
      logger.warn({ outboundId, workspaceId, provider: o.emailAccount.provider }, 'Sent lookup failed; held for reconciliation');
      throw e;
    }
    await holdUncertain(workspaceId, o.id, o.enrollmentId, now);
    await recordSubmission('UNKNOWN_OUTCOME', 'BLOCKED_SENT_LOOKUP_EMPTY');
    return { outcome: 'cancelled', detail: UNCERTAIN_REASON };
  }

  // ---- Gates (re-evaluated at send time)
  const workspaceState = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true, timezone: true } });
  const globalAutomation = readSettings(workspaceState.settings);
  if (globalAutomation.emergencyPause) return defer(new Date(now.getTime() + 15 * 60_000), 'workspace emergency pause is active');
  if (!globalAutomation.automaticCampaignSending) return defer(new Date(now.getTime() + 60 * 60_000), 'automatic campaign sending is disabled');
  if (o.campaign.status !== 'RUNNING') return { outcome: 'deferred', detail: `campaign ${o.campaign.status}` };
  const full = await getCampaign(workspaceId, o.campaignId);
  if (!full.approvedContentHash || contentHash(full) !== full.approvedContentHash) return { outcome: 'deferred', detail: 'campaign not approved in current form' };
  if (o.enrollment.status !== 'ACTIVE') return cancel(`enrollment ${o.enrollment.status}`);
  if (o.approvalStatus === 'PENDING' || o.approvalStatus === 'REJECTED') return { outcome: 'skipped', detail: 'not approved' };
  if (o.factCheckStatus === 'FAILED') return { outcome: 'skipped', detail: 'fact-check failed' };
  if (o.emailAccount.status !== 'CONNECTED' || o.emailAccount.operatorPaused) return defer(new Date(now.getTime() + 15 * 60_000), `mailbox ${o.emailAccount.status}`);
  const lead = o.enrollment.lead;
  if (o.campaign.emailSequenceUploadId && !(await uploadedMessages(workspaceId, o.campaign.emailSequenceUploadId, lead.id, o.toAddress))[o.step.order - 1]) {
    return cancel('Uploaded recipient or step no longer matches', 'STOPPED_INELIGIBLE');
  }
  const eligibility = await canContactCampaign(workspaceId, lead, { icpId: o.campaign.icpId });
  if (eligibility.retryAt) return defer(eligibility.retryAt, eligibility.reasons.join('; '));
  if (!eligibility.allowed) return cancel(`not eligible: ${eligibility.reasons.join('; ')}`, 'STOPPED_INELIGIBLE');
  const replied = await db().emailEvent.count({ where: { enrollmentId: o.enrollmentId, type: 'REPLIED' } });
  if (replied && o.campaign.stopOnReply) return cancel('prospect replied', 'STOPPED_REPLIED');

  const zone = recipientZone(o.campaign, lead);
  const window = windowOf(o.campaign);
  if (!isInWindow(now, window, zone)) return defer(nextWindowStart(now, window, zone), 'outside campaign sending window');
  const accWin = (o.emailAccount.sendingWindow ?? {}) as { enabled?: boolean } & Partial<SendingWindow>;
  if (accWin.enabled) {
    const w = SendingWindowSchema.safeParse(accWin);
    if (w.success && !isInWindow(now, w.data, w.data.timezone ?? 'UTC')) return defer(nextWindowStart(now, w.data, w.data.timezone ?? 'UTC'), 'outside mailbox sending window');
  }
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  // Serialize quota checks and SENDING reservations per workspace across worker instances.
  const releaseQuotaLock = await acquireLock(`send-quota:${workspaceId}`, 15_000);
    if (!releaseQuotaLock) return defer(new Date(now.getTime() + 5_000), 'workspace send quota is being checked');
  try {
    const mailbox = await db().emailAccount.findFirst({ where: { workspaceId, id: o.emailAccountId }, select: { status: true, operatorPaused: true, lastSentAt: true, minSecondsBetweenSends: true, sendingWindow: true } });
    if (mailbox?.status !== 'CONNECTED' || mailbox.operatorPaused) return defer(new Date(now.getTime() + 15 * 60_000), 'mailbox is unavailable');
    const limits = mailbox.sendingWindow as { hourlySendLimit?: number | null; maxSecondsBetweenSends?: number | null } | null;
    const minimum = mailbox.minSecondsBetweenSends;
    const maximum = Math.max(minimum, limits?.maxSecondsBetweenSends ?? minimum);
    const pendingAhead = await db().outboundEmail.count({
      where: { workspaceId, emailAccountId: o.emailAccountId, status: 'QUEUED', scheduledFor: { lte: now }, createdAt: { lt: o.createdAt } },
    });
    const spacingSeconds = Math.max(1, minimum);
    const reservationBase = mailbox.lastSentAt && mailbox.lastSentAt > now ? mailbox.lastSentAt : now;
    if (pendingAhead > 0) return defer(new Date(reservationBase.getTime() + pendingAhead * spacingSeconds * 1000), 'mailbox spacing queue');
    if (mailbox.lastSentAt) {
      const seed = Number.parseInt(sha256(`${o.emailAccountId}:${mailbox.lastSentAt.toISOString()}`).slice(0, 8), 16);
      const gap = minimum + seed % (maximum - minimum + 1);
      const next = new Date(mailbox.lastSentAt.getTime() + gap * 1000);
      if (now < next) return defer(next, 'mailbox spacing between sends');
    }
    if (limits?.hourlySendLimit) {
      const since = new Date(now.getTime() - 3600_000);
      const where = { workspaceId, emailAccountId: o.emailAccountId };
      if (await reservedSendCountSince(where, since) >= limits.hourlySendLimit) {
        const oldest = await db().outboundEmail.aggregate({
          where: { ...where, status: 'SENT', sentAt: { gte: since } }, _min: { sentAt: true },
        });
        const retryAt = Math.max(now.getTime() + 60_000, (oldest._min.sentAt?.getTime() ?? now.getTime()) + 3600_001);
        return defer(new Date(retryAt), 'mailbox rolling hourly limit reached');
      }
    }
    const accountToday = await reservedSendCountSince({ workspaceId, emailAccountId: o.emailAccountId }, startOfDayIn(accWin.timezone ?? ws.timezone, now));
    const readiness = (o.emailAccount.connectionConfig as { readiness?: { enabled?: boolean; currentDailyCap?: number } } | null)?.readiness;
    const useReadiness = globalAutomation.mailboxReadinessManagement && readiness?.enabled === true;
    const effectiveMailboxLimit = useReadiness ? Math.min(o.emailAccount.dailySendLimit, readiness.currentDailyCap ?? 5) : o.emailAccount.dailySendLimit;
    const dayZone = accWin.timezone ?? ws.timezone;
    const protection = await mailboxSendingPolicy(workspaceId, o.emailAccountId, o.emailAccount.emailAddress, dayZone, now);
    if (protection.blocked) return defer(new Date(+now + 15 * 60_000), protection.reason ?? 'Mailbox protection hold');
    if (protection.target !== null && protection.target < effectiveMailboxLimit && accountToday >= protection.target) {
      return defer(nextWindowStart(startOfNextDayIn(dayZone, now), window, zone), protection.reason ?? 'Shared mailbox sending policy reached');
    }
    if (accountToday >= effectiveMailboxLimit) return defer(nextWindowStart(startOfNextDayIn(accWin.timezone ?? ws.timezone, now), window, zone), useReadiness ? 'mailbox readiness daily cap reached' : 'mailbox daily limit reached');
    const campaignToday = await reservedSendCountSince({ workspaceId, campaignId: o.campaignId }, startOfDayIn(o.campaign.timezone, now));
    if (campaignToday >= o.campaign.dailySendLimit) return defer(nextWindowStart(startOfNextDayIn(o.campaign.timezone, now), window, zone), 'campaign daily limit reached');
    const workspaceLimit = readSettings(ws.settings).dailyEmailSendLimit;
    if (workspaceLimit !== null) {
      const workspaceToday = await reservedSendCountSince({ workspaceId }, startOfDayIn(ws.timezone, now));
      if (workspaceToday >= workspaceLimit) return defer(nextWindowStart(startOfNextDayIn(ws.timezone, now), window, zone), 'workspace daily send limit reached');
    }
    const domainLimit = readSettings(ws.settings).dailyDomainSendLimit;
    if (domainLimit !== null) {
      const domain = o.emailAccount.emailAddress.split('@').at(-1)?.toLowerCase();
      if (domain) {
        const domainAccounts = await db().emailAccount.findMany({ where: { workspaceId, emailAddress: { endsWith: `@${domain}` } }, select: { id: true } });
        const domainToday = await reservedSendCountSince({ workspaceId, emailAccountId: { in: domainAccounts.map((a) => a.id) } }, startOfDayIn(ws.timezone, now));
        if (domainToday >= domainLimit) return defer(nextWindowStart(startOfNextDayIn(ws.timezone, now), window, zone), 'domain daily send limit reached');
      }
    }
    const latestWorkspaceSettings = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } });
    const latestAutomation = readSettings(latestWorkspaceSettings.settings);
    if (latestAutomation.emergencyPause) return defer(new Date(now.getTime() + 15 * 60_000), 'workspace emergency pause is active');
    if (!latestAutomation.automaticCampaignSending) return defer(new Date(now.getTime() + 60 * 60_000), 'automatic campaign sending is disabled');
    // The reservation is visible to the next lock holder before this lock is released.
    const claim = await db().$transaction(async tx => {
      // Re-check campaign and enrollment in the same statement: a pause, reply, unsubscribe or bounce that
      // landed after the gates above wins, and nothing is submitted.
      const claimed = await tx.outboundEmail.updateMany({
        where: { id: o.id, workspaceId, status: 'QUEUED', campaign: { is: { status: 'RUNNING' } }, enrollment: { is: { status: 'ACTIVE' } } },
        data: { status: 'SENDING', sendStartedAt: now },
      });
      return claimed;
    });
    if (claim.count === 0) return { outcome: 'skipped', detail: 'claimed by another worker or stopped before submission' };
  } finally {
    await releaseQuotaLock();
  }
  let submissionStarted = false;
  let providerCallStarted = false;
  let accepted = false;
  try {
    // ---- Build message (threading + compliance headers)
    const previous = await db().outboundEmail.findMany({ where: { enrollmentId: o.enrollmentId, status: 'SENT' }, orderBy: { sentAt: 'asc' } });
    const inThread = o.step.threadMode === 'REPLY_IN_THREAD' && previous.length > 0;
    const settings = readSettings(ws.settings);
    const unsubToken = unsubscribeToken(workspaceId, lead.emailNormalized, lead.id, o.id);
    const unsubscribeHttp = `${process.env.APP_URL}/api/v1/public/unsubscribe/${unsubToken}`;
    const trackingBase = settings.trackingBaseUrl ?? `${process.env.APP_URL}/api/v1/public`;
    const redirects = settings.trackingEnabled && o.campaign.trackClicks
      ? await trackingRedirects(workspaceId, o.id, o.bodyText ?? '', trackingBase) : undefined;
    const msg = campaignMessage({
      mailbox: o.emailAccount, to: o.toAddress, subject: o.subject ?? '', text: o.bodyText ?? '',
      messageId: o.internetMessageId, outboundId: o.id, unsubscribeUrl: unsubscribeHttp,
      thread: inThread ? previous : undefined, redirects,
      pixel: settings.trackingEnabled && o.campaign.trackOpens ? `${trackingBase}/t/o/${o.id}.gif` : undefined,
    });
    const auth = await getAuth(o.emailAccountId);
    const current = await db().outboundEmail.findFirst({
      where: { id: o.id, workspaceId, status: 'SENDING', campaign: { status: 'RUNNING' }, enrollment: { status: 'ACTIVE' } },
      select: { campaign: { select: { icpId: true } }, enrollment: { select: { lead: true } } },
    });
    const recipient = current?.enrollment.lead;
    const finalEligibility = current && recipient?.emailNormalized === o.toAddress
      ? await canContactCampaign(workspaceId, recipient, { icpId: current.campaign.icpId })
      : { allowed: false, reasons: ['campaign, enrollment or recipient changed before submission'], identity: undefined };
    if (!finalEligibility.allowed) {
      const reason = finalEligibility.reasons.join('; ');
      await db().outboundEmail.updateMany({
        where: { id: o.id, workspaceId, status: 'SENDING' },
        data: finalEligibility.retryAt
          ? { status: 'QUEUED', sendStartedAt: null, scheduledFor: finalEligibility.retryAt, lastError: reason }
          : { status: 'CANCELLED', lastError: reason },
      });
      return { outcome: finalEligibility.retryAt ? 'deferred' : 'cancelled', detail: reason };
    }
    const freshWorkspace = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } });
    const freshAutomation = readSettings(freshWorkspace.settings);
    const freshMailbox = await db().emailAccount.findFirst({
      where: { workspaceId, id: o.emailAccountId, status: 'CONNECTED', operatorPaused: false },
    });
    const senderDomain = freshMailbox?.emailAddress.split('@').at(-1)?.toLowerCase();
    const domain = senderDomain ? await db().domain.findUnique({ where: { workspaceId_name: { workspaceId, name: senderDomain } } }) : null;
    const transport = freshMailbox?.connectionConfig as { smtpHost?: string; smtpPort?: number; smtpSecure?: boolean } | null;
    const mailboxReason = freshAutomation.emergencyPause || !freshAutomation.automaticCampaignSending
      ? 'workspace sending is paused'
      : freshMailbox ? mailboxAuthenticationReason(domain, freshMailbox, now) : 'mailbox is unavailable';
    if (mailboxReason) {
      await db().outboundEmail.updateMany({ where: { id: o.id, status: 'SENDING' }, data: {
        status: 'QUEUED', sendStartedAt: null, scheduledFor: new Date(Date.now() + 15 * 60_000), lastError: mailboxReason,
      } });
      return { outcome: 'deferred', detail: mailboxReason };
    }
    const identity = finalEligibility.identity;
    const identityRequired = readSettings(freshWorkspace.settings).prospectAddressIdentityRequired;
    // Read recipient, identity and suppression state in the same database statement as the final send authorization.
    const authorized = await db().$executeRaw`
      UPDATE "OutboundEmail" AS outbound SET "sendStartedAt" = ${now}
      FROM "SequenceEnrollment" AS enrollment, "Campaign" AS campaign, "Lead" AS lead
      WHERE outbound."id" = ${o.id}::uuid AND outbound."workspaceId" = ${workspaceId}::uuid
        AND outbound."status" = 'SENDING' AND outbound."enrollmentId" = enrollment."id"
        AND campaign."id" = outbound."campaignId" AND campaign."status" = 'RUNNING'
        AND EXISTS (SELECT 1 FROM "EmailAccount" AS mailbox WHERE mailbox."id" = outbound."emailAccountId"
          AND mailbox."status" = 'CONNECTED' AND NOT mailbox."operatorPaused"
          AND mailbox."sendingProvider" IS NOT DISTINCT FROM ${freshMailbox?.sendingProvider ?? null}
          AND mailbox."emailAddress" = ${freshMailbox?.emailAddress ?? ''}
          AND mailbox.provider::text = ${freshMailbox?.provider ?? ''}
          AND mailbox."connectionConfig"->>'smtpHost' IS NOT DISTINCT FROM ${transport?.smtpHost ?? null}::text
          AND mailbox."connectionConfig"->>'smtpPort' IS NOT DISTINCT FROM ${transport?.smtpPort?.toString() ?? null}::text
          AND mailbox."connectionConfig"->>'smtpSecure' IS NOT DISTINCT FROM ${transport?.smtpSecure?.toString() ?? null}::text)
        AND (${!!freshMailbox && googleManagesMailboxAuthentication(freshMailbox)} OR EXISTS
          (SELECT 1 FROM "Domain" AS domain WHERE domain."id" = ${domain?.id ?? null}::uuid
            AND domain."updatedAt" = ${domain?.updatedAt ?? null}::timestamptz))
        AND EXISTS (SELECT 1 FROM "Workspace" AS workspace WHERE workspace."id" = outbound."workspaceId"
          AND workspace."settings" IS NOT DISTINCT FROM ${JSON.stringify(freshWorkspace.settings)}::jsonb)
        AND enrollment."status" = 'ACTIVE' AND lead."id" = enrollment."leadId"
        AND lead."emailNormalized" = outbound."toAddress"
        AND lead."emailVerificationStatus"::text = ${recipient?.emailVerificationStatus ?? ''}
        AND lead."emailVerifiedAt" IS NOT DISTINCT FROM ${recipient?.emailVerifiedAt ?? null}::timestamptz
        AND lead."status"::text = ${recipient?.status ?? ''}
        AND (${!identityRequired} OR lead."updatedAt" = ${identity?.leadUpdatedAt ?? null}::timestamptz)
        AND (${!identityRequired} OR lead."companyId" IS NULL OR EXISTS (
          SELECT 1 FROM "Company" AS company WHERE company."id" = lead."companyId"
            AND company."workspaceId" = outbound."workspaceId"
            AND company."updatedAt" = ${identity?.companyUpdatedAt ?? null}::timestamptz
        ))
        AND (${!identityRequired} OR EXISTS (
          SELECT 1 FROM "ProspectAddressAssessment" AS assessment
          WHERE assessment."id" = (
            SELECT latest."id" FROM "ProspectAddressAssessment" AS latest
            WHERE latest."workspaceId" = outbound."workspaceId" AND latest."leadId" = lead."id"
              AND latest."email" = outbound."toAddress"
            ORDER BY latest."checkedAt" DESC, latest."id" DESC LIMIT 1
          )
          AND assessment."id" = ${identity?.assessmentId ?? null}::uuid
          AND (NOT (${readSettings(freshWorkspace.settings).prospectAddressIdentityRequired}) OR assessment."status" = 'VERIFIED' OR (
            assessment."status" = 'INSUFFICIENT_EVIDENCE'
            AND NULLIF(btrim(lead."firstName"), '') IS NOT NULL
            AND NULLIF(btrim(lead."lastName"), '') IS NOT NULL
            AND lead."emailVerificationStatus" = 'VALID'
            AND lead."emailVerifiedAt" IS NOT NULL
            AND lead."emailVerifiedAt" <= clock_timestamp()
            AND lead."emailVerifiedAt" > clock_timestamp() - make_interval(days => (
              SELECT (identity_workspace."settings"->>'verificationFreshnessDays')::int
              FROM "Workspace" AS identity_workspace WHERE identity_workspace."id" = outbound."workspaceId"
            ))
          )) AND assessment."expiresAt" > clock_timestamp()
        ))
        AND NOT EXISTS (
          SELECT 1 FROM "SuppressionEntry" AS suppression
          WHERE suppression."workspaceId" = outbound."workspaceId"
            AND ((suppression."type" = 'EMAIL' AND suppression."value" = outbound."toAddress")
              OR (suppression."type" = 'DOMAIN' AND suppression."value" = reverse(split_part(reverse(outbound."toAddress"), '@', 1))))
        )
        AND NOT EXISTS (SELECT 1 FROM "GlobalEmailSuppression" WHERE "email" = outbound."toAddress")
    `;
    if (!authorized) {
      const recheck = recipient && current ? await canContactCampaign(workspaceId, recipient, { icpId: current.campaign.icpId }) : null;
      if (recipient && current && recheck?.allowed) {
        const reason = 'recipient eligibility changed during final authorization; retrying after recheck';
        await db().outboundEmail.updateMany({
          where: { id: o.id, workspaceId, status: 'SENDING', enrollment: { is: { status: 'ACTIVE' } } },
          data: { status: 'QUEUED', sendStartedAt: null, scheduledFor: new Date(now.getTime() + 60_000), lastError: reason },
        });
        return { outcome: 'deferred', detail: reason };
      }
      if (recheck?.retryAt) {
        const reason = recheck.reasons.join('; ');
        await db().outboundEmail.updateMany({
          where: { id: o.id, workspaceId, status: 'SENDING', enrollment: { is: { status: 'ACTIVE' } } },
          data: { status: 'QUEUED', sendStartedAt: null, scheduledFor: recheck.retryAt, lastError: reason },
        });
        return { outcome: 'deferred', detail: reason };
      }
      const reason = 'recipient eligibility changed before submission';
      await db().outboundEmail.updateMany({
        where: { id: o.id, workspaceId, status: 'SENDING' },
        data: { status: 'CANCELLED', lastError: reason },
      });
      return { outcome: 'cancelled', detail: reason };
    }
    submissionStarted = true;
    let charged;
    try {
      charged = await db().outboundEmail.updateMany({
        where: { id: o.id, workspaceId, status: 'SENDING' },
        data: { attempts: { increment: 1 } },
      });
    } catch (error) {
      await db().outboundEmail.updateMany({ where: { id: o.id, workspaceId, status: 'SENDING' }, data: { status: 'QUEUED', sendStartedAt: null, lastError: `Internal send error: ${(error as Error).message}`.slice(0, 500), scheduledFor: new Date(now.getTime() + 60_000) } }).catch(() => undefined);
      throw error;
    }
    if (!charged.count) throw new Error('Outbound reservation changed before provider submission.');
    providerCallStarted = true;
    const result = await adapters().email[o.emailAccount.provider].send(auth, msg);
    accepted = true;
    await recordSubmission('ACCEPTED', 'NO_RETRY');
    await finalizeSent(o.id, result, now, false);
    if (result.sentCopy && !result.sentCopy.saved) {
      // The email went out; only the mailbox copy is missing. Record it so the mailbox page can show it.
      logger.warn({ workspaceId, outboundId: o.id, err: result.sentCopy.error }, 'sent copy was not saved to the mailbox Sent folder');
      await recordSentCopyProblem(o.emailAccountId, result.sentCopy.error ?? 'unknown error').catch(() => undefined);
    }
    return { outcome: 'sent' };
  } catch (e) {
    const err = e as ProviderError;
    if (!providerCallStarted) {
      // A local DB, authorization, rendering, or application failure says nothing about provider health.
      // Release the reservation without charging a provider attempt or pausing the mailbox.
      await db().outboundEmail.updateMany({
        where: { id: o.id, workspaceId, status: 'SENDING' },
        data: { status: 'QUEUED', sendStartedAt: null, lastError: `Internal send error: ${(e as Error).message}`.slice(0, 500), scheduledFor: new Date(now.getTime() + 60_000) },
      }).catch(() => undefined);
      throw e;
    }
    if (accepted) {
      await holdUncertain(workspaceId, o.id, o.enrollmentId, now);
      throw e;
    }
    const status = err instanceof ProviderError ? err.status : undefined;
    const smtp = err instanceof ProviderError ? err.smtp : undefined;
    const rejection = smtp ? {
      recipient: o.toAddress, smtpCode: smtp.code, status: smtp.enhancedStatus,
      failureClass: err.code === 'ROUTING_LOOP' ? 'ROUTING_LOOP'
        : smtp.code < 500 && !smtp.enhancedStatus ? 'TEMPORARY_RECIPIENT_FAILURE' : bounceFailureClass(smtp.enhancedStatus),
    } : {};
    const submission = !submissionStarted ? 'DEFINITELY_NOT_SENT'
      : err instanceof ProviderError && err.submissionOutcome ? err.submissionOutcome
      : status && status >= 400 && status < 500 && status !== 408 ? 'PROVIDER_REJECTED'
      : 'UNKNOWN_OUTCOME';
    await db().emailAccount.update({ where: { id: o.emailAccountId }, data: { lastError: (err as Error).message.slice(0, 500), lastErrorAt: now } }).catch(() => undefined);
    if (status === 401 || (err instanceof Error && /invalid_grant/.test(err.message))) {
      await db().outboundEmail.update({ where: { id: o.id }, data: { status: 'QUEUED', lastError: err.message.slice(0, 500) } });
      await markNeedsReauth(workspaceId, o.emailAccountId, err.message);
      await recordSubmission(submission, 'REAUTHORIZE', status, false, err.code);
      return { outcome: 'deferred', detail: 'mailbox needs re-authorization' };
    }
    if (status && status >= 400 && status < 500 && status !== 429 && status !== 408) {
      // The receiving server refused this recipient during submission: a missing mailbox or a forwarding loop.
      const suppressed = o.emailAccount.provider === 'SMTP_IMAP' && (err.code === 'RECIPIENT_NOT_FOUND' || err.code === 'ROUTING_LOOP');
      if (suppressed) {
        await addSuppression(workspaceId, { type: 'EMAIL', value: o.toAddress, reason: 'HARD_BOUNCE', source: 'smtp_recipient_rejection', note: o.id }, WORKER_ACTOR);
        const dedupeKey = `BOUNCED_HARD:${o.id}:`;
        await db().emailEvent.upsert({ where: { dedupeKey }, update: {}, create: {
          workspaceId, type: 'BOUNCED_HARD', leadId: lead.id, campaignId: o.campaignId, enrollmentId: o.enrollmentId,
          outboundEmailId: o.id, emailAccountId: o.emailAccountId, dedupeKey,
          metadata: { ...rejection, recipient: o.toAddress, failureClass: err.code === 'ROUTING_LOOP' ? 'ROUTING_LOOP' : 'INVALID_RECIPIENT', diagnostic: err.message.slice(0, 500) },
        } });
      }
      await db().outboundEmail.update({ where: { id: o.id }, data: { status: 'FAILED', lastError: err.message.slice(0, 500) } });
      await db().emailEvent.create({ data: { workspaceId, type: 'FAILED', leadId: lead.id, campaignId: o.campaignId, enrollmentId: o.enrollmentId, outboundEmailId: o.id, emailAccountId: o.emailAccountId, metadata: { ...rejection, error: err.message.slice(0, 300) } } });
      await db().sequenceEnrollment.updateMany({ where: { id: o.enrollmentId, status: 'ACTIVE' }, data: { status: 'FAILED', stopReason: err.message.slice(0, 200) } });
      await recordSubmission(submission, 'BLOCKED', status, suppressed, err.code);
      return { outcome: 'failed', detail: err.message };
    }
    if (submission === 'DEFINITELY_NOT_SENT' || (submission === 'PROVIDER_REJECTED' && err.retryable)) {
      const message = `Temporary submission failure: ${err.message}`.slice(0, 500);
      const exhausted = o.attempts + 1 >= 5;
      const retryAfterMs = err instanceof ProviderError ? err.retryAfterMs : undefined;
      const delay = 30_000 * 2 ** Math.min(o.attempts, 4);
      const jitteredDelay = Math.round(delay * (0.5 + Math.random() * 0.5));
      const providerDelay = retryAfterMs && Number.isFinite(retryAfterMs) ? retryAfterMs : 0;
      const retryAt = new Date(Math.min(8.64e15, now.getTime() + Math.max(jitteredDelay, providerDelay)));
      await db().$transaction(async tx => {
        await tx.outboundEmail.update({ where: { id: o.id }, data: { status: exhausted ? 'FAILED' : 'QUEUED', lastError: message, scheduledFor: retryAt } });
        if (exhausted) {
          await tx.sequenceEnrollment.updateMany({ where: { id: o.enrollmentId, status: 'ACTIVE' }, data: { status: 'FAILED', stopReason: message.slice(0, 200) } });
          await tx.emailEvent.upsert({ where: { dedupeKey: `FAILED:${o.id}` }, update: {}, create: { workspaceId, type: 'FAILED', leadId: lead.id, campaignId: o.campaignId, enrollmentId: o.enrollmentId, outboundEmailId: o.id, emailAccountId: o.emailAccountId, dedupeKey: `FAILED:${o.id}`, metadata: { ...rejection, error: message.slice(0, 300) } } });
        }
      });
      await maybePauseMailboxAfterProviderErrors(workspaceId, o.emailAccountId, now, err.message);
      await recordSubmission(submission, exhausted ? 'EXHAUSTED' : 'SAME_MAILBOX', status, false, err.code);
      if (exhausted) return { outcome: 'failed', detail: message };
      throw e;
    }
    await recordSubmission(submission, 'RECONCILE_ONLY', status, false, err.code);
    // The provider may have accepted the message. Subsequent jobs can reconcile but cannot resubmit.
    await holdUncertain(workspaceId, o.id, o.enrollmentId, now);
    if (status === undefined || status === 408 || status === 429 || status >= 500) await maybePauseMailboxAfterProviderErrors(workspaceId, o.emailAccountId, now, (err as Error).message);
    throw e;
  }
}

async function finalizeSent(outboundId: string, result: { providerMessageId: string | null; providerThreadId: string | null; internetMessageId: string }, at: Date, reconciled: boolean) {
  const o = await db().outboundEmail.findUniqueOrThrow({ where: { id: outboundId }, include: { enrollment: { include: { lead: true } }, campaign: true, step: true } });
  if (o.status === 'SENT') return;
  const steps = await db().sequenceStep.findMany({ where: { sequenceId: o.step.sequenceId }, orderBy: { order: 'asc' } });
  const next = (!o.campaign.emailSequenceUploadId ||
    (await uploadedMessages(o.workspaceId, o.campaign.emailSequenceUploadId, o.enrollment.leadId, o.toAddress))[o.step.order])
    ? steps.find(s => s.order === o.step.order + 1) : undefined;
  const zone = recipientZone(o.campaign, o.enrollment.lead);
  const threadKey = result.providerThreadId ?? result.internetMessageId;
  const finalized = await db().$transaction(async (tx) => {
    const claimed = await tx.outboundEmail.updateMany({ where: { id: outboundId, status: { in: ['SENDING', 'UNCERTAIN'] }, resolvedAt: null }, data: { status: 'SENT' } });
    if (!claimed.count) return false;
    await tx.emailAccount.update({ where: { id: o.emailAccountId }, data: { lastSentAt: at } });
    const conv = await tx.conversation.upsert({
      where: { emailAccountId_providerThreadId: { emailAccountId: o.emailAccountId, providerThreadId: threadKey } },
      update: { lastMessageAt: at },
      create: { workspaceId: o.workspaceId, emailAccountId: o.emailAccountId, leadId: o.enrollment.leadId, campaignId: o.campaignId, providerThreadId: threadKey, subject: o.subject, lastMessageAt: at, isUnread: false, status: 'WAITING' },
    });
    const msg = await tx.emailMessage.upsert({
      where: { emailAccountId_providerMessageId: { emailAccountId: o.emailAccountId, providerMessageId: result.providerMessageId ?? `pending:${o.id}` } },
      update: {},
      create: {
        workspaceId: o.workspaceId, conversationId: conv.id, emailAccountId: o.emailAccountId, direction: 'OUTBOUND',
        providerMessageId: result.providerMessageId ?? `pending:${o.id}`, internetMessageId: result.internetMessageId,
        fromAddress: (await tx.emailAccount.findUniqueOrThrow({ where: { id: o.emailAccountId } })).emailAddress, toAddresses: [o.toAddress], ccAddresses: [], references: [],
        subject: o.subject, bodyText: o.bodyText, snippet: (o.bodyText ?? '').slice(0, 200), sentAt: at,
      },
    });
    await tx.outboundEmail.update({ where: { id: o.id }, data: { status: 'SENT', sentAt: at, providerMessageId: result.providerMessageId, providerThreadId: result.providerThreadId, internetMessageId: result.internetMessageId || o.internetMessageId, emailMessageId: msg.id, lastError: reconciled ? 'reconciled after crash' : null } });
    await tx.emailEvent.upsert({ where: { dedupeKey: `SENT:${o.id}` }, update: {}, create: { workspaceId: o.workspaceId, type: 'SENT', leadId: o.enrollment.leadId, campaignId: o.campaignId, enrollmentId: o.enrollmentId, outboundEmailId: o.id, emailMessageId: msg.id, emailAccountId: o.emailAccountId, dedupeKey: `SENT:${o.id}`, occurredAt: at } });
    // holdUncertain() halts the enrollment; once the send is proven, resume it unless something else stopped it.
    // A reply that arrived during the uncertain window could not be threaded to this campaign yet (no conversation
    // existed), so any human inbound mail from the prospect since submission stops the sequence instead of resuming it.
    if (reconciled) {
      const repliedMeanwhile = await tx.emailMessage.count({ where: {
        workspaceId: o.workspaceId, emailAccountId: o.emailAccountId, direction: 'INBOUND', isAutoReply: false, isBounce: false,
        fromAddress: { equals: o.enrollment.lead.emailNormalized, mode: 'insensitive' }, sentAt: { gte: o.sendStartedAt ?? o.createdAt },
      } });
      if (repliedMeanwhile) {
        await tx.sequenceEnrollment.updateMany({
          where: { id: o.enrollmentId, status: 'FAILED', stopReason: UNCERTAIN_REASON },
          data: { status: 'STOPPED_REPLIED', stopReason: 'prospect replied while the send was being reconciled', currentStepOrder: o.step.order, conversationId: conv.id, nextActionAt: null, completedAt: at },
        });
      }
    }
    await tx.sequenceEnrollment.updateMany({
      where: { id: o.enrollmentId, OR: [{ status: 'ACTIVE' }, ...(reconciled ? [{ status: 'FAILED' as const, stopReason: UNCERTAIN_REASON }] : [])] },
      data: next
        ? { status: 'ACTIVE', stopReason: null, currentStepOrder: o.step.order, conversationId: conv.id, nextActionAt: computeNextStepAt(at, next.delayDays, windowOf(o.campaign), zone) }
        : { status: 'COMPLETED', stopReason: null, currentStepOrder: o.step.order, conversationId: conv.id, nextActionAt: null, completedAt: at },
    });
    const lead = o.enrollment.lead;
    await tx.lead.update({ where: { id: lead.id }, data: { lastContactedAt: at, ...(['NEW', 'RESEARCHED', 'QUALIFIED'].includes(lead.status) ? { status: 'CONTACTED' } : {}) } });
    if (['NEW', 'RESEARCHED', 'QUALIFIED'].includes(lead.status)) await tx.leadStatusChange.create({ data: { workspaceId: o.workspaceId, leadId: lead.id, fromStatus: lead.status, toStatus: 'CONTACTED', reason: `campaign ${o.campaign.name}` } });
    return true;
  });
  if (!finalized) return;
  (await import('./usage.js')).meter({ workspaceId: o.workspaceId, metric: 'email_sends', quantity: 1, key: `send:${o.id}`, at });
  await emitEvent(o.workspaceId, 'email.sent', `sent:${o.id}`, { outboundId: o.id, leadId: o.enrollment.leadId, campaignId: o.campaignId });
  await publish(o.workspaceId, 'outbound.sent', { outboundId: o.id, campaignId: o.campaignId });
}

/** Enroll one lead (automation / manual) into an approved or running campaign. */
export async function enrollLeadManually(workspaceId: string, campaignId: string, leadId: string): Promise<string> {
  const c = await getCampaign(workspaceId, campaignId);
  if (!['APPROVED', 'RUNNING'].includes(c.status)) throw new AppError('CAMPAIGN_STATE', 'Campaign must be approved or running', 409);
  const lead = await db().lead.findFirst({ where: { id: leadId, workspaceId } });
  if (!lead) throw NotFound('Lead');
  if (c.emailSequenceUploadId && !(await uploadedMessages(workspaceId, c.emailSequenceUploadId, lead.id, lead.emailNormalized)).length) {
    throw BadRequest('VALIDATION_FAILED', 'Lead has no matching uploaded sequence.');
  }
  const ok = await canContactCampaign(workspaceId, lead, { icpId: c.icpId });
  if (!ok.allowed) throw new AppError('NOT_ELIGIBLE', `Lead not eligible: ${ok.reasons.join('; ')}`, 400);
  const accounts = await eligibleCampaignMailboxes(c);
  if (!accounts.length) throw new AppError('CAMPAIGN_INVALID', 'No connected mailbox on this campaign', 400);
  const existing = await db().sequenceEnrollment.findUnique({ where: { campaignId_leadId: { campaignId, leadId } } });
  if (existing) return 'already enrolled';
  await db().sequenceEnrollment.create({ data: { workspaceId, campaignId, leadId, emailAccountId: accounts[Math.floor(Math.random() * accounts.length)].emailAccountId, variantSeed: Math.floor(Math.random() * 1_000_000), nextActionAt: nextWindowStart(new Date(), windowOf(c), recipientZone(c, lead)) } });
  return 'enrolled';
}

export { sha256 as _hash };

// =====================================================================================
// Campaign editor extras: AI settings, versions, cloning, preview, test emails
// =====================================================================================

function campaignSettingsOf(c: FullCampaign) {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(CampaignSettingsSchema.shape) as Array<keyof typeof CampaignSettingsSchema.shape>) out[k] = (c as unknown as Record<string, unknown>)[k] ?? null;
  return out;
}

function stepsOf(c: FullCampaign) {
  return (c.sequence?.steps ?? []).map((s) => ({ order: s.order, delayDays: s.delayDays, threadMode: s.threadMode, personalizationMode: s.personalizationMode, condition: s.condition, aiInstructions: s.aiInstructions, variants: s.variants.map((v) => ({ label: v.label, subject: v.subject, body: v.body, weight: v.weight, aiInstructions: v.aiInstructions })) }));
}

export async function updateCampaignAi(workspaceId: string, id: string, input: z.infer<typeof CampaignAiSchema>, actor: Actor) {
  const c = await getCampaignOr404(workspaceId, id);
  if (!EDITABLE_STATES.includes(c.status)) throw new AppError('CAMPAIGN_STATE', `Cannot edit a ${c.status} campaign`, 409);
  if (input.aiProfileId && !(await db().promptProfile.findFirst({ where: { id: input.aiProfileId, workspaceId, isArchived: false } }))) throw NotFound('Prompt profile');
  if (input.icpId && !(await db().idealCustomerProfile.findFirst({ where: { id: input.icpId, workspaceId } }))) throw NotFound('ICP');
  await db().campaign.update({ where: { id }, data: {
    aiProfileId: input.aiProfileId === undefined ? undefined : input.aiProfileId,
    icpId: input.icpId === undefined ? undefined : input.icpId,
    aiOverrides: input.aiOverrides ? (input.aiOverrides as Prisma.InputJsonValue) : undefined,
    maxAiCostPerLeadUsd: input.maxAiCostPerLeadUsd === undefined ? undefined : input.maxAiCostPerLeadUsd,
    usePregeneratedAi: input.usePregeneratedAi,
  } });
  await invalidateApproval(id);
  await audit(workspaceId, actor, 'campaign.ai_updated', { type: 'campaign', id }, { fields: Object.keys(input) });
  return getCampaign(workspaceId, id);
}

export async function listVersions(workspaceId: string, id: string) {
  await getCampaignOr404(workspaceId, id);
  return db().sequenceVersion.findMany({ where: { campaignId: id, workspaceId }, orderBy: { version: 'desc' }, select: { id: true, version: true, contentHash: true, approvedById: true, createdAt: true, snapshot: true } });
}

/** Load an approved version back into the editable sequence (requires re-approval). */
export async function restoreVersion(workspaceId: string, id: string, version: number, actor: Actor) {
  const c = await getCampaignOr404(workspaceId, id);
  if (c.status === 'RUNNING') throw new AppError('CAMPAIGN_STATE', 'Pause the campaign before restoring an earlier version', 409);
  const v = await db().sequenceVersion.findFirst({ where: { campaignId: id, workspaceId, version } });
  if (!v) throw NotFound('Sequence version');
  const snap = v.snapshot as { steps: z.infer<typeof SequenceSchema>['steps'] };
  await saveSequence(workspaceId, id, SequenceSchema.parse({ steps: snap.steps }), actor);
  await audit(workspaceId, actor, 'campaign.version_restored', { type: 'campaign', id }, { version });
  return getCampaign(workspaceId, id);
}

/** Clone a campaign: settings, sequence, lists, mailboxes and AI configuration — never recipients, sends or approvals. */
export async function duplicateCampaign(workspaceId: string, id: string, name: string | undefined, actor: Actor) {
  const c = await getCampaign(workspaceId, id);
  const settings = CampaignSettingsSchema.parse({ ...campaignSettingsOf(c), name: (name ?? `${c.name} (copy)`).slice(0, 150), scheduledStartAt: null });
  const hasUploadedSequences = c.emailSequenceUploadId && await db().uploadedEmailSequence.findFirst({
    where: { workspaceId, uploadId: c.emailSequenceUploadId }, select: { leadId: true },
  });
  const copy = await createCampaign(workspaceId, {
    ...settings, contentSource: c.singleEmail ? 'single' : c.claudeWritten ? 'claude' : c.emailSequenceUploadId ? 'uploaded' : undefined,
    ...(c.claudeWritten ? { writingPrompt: c.writingPrompt ?? undefined } : { emailSequenceUploadId: hasUploadedSequences ? c.emailSequenceUploadId! : undefined }),
  }, actor);
  await saveSequence(workspaceId, copy.id, SequenceSchema.parse({ steps: stepsOf(c) }), actor);
  await db().campaign.update({ where: { id: copy.id }, data: { aiProfileId: c.aiProfileId, icpId: c.icpId, aiOverrides: c.aiOverrides as Prisma.InputJsonValue, maxAiCostPerLeadUsd: c.maxAiCostPerLeadUsd } });
  if (c.lists.length) await setCampaignLists(workspaceId, copy.id, c.lists.map((l) => l.listId), actor);
  if (c.accounts.length) await setCampaignAccounts(workspaceId, copy.id, c.accounts.map((a) => a.emailAccountId), actor);
  await audit(workspaceId, actor, 'campaign.duplicated', { type: 'campaign', id: copy.id }, { from: id });
  return getCampaign(workspaceId, copy.id);
}

/** Render exactly what one lead would receive for a step (template + approved/draft personalization + footer). No AI call. */
export async function previewForLead(workspaceId: string, id: string, leadId: string, stepOrder: number, emailAccountId?: string) {
  const c = await getCampaign(workspaceId, id);
  const step = c.sequence?.steps.find((s) => s.order === stepOrder);
  if (!step) throw NotFound('Sequence step');
  const lead = await db().lead.findFirst({ where: { id: leadId, workspaceId }, include: { company: true } });
  if (!lead) throw NotFound('Lead');
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  const settings = readSettings(ws.settings);
  const enrollment = await db().sequenceEnrollment.findUnique({
    where: { campaignId_leadId: { campaignId: c.id, leadId: lead.id } }, select: { variantSeed: true },
  });
  const variant = pickVariant(step.variants, enrollment?.variantSeed ?? variantSeedFor(c.id, lead.id));
  const account = emailAccountId || c.accounts[0]?.emailAccountId
    ? await db().emailAccount.findFirst({ where: { workspaceId, id: emailAccountId ?? c.accounts[0].emailAccountId } }) : null;
  const unsubscribeUrl = `${process.env.APP_URL}/u/preview`;
  if (c.emailSequenceUploadId) {
    const message = (await uploadedMessages(workspaceId, c.emailSequenceUploadId, lead.id, lead.emailNormalized))[stepOrder - 1];
    if (!message) throw NotFound('Uploaded email step');
    return { ...message, body: emailAccountId ? finishCampaignBody(message.body, account?.signatureText, buildFooter(ws, unsubscribeUrl)) : message.body, stepOrder, variant: 'Uploaded', missingVariables: [], personalizationStatus: null, notes: [], contentProblem: null };
  }
  const p = step.personalizationMode !== 'TEMPLATE_ONLY' ? await db().leadPersonalization.findUnique({ where: { campaignId_leadId_stepId: { campaignId: c.id, leadId, stepId: step.id } } }) : null;
  let subject = variant.subject; let body = variant.body; let aiFirstLine = '';
  const notes: string[] = [];
  if (step.personalizationMode !== 'TEMPLATE_ONLY') {
    if (p?.body) {
      if (step.personalizationMode === 'AI_FIRST_LINE') aiFirstLine = p.openingLine ?? '';
      else { if (p.subject) subject = p.subject; body = p.body; }
      notes.push(`Personalized content: ${p.status}${p.manuallyEdited ? ' (manually edited)' : ''}, revision ${p.revision}`);
    } else notes.push(`No personalized content yet (${p?.status ?? 'not generated'}); showing the template.`);
  }
  const vars = leadVars(lead, { sender: { name: account?.displayName ?? ws.senderLegalName ?? ws.name, email: account?.emailAddress ?? '' }, aiFirstLine, bookingLink: settings.bookingLink ?? '', unsubscribeUrl });
  const s = renderTemplate(subject, vars); const b = renderTemplate(body, vars);
  const text = finishCampaignBody(b.text.trim(), account?.signatureText, buildFooter(ws, unsubscribeUrl));
  return { stepOrder, variant: variant.label, subject: s.text.trim(), body: text, missingVariables: [...new Set([...s.missing, ...b.missing])], personalizationStatus: p?.status ?? null, notes, contentProblem: bodyContentProblem(b.text) };
}

const INSPECTION_UNSUBSCRIBE = 'https://example.invalid/outvexa-unsubscribe';
export const EmailInspectionSchema = z.object({
  leadId: z.string().uuid(), stepOrder: z.coerce.number().int().min(1).max(10), emailAccountId: z.string().uuid().optional(),
});

async function inspectionMessage(workspaceId: string, id: string, input: z.infer<typeof EmailInspectionSchema>, testTo?: string) {
  const campaign = await getCampaign(workspaceId, id);
  const step = campaign.sequence?.steps.find(item => item.order === input.stepOrder);
  if (!step) throw NotFound('Sequence step');
  const lead = await db().lead.findFirstOrThrow({ where: { workspaceId, id: input.leadId }, select: { emailNormalized: true } });
  const enrollment = await db().sequenceEnrollment.findFirst({ where: { workspaceId, campaignId: id, leadId: input.leadId } });
  const enrolledMailbox = campaign.accounts.find(item => item.emailAccountId === enrollment?.emailAccountId);
  const defaultMailbox = enrolledMailbox && (!testTo || enrolledMailbox.emailAccount.status === 'CONNECTED')
    ? enrolledMailbox : campaign.accounts.find(item => item.emailAccount.status === 'CONNECTED');
  const accountId = input.emailAccountId ?? defaultMailbox?.emailAccountId;
  const account = campaign.accounts.some(item => item.emailAccountId === accountId)
    ? await db().emailAccount.findFirst({ where: { workspaceId, id: accountId } }) : null;
  if (!account || (testTo && account.status !== 'CONNECTED')) throw BadRequest('ACCOUNT_NOT_CONNECTED', 'Select a campaign mailbox.');
  const prepared = enrollment ? await db().outboundEmail.findFirst({
    where: { workspaceId, campaignId: id, enrollmentId: enrollment.id, stepId: step.id, emailAccountId: account.id,
      toAddress: lead.emailNormalized, bodyText: { not: null } }, orderBy: { createdAt: 'desc' },
  }) : null;
  const preview = prepared ? null : await previewForLead(workspaceId, id, input.leadId, input.stepOrder, account.id);
  if (testTo && preview?.missingVariables.length) throw BadRequest('UNRESOLVED_VARIABLES', `Missing variables: ${preview.missingVariables.join(', ')}`);
  if (testTo && preview?.contentProblem) throw BadRequest('EMPTY_EMAIL', preview.contentProblem);
  let body = prepared?.bodyText ?? preview?.body ?? '';
  for (const link of campaignLinks(body)) {
    if (!URL.canParse(link)) continue;
    const { pathname } = new URL(link);
    if (/\/(?:u|api\/v1\/public\/unsubscribe)\/(?:preview|[\w-]+\.[\w-]+)\/?$/.test(pathname)) {
      body = body.split(link).join(INSPECTION_UNSUBSCRIBE);
    } else if (/\/t\/(?:c|o)\/[\w.-]+\/?$/.test(pathname)) {
      body = body.split(link).join('https://example.invalid/outvexa-tracking');
    }
  }
  const settings = readSettings((await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } })).settings);
  const previous = enrollment && step.threadMode === 'REPLY_IN_THREAD' ? await db().outboundEmail.findMany({
    where: { workspaceId, enrollmentId: enrollment.id, status: 'SENT', step: { order: { lt: input.stepOrder } } },
    orderBy: { sentAt: 'asc' },
  }) : [];
  let subject = prepared?.subject ?? preview?.subject ?? '';
  if (!prepared && !subject && previous.length) {
    const first = previous[0].subject ?? '';
    subject = first.toLowerCase().startsWith('re:') ? first : `Re: ${first}`;
  }
  const base = 'https://example.invalid/outvexa-tracking';
  const redirects = settings.trackingEnabled && campaign.trackClicks
    ? new Map(campaignLinks(body).filter(url => url !== INSPECTION_UNSUBSCRIBE).map((url, index) => [url, `${base}/click/${index + 1}`])) : undefined;
  const message = campaignMessage({
    mailbox: account, to: testTo ?? lead.emailNormalized, text: body, subject: testTo ? `[TEST] ${subject}` : subject,
    messageId: testTo ? `<test-${randomUUID()}@${account.emailAddress.split('@')[1]}>`
      : prepared?.internetMessageId ?? '<outvexa-preview@example.invalid>',
    outboundId: testTo ? undefined : prepared?.id, unsubscribeUrl: INSPECTION_UNSUBSCRIBE, inertUnsubscribe: true, redirects,
    pixel: !testTo && settings.trackingEnabled && campaign.trackOpens ? `${base}/open.gif` : undefined,
    thread: testTo ? undefined : previous, test: !!testTo,
  });
  return { campaign, account, message, prepared: !!prepared, missingVariables: preview?.missingVariables ?? [] };
}

export async function inspectCampaignEmail(workspaceId: string, id: string, input: z.infer<typeof EmailInspectionSchema>) {
  const { message, prepared, missingVariables } = await inspectionMessage(workspaceId, id, input);
  return {
    prepared, missingVariables, subject: message.subject, from: message.from, to: message.to,
    replyTo: message.replyTo ?? null, text: message.text, html: message.html,
    mime: (await buildMime(message)).toString('utf8'),
  };
}

export const TestEmailSchema = EmailInspectionSchema.extend({ to: z.string().email() });

/** Operational view of one campaign: the latest scheduler evaluation, pipeline counts and mailbox sync health. */
export async function campaignDiagnostics(workspaceId: string, id: string, now = new Date()) {
  const c = await db().campaign.findFirst({
    where: { id, workspaceId },
    select: { id: true, workspaceId: true, status: true, timezone: true, scheduledStartAt: true, pauseReason: true, schedulerState: true,
      accounts: { select: { emailAccount: { select: { id: true, emailAddress: true, status: true, operatorPaused: true, lastSyncedAt: true, lastError: true, lastErrorAt: true } } } } },
  });
  if (!c) throw NotFound('Campaign');
  const [enrollments, outbound, retrying, lastAttempt, lastSent] = await Promise.all([
    db().sequenceEnrollment.groupBy({ by: ['status'], where: { workspaceId, campaignId: id }, _count: { _all: true } }),
    db().outboundEmail.groupBy({ by: ['status'], where: { workspaceId, campaignId: id }, _count: { _all: true } }),
    db().outboundEmail.count({ where: { workspaceId, campaignId: id, status: 'QUEUED', lastError: { startsWith: 'Temporary submission failure:' } } }),
    db().outboundEmail.aggregate({ where: { workspaceId, campaignId: id }, _max: { sendStartedAt: true } }),
    db().outboundEmail.aggregate({ where: { workspaceId, campaignId: id, status: 'SENT' }, _max: { sentAt: true } }),
  ]);
  const byStatus = <T extends string>(rows: Array<{ status: T; _count: { _all: number } }>) => Object.fromEntries(rows.map(r => [r.status, r._count._all])) as Partial<Record<T, number>>;
  let startJob: { id: string; state: string; runAt: string | null } | null = null;
  if (c.status === 'RUNNING' && c.scheduledStartAt && c.scheduledStartAt > now) {
    const jobId = campaignStartJobId(c);
    const job = await queue(QUEUES.scheduler).getJob(jobId).catch(() => undefined);
    startJob = { id: jobId, state: job ? await job.getState() : 'missing', runAt: job ? new Date(job.timestamp + (job.delay ?? 0)).toISOString() : null };
  }
  const state = stateOf(c);
  return {
    status: c.status, timezone: c.timezone, scheduledStartAt: c.scheduledStartAt, pauseReason: c.pauseReason,
    scheduler: { checkedAt: state.checkedAt ?? null, outcome: state.outcome ?? null, reason: state.reason ?? null, scanned: state.scanned ?? null, skipped: state.skipped ?? {}, startJob },
    enrollments: byStatus(enrollments),
    outbound: { ...byStatus(outbound), retrying },
    lastDispatchAttemptAt: lastAttempt._max.sendStartedAt, lastSentAt: lastSent._max.sentAt,
    mailboxes: c.accounts.map(({ emailAccount: m }) => ({ id: m.id, emailAddress: m.emailAddress, status: m.status, operatorPaused: m.operatorPaused, lastSyncedAt: m.lastSyncedAt, lastError: m.lastError, lastErrorAt: m.lastErrorAt })),
  };
}

export async function workspaceCampaignDeliveryEnabled(workspaceId: string) {
  const workspace = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } });
  const settings = readSettings(workspace.settings);
  return settings.automaticCampaignSending && !settings.emergencyPause;
}

export async function assertManualCampaignDelivery(workspaceId: string, campaign: { status: string; pauseReason: string | null }) {
  if (campaign.status === 'PREPARING' || (campaign.status === 'DRAFT' && campaign.pauseReason === 'AI preparation paused') || !await workspaceCampaignDeliveryEnabled(workspaceId)) {
    throw new AppError('CAMPAIGN_STATE', 'Campaign email sending is off.', 409);
  }
}

export async function sendTestEmail(workspaceId: string, id: string, input: z.infer<typeof TestEmailSchema>, actor: Actor) {
  blockBrowserE2eDelivery('campaign.test-send');
  const c = await getCampaign(workspaceId, id);
  await assertManualCampaignDelivery(workspaceId, c);
  const to = input.to.trim().toLowerCase();
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } });
  if (readSettings(ws.settings).campaignTestInbox !== to) {
    throw new AppError('FORBIDDEN', 'Use the designated campaign test inbox in workspace settings.', 403);
  }
  const { account, message } = await inspectionMessage(workspaceId, id, input, to);
  const auth = await getAuth(account.id);
  const prospect = await db().lead.findFirst({
    where: { workspaceId, OR: [{ emailNormalized: to }, { email: { equals: to, mode: 'insensitive' } }, { secondaryEmail: { equals: to, mode: 'insensitive' } }] },
    select: { id: true },
  });
  if (prospect) throw new AppError('FORBIDDEN', 'A prospect address cannot receive a campaign test.', 403);
  await adapters().email[account.provider].send(auth, message);
  await audit(workspaceId, actor, 'campaign.test_email_sent', { type: 'campaign', id }, { to, leadId: input.leadId, stepOrder: input.stepOrder, mailbox: account.emailAddress });
  return { sent: true, to, subject: message.subject };
}

/** Remember the latest Sent-folder copy failure on the mailbox (connection settings, never shown with secrets). */
async function recordSentCopyProblem(emailAccountId: string, error: string) {
  // Merge in place so a concurrent credential or readiness update is never overwritten.
  const value = JSON.stringify({ message: error.slice(0, 300), at: new Date().toISOString() });
  await db().$executeRaw`UPDATE "EmailAccount" SET "connectionConfig" = jsonb_set(COALESCE("connectionConfig", '{}'::jsonb), '{sentCopyError}', ${value}::jsonb) WHERE id = ${emailAccountId}::uuid`;
}
