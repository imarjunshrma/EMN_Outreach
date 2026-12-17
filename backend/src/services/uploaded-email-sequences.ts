import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import { db, Prisma } from '../core/db.js';
import { audit, type Actor } from '../core/audit.js';
import { AppError, BadRequest, NotFound } from '../core/errors.js';
import { isValidEmail, normalizeEmail } from './leads.js';
import { bodyContentProblem } from '../../../shared/src/template.js';
import { EMAIL_SEQUENCE_COLUMNS, suggestEmailSequenceMapping, type UploadedMessage } from '../../../shared/src/uploaded-email-sequences.js';

export const MappingSchema = z.partialRecord(z.enum(EMAIL_SEQUENCE_COLUMNS), z.number().int().min(0));

const UploadedCopySchema = z.object({
  subject: z.string().min(1).max(300),
  body: z.string().min(1).max(10000),
});
const UploadedMessageUpdateSchema = z.object({ leadId: z.uuid(), step: z.number().int().min(1).max(4), ...UploadedCopySchema.shape });
export const UpdateUploadedMessageSchema = z.object({ uploadId: z.uuid(), ...UploadedMessageUpdateSchema.shape });
export const UpdateUploadedMessagesSchema = z.object({
  uploadId: z.uuid(),
  updates: z.array(UploadedMessageUpdateSchema).min(1).max(50),
});

function validateUploadedCopy(copy: { subject: string; body: string }) {
  const invalidSubject = Array.from(copy.subject).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
  if (!copy.subject.trim() || !copy.body.trim() || invalidSubject || copy.body.includes('\0') ||
      /\{\{[^}]*\}\}/.test(`${copy.subject}\n${copy.body}`) || bodyContentProblem(copy.body)) {
    throw BadRequest('VALIDATION_FAILED', 'Provide finished email copy without invalid control characters or template variables.');
  }
}

/** Atomically edits only selected subject/body fields in the existing uploaded JSON source of truth. */
export async function updateCampaignUploadedMessages(workspaceId: string, campaignId: string, input: z.infer<typeof UpdateUploadedMessagesSchema>, actor: Actor) {
  const keys = input.updates.map(update => `${update.leadId}:${update.step}`);
  if (new Set(keys).size !== keys.length) throw BadRequest('VALIDATION_FAILED', 'A batch cannot contain the same lead and step more than once.');
  input.updates.forEach(validateUploadedCopy);
  return db().$transaction(async tx => {
    const campaign = await tx.campaign.findFirst({ where: { workspaceId, id: campaignId }, select: { id: true, emailSequenceUploadId: true, status: true } });
    if (!campaign) throw NotFound('Campaign');
    if (!campaign.emailSequenceUploadId || campaign.emailSequenceUploadId !== input.uploadId) throw NotFound('Campaign upload');
    const upload = await tx.emailSequenceUpload.findFirst({ where: { workspaceId, id: input.uploadId }, select: { id: true } });
    if (!upload) throw NotFound('Email sequence upload');

    const byLead = new Map<string, typeof input.updates>();
    for (const update of input.updates) byLead.set(update.leadId, [...(byLead.get(update.leadId) ?? []), update]);
    const updatedRecords: Array<{ leadId: string; step: number; subject: string; body: string }> = [];
    for (const [leadId, updates] of byLead) {
      const lead = await tx.lead.findFirst({ where: { workspaceId, id: leadId }, select: { id: true, emailNormalized: true } });
      if (!lead) throw NotFound('Lead');
      const row = await tx.uploadedEmailSequence.findUnique({ where: { uploadId_leadId: { uploadId: input.uploadId, leadId } } });
      if (!row || row.workspaceId !== workspaceId || row.email !== lead.emailNormalized) throw NotFound('Uploaded sequence for lead');
      if (!Array.isArray(row.messages)) throw new AppError('VALIDATION_FAILED', 'Stored uploaded messages are invalid.', 400);
      const original = row.messages as unknown as Array<Record<string, unknown>>;
      const messages = [...original];
      for (const update of updates) {
        const index = update.step - 1;
        const existing = messages[index];
        if (!existing || typeof existing !== 'object' || Array.isArray(existing) || typeof existing.subject !== 'string' || typeof existing.body !== 'string') {
          throw BadRequest('VALIDATION_FAILED', `Lead ${leadId} has no valid message for step ${update.step}.`);
        }
        messages[index] = { ...existing, subject: update.subject, body: update.body };
        updatedRecords.push({ leadId, step: update.step, subject: update.subject, body: update.body });
      }
      const changed = await tx.uploadedEmailSequence.updateMany({
        where: { workspaceId, uploadId: input.uploadId, leadId, messages: { equals: row.messages as Prisma.InputJsonValue } },
        data: { messages: messages as Prisma.InputJsonValue },
      });
      if (!changed.count) throw new AppError('CONFLICT', `Uploaded messages for lead ${leadId} changed concurrently. No batch updates were saved.`, 409);
      await audit(workspaceId, actor, 'uploaded_email_sequence.messages_updated', { type: 'campaign', id: campaignId }, {
        uploadId: input.uploadId, leadId,
        changes: updates.map(update => ({ step: update.step, before: original[update.step - 1], after: messages[update.step - 1] })),
      }, tx);
    }
    return { campaignId, uploadId: input.uploadId, campaignStatus: campaign.status, requested: input.updates.length, updated: updatedRecords.length, records: updatedRecords };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).catch(error => {
    if ((error as { code?: string }).code === 'P2034') throw new AppError('CONFLICT', 'Uploaded messages changed concurrently. No batch updates were saved.', 409);
    throw error;
  });
}

export function readSheet(buffer: Buffer) {
  try {
    const utf16 = buffer[0] === 0xff && buffer[1] === 0xfe ? 'utf-16le'
      : buffer[0] === 0xfe && buffer[1] === 0xff ? 'utf-16be' : 'utf-8';
    const source = new TextDecoder(utf16, { fatal: true }).decode(buffer);
    const [headers, ...rows] = parse(source, { bom: true, skip_empty_lines: true, relax_column_count: true, to: 10002 }) as string[][];
    if (!headers || !rows.length || rows.length > 10000 || headers.length > 200) throw Error();
    return { headers, rows };
  } catch {
    throw BadRequest('VALIDATION_FAILED', 'Provide a UTF-8 or UTF-16 CSV with headers and 1–10,000 rows and up to 200 columns.');
  }
}

type Mapping = z.infer<typeof MappingSchema>;

export function sheetPreview(buffer: Buffer) {
  const { headers, rows } = readSheet(buffer);
  return { headers, sampleRows: rows.slice(0, 3), suggestedMapping: suggestEmailSequenceMapping(headers) };
}

export async function importSheet(workspaceId: string, file: { originalname: string; buffer: Buffer }, mapping: Mapping, actor: Actor) {
  const { headers, rows } = readSheet(file.buffer);
  const indices = Object.values(mapping);
  if (EMAIL_SEQUENCE_COLUMNS.slice(0, 4).some(field => mapping[field] === undefined) ||
      indices.some(index => index >= headers.length) || new Set(indices).size !== indices.length) {
    throw BadRequest('VALIDATION_FAILED', 'Map Lead ID, email, initial subject and initial body to distinct columns.');
  }
  const ids = new Map<string, number>();
  const emails = new Map<string, number>();
  const normalized = rows.map(row => {
    const leadId = (row[mapping.lead_id!] ?? '').trim().toLowerCase();
    const email = normalizeEmail(row[mapping.email!] ?? '');
    if (leadId) ids.set(leadId, (ids.get(leadId) ?? 0) + 1);
    if (email) emails.set(email, (emails.get(email) ?? 0) + 1);
    return { leadId, email, row };
  });
  const validIds = [...ids.keys()].filter(id => z.uuid().safeParse(id).success);
  const leads = new Map((await db().lead.findMany({
    where: { workspaceId, id: { in: validIds } }, select: { id: true, emailNormalized: true },
  })).map(lead => [lead.id, lead.emailNormalized]));
  const summary = { total: rows.length, matched: 0, invalid: 0, unknown: 0, duplicates: 0, incompleteInitial: 0, followups: [0, 0, 0, 0] };
  const errors: { row: number; problems: string[] }[] = [];
  const sequences: Array<{ leadId: string; email: string; messages: UploadedMessage[] }> = [];
  normalized.forEach(({ leadId, email, row }, index) => {
    const problems: string[] = [];
    if (!leads.has(leadId)) { summary.unknown++; problems.push('Unknown or invalid Lead ID'); }
    else if (leads.get(leadId) !== email) problems.push('Email differs from the lead’s current email. Update the lead separately and re-upload.');
    if (!isValidEmail(email)) problems.push('Invalid email address');
    if ((ids.get(leadId) ?? 0) > 1 || (emails.get(email) ?? 0) > 1) { summary.duplicates++; problems.push('Duplicate Lead ID or recipient email'); }
    const messages: UploadedMessage[] = [];
    let gap = false;
    for (let step = 0; step < 4; step++) {
      const columns = EMAIL_SEQUENCE_COLUMNS.slice(2 + step * 2, 4 + step * 2);
      const [subject, body] = columns.map(field => (row[mapping[field] ?? -1] ?? '').replace(/\r\n?/g, '\n'));
      if (!subject.trim() || !body.trim()) {
        if (step === 0) { summary.incompleteInitial++; problems.push('Initial subject and body are required'); }
        else if (subject.trim() || body.trim()) problems.push(`Follow-up ${step} needs both a subject and a body`);
        gap = true;
        continue;
      }
      if (gap) problems.push(`Step ${step + 1} follows a missing step`);
      const invalidSubject = Array.from(subject).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
      if (subject.length > 300 || body.length > 10000 || invalidSubject || body.includes('\0')) {
        problems.push(`Step ${step + 1} exceeds content limits or contains invalid control characters`);
      }
      if (/\{\{[^}]*\}\}/.test(`${subject}\n${body}`) || bodyContentProblem(body)) {
        problems.push(`Step ${step + 1} must contain finished email copy without template variables`);
      }
      messages.push({ subject, body });
    }
    if (problems.length) { errors.push({ row: index + 2, problems }); summary.invalid++; return; }
    summary.matched++;
    summary.followups[messages.length - 1]++;
    sequences.push({ leadId, email, messages });
  });
  const upload = await db().$transaction(async tx => {
    const saved = await tx.emailSequenceUpload.create({ data: { workspaceId, fileName: file.originalname.slice(0, 200), summary, errors } });
    for (let start = 0; start < sequences.length; start += 500) {
      await tx.uploadedEmailSequence.createMany({ data: sequences.slice(start, start + 500).map(row => ({
        ...row, uploadId: saved.id, workspaceId, messages: row.messages as Prisma.InputJsonValue,
      })) });
    }
    return saved;
  });
  await audit(workspaceId, actor, 'email_sequence.uploaded', { type: 'email_sequence_upload', id: upload.id }, { matched: summary.matched });
  return upload;
}

export function listUploads(workspaceId: string) {
  return db().emailSequenceUpload.findMany({ where: { workspaceId, summary: { path: ['total'], gt: 0 } }, orderBy: { createdAt: 'desc' }, take: 100,
    select: { id: true, fileName: true, summary: true, createdAt: true, _count: { select: { sequences: true } } } });
}

export async function campaignSheet(workspaceId: string, campaignId: string, page: number, pageSize: number, leadId?: string) {
  const campaign = await db().campaign.findFirst({ where: { workspaceId, id: campaignId }, select: { emailSequenceUploadId: true } });
  if (!campaign?.emailSequenceUploadId) throw NotFound('Campaign email sheet');
  const where = { workspaceId, uploadId: campaign.emailSequenceUploadId, lead: { workspaceId }, ...(leadId ? { leadId } : {}) };
  const [items, total] = await Promise.all([
    db().uploadedEmailSequence.findMany({ where, orderBy: [{ email: 'asc' }, { leadId: 'asc' }], skip: (page - 1) * pageSize, take: pageSize,
      select: { leadId: true, email: true, ...(leadId ? { messages: true } : {}), lead: { select: { firstName: true, lastName: true, emailNormalized: true } } } }),
    db().uploadedEmailSequence.count({ where }),
  ]);
  return { items, total };
}

export async function uploadedMessages(workspaceId: string, uploadId: string, leadId: string, email: string) {
  const row = await db().uploadedEmailSequence.findFirst({ where: { workspaceId, uploadId, leadId, email, lead: { workspaceId, emailNormalized: email } }, select: { messages: true } });
  return (row?.messages as UploadedMessage[] | undefined) ?? [];
}

export async function matchingUploadedLeadIds(workspaceId: string, uploadId: string) {
  const rows = await db().$queryRaw<Array<{ leadId: string }>>`
    SELECT s."leadId" FROM "UploadedEmailSequence" s
    JOIN "Lead" l ON l.id = s."leadId" AND l."workspaceId" = s."workspaceId" AND l."emailNormalized" = s.email
    WHERE s."workspaceId" = ${workspaceId}::uuid AND s."uploadId" = ${uploadId}::uuid
  `;
  return rows.map(row => row.leadId);
}
