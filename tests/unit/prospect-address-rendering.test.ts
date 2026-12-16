import { expect, it } from 'vitest';
import { simpleParser } from 'mailparser';
import { assessAddress } from '../../backend/src/services/prospect-address.js';
import { campaignMessage, campaignLinks, campaignHtml } from '../../backend/src/services/campaign-rendering.js';
import { buildMime } from '../../integrations/src/email/mime.js';

it('requires an explicit exact-address association and holds contradictory evidence', () => {
  const evidence = (quote: string) => [{ quote, url: 'https://fixture.example/contact', fetchedAt: '2026-12-15T00:00:00Z' }];
  const assess = (quote: string) => assessAddress('Ada', 'Lovelace', 'ada@example.test', evidence(quote));
  expect(assess('Ada Lovelace works here. Write to ada@example.test for enquiries').status).toBe('INSUFFICIENT_EVIDENCE');
  expect(assess('Ada Lovelace: ada+other@example.test').status).toBe('INSUFFICIENT_EVIDENCE');
  expect(assess('Ada Lovelace — Email: ADA@example.test')).toMatchObject({ status: 'VERIFIED', evidence: evidence('Ada Lovelace — Email: ADA@example.test') });
  expect(assess('Grace Hopper | ada@example.test').status).toBe('MISMATCH');
  expect(assess('Ada Lovelace: ada@example.test\nGrace Hopper: ada@example.test').status).toBe('NEEDS_REVIEW');
  expect(assessAddress('Ada', null, 'ada@example.test', evidence('Ada Lovelace: ada@example.test')).status).toBe('NEEDS_REVIEW');
});

it('composes multipart MIME with safe links, line breaks, and Unicode headers', async () => {
  const text = 'Hi Zoë <script>,\r\n\r\nVisit (https://example.test/a?q=1&b=2).\rRegards';
  expect(campaignLinks(text)).toEqual(['https://example.test/a?q=1&b=2']);
  const message = campaignMessage({
    mailbox: { emailAddress: 'sender@example.test', displayName: 'Zoë Example', replyTo: 'reply@example.test' },
    to: 'test@example.test', subject: 'Hello Zoë', text, messageId: '<fixture@example.test>',
    unsubscribeUrl: 'https://example.invalid/unsubscribe',
    thread: [{ internetMessageId: '<previous@example.test>', providerThreadId: null }],
  });
  const raw = await buildMime(message);
  const parsed = await simpleParser(raw);
  expect(raw.toString()).toContain('multipart/alternative');
  expect(parsed.subject).toBe(message.subject);
  expect(parsed.from?.value[0]).toEqual({ name: 'Zoë Example', address: 'sender@example.test' });
  expect(parsed.replyTo?.value[0]?.address).toBe('reply@example.test');
  expect(parsed.inReplyTo).toBe('<previous@example.test>');
  expect(parsed.text?.replace(/\r\n/g, '\n')).toContain('Hi Zoë <script>,\n\nVisit');
  expect(parsed.html).toContain('&lt;script&gt;,<br><br>');
  expect(parsed.html).toContain('href="https://example.test/a?q=1&amp;b=2"');
  expect(parsed.html).toContain('</a>).<br>Regards');
});

it('uses the same exact destinations for HTML anchors and click tracking', () => {
  const destinations = [
    'https://example.test/query?value=hello!',
    'https://example.test/wiki/History_(film)',
    'https://example.test/folder/a,b.c',
    'https://example.test/query?code=a,b.c&mode=full#section(2)',
    'https://example.test/literal.,!',
    'https://example.test/next',
  ];
  const paragraph = `See ${destinations[0]} then (${destinations[1]}), ${destinations[2]}, (${destinations[3]}). <${destinations[4]}> See ${destinations[5]}.`;
  expect(campaignLinks(paragraph)).toEqual(destinations);
  const redirects = new Map(destinations.map((url, index) => [url, `https://track.example.test/${index}`]));
  const tracked = campaignHtml(paragraph, redirects);
  expect(tracked).toContain('<a href="https://track.example.test/0">https://example.test/query?value=hello!</a>');
  expect(tracked).toContain('(<a href="https://track.example.test/1">https://example.test/wiki/History_(film)</a>),');
  expect(tracked).toContain('full#section(2)</a>).');
  expect(tracked).toContain('https://example.test/literal.,!</a>&gt;');
  expect(tracked).toContain('https://example.test/next</a>.');
  expect(campaignHtml(paragraph)).toContain('href="https://example.test/query?code=a,b.c&amp;mode=full#section(2)"');
  expect(campaignLinks("https://example.test/a!; https://example.test?q=hello) https://example.test/a#end! 'https://example.test/O'Reilly'"))
    .toEqual(['https://example.test/a!;', 'https://example.test?q=hello)', 'https://example.test/a#end!', "https://example.test/O'Reilly"]);
});
