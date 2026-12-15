import { OUTBOUND_HEADER, type OutgoingMessage } from '../../../integrations/src/email/types.js';

export const normalizeCampaignText = (text: string) => text.replace(/\r\n?/g, '\n');

export function finishCampaignBody(body: string, signature: string | null | undefined, footer: string) {
  return normalizeCampaignText(body + (signature ? `\n\n${signature}` : '') + footer);
}

const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const urlPattern = /https?:\/\/[^\s<>"]+/gi;

function* campaignUrlSpans(text: string) {
  for (const match of text.matchAll(urlPattern)) {
    const raw = match[0];
    const start = match.index;
    const before = text[start - 1];
    let url = raw;
    const closingQuote = before === "'" ? url.match(/'[.,!?;:]*$/) : null;
    if (closingQuote) url = url.slice(0, closingQuote.index);
    const explicit = (before === '<' && text[start + raw.length] === '>')
      || (before === '"' && text[start + raw.length] === '"') || url !== raw;
    if (!explicit) {
      // Bare query and fragment punctuation is ambiguous. Keep it unless a delimiter identifies the boundary.
      const prose = url.match(/([)\]])[.,!?;:]*$/);
      if (prose) {
        const close = prose[1];
        const open = close === ')' ? '(' : '[';
        const candidate = url.slice(0, prose.index! + 1);
        if (before === open && candidate.split(close).length > candidate.split(open).length) {
          url = candidate.slice(0, -1);
        }
      }
      if (!/[?#]/.test(url)) url = url.replace(/[.,]+$/, '');
    }
    if (!URL.canParse(url)) continue;
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) yield { url, start, end: start + url.length };
  }
}

export function campaignLinks(text: string) {
  return [...new Set([...campaignUrlSpans(text)].map(span => span.url))];
}

export function campaignHtml(text: string, redirects: ReadonlyMap<string, string> = new Map(), pixel?: string) {
  const normalized = normalizeCampaignText(text);
  let html = '';
  let start = 0;
  for (const span of campaignUrlSpans(normalized)) {
    html += escape(normalized.slice(start, span.start));
    html += `<a href="${escape(redirects.get(span.url) ?? span.url)}">${escape(span.url)}</a>`;
    start = span.end;
  }
  html += escape(normalized.slice(start));
  return `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${html.replace(/\n/g, '<br>')}</div>`
    + (pixel ? `<img src="${escape(pixel)}" width="1" height="1" alt="" style="display:none">` : '');
}

type Mailbox = { emailAddress: string; displayName: string | null; replyTo: string | null };
type ThreadMessage = { internetMessageId: string; providerThreadId: string | null };

export function campaignMessage(input: {
  mailbox: Mailbox; to: string; subject: string; text: string; messageId: string;
  outboundId?: string; unsubscribeUrl: string; thread?: ThreadMessage[];
  redirects?: ReadonlyMap<string, string>; pixel?: string; test?: boolean; inertUnsubscribe?: boolean;
}): OutgoingMessage {
  const { mailbox, thread } = input;
  const last = thread?.at(-1);
  const text = normalizeCampaignText(input.text);
  return {
    from: { address: mailbox.emailAddress, name: mailbox.displayName ?? undefined },
    to: input.to,
    replyTo: mailbox.replyTo ?? undefined,
    subject: input.subject,
    text,
    html: campaignHtml(text, input.redirects, input.pixel),
    messageId: input.messageId,
    inReplyTo: last?.internetMessageId,
    references: thread?.length ? thread.map(item => item.internetMessageId) : undefined,
    threadId: last?.providerThreadId ?? undefined,
    headers: {
      ...(input.outboundId ? { [OUTBOUND_HEADER]: input.outboundId } : {}),
      ...(input.test ? { 'X-EMN-Test': '1' } : {}),
      'List-Unsubscribe': input.inertUnsubscribe ? `<${input.unsubscribeUrl}>` : `<${input.unsubscribeUrl}>, <mailto:${mailbox.emailAddress}?subject=unsubscribe>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}
