import { describe, expect, it, vi } from 'vitest';
import { AnthropicAdapter, anthropicWebSources } from '../../integrations/src/ai/anthropic.js';
import { OpenAiAdapter, openAiWebSources } from '../../integrations/src/ai/openai.js';
import { collectToolTraffic } from '../../integrations/src/ai/subscription/claude-agent.js';
import { assessPreparationEvidence } from '../../shared/src/autonomous-evidence.js';
import { firstPartyContentTitle, groundFinding, mentionsProspect, prospectIdentifiers, sameSource } from '../../backend/src/services/web-research.js';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const schema = { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] };
const request = { model: 'claude-haiku-5-5', system: 'Research.', user: 'Prospect: Basecamp', jsonSchema: schema, schemaName: 'web_research', maxOutputTokens: 2000 };

describe('Claude API hosted web search', () => {
  it('searches, resumes a paused turn, forces the result tool once, and reports sources and searches', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const replies = [
      { stop_reason: 'pause_turn', usage: { input_tokens: 100, output_tokens: 10, server_tool_use: { web_search_requests: 2 } }, content: [
        { type: 'server_tool_use', id: 'srv1', name: 'web_search', input: { query: 'basecamp news' } },
        { type: 'web_search_tool_result', tool_use_id: 'srv1', content: [{ type: 'web_search_result', url: 'https://basecamp.example/news', title: 'News' }] },
      ] },
      { stop_reason: 'end_turn', usage: { input_tokens: 200, output_tokens: 20, server_tool_use: { web_search_requests: 1 } }, content: [
        { type: 'text', text: 'Basecamp 5 shipped.', citations: [{ type: 'web_search_result_location', url: 'https://basecamp.example/news', title: 'News', cited_text: 'Basecamp 5 is here.' }] },
      ] },
      { stop_reason: 'tool_use', usage: { input_tokens: 50, output_tokens: 30 }, content: [{ type: 'tool_use', name: 'web_research', input: { summary: 'done' } }] },
    ];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return json(replies.shift()); });
    const res = await new AnthropicAdapter(fetchImpl as never).generateStructured('k', { ...request, webSearch: { maxSearches: 5 } });
    expect(res.data).toEqual({ summary: 'done' });
    expect(res.web).toEqual({ searches: 3, sources: [{ url: 'https://basecamp.example/news', title: 'News', text: 'Basecamp 5 is here.' }] });
    expect(res.usage).toEqual({ inputTokens: 350, outputTokens: 60, cachedTokens: 0 });
    expect(bodies[0].tools).toEqual([{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }, expect.objectContaining({ name: 'web_research' })]);
    expect(bodies[0].tool_choice).toEqual({ type: 'auto' });
    expect(bodies[2].tool_choice).toEqual({ type: 'tool', name: 'web_research' });
  });

  it('keeps the existing forced-tool request when web search is not asked for', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).tools).toEqual([expect.objectContaining({ name: 'web_research' })]);
      return json({ stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'web_research', input: { summary: 'x' } }] });
    });
    const res = await new AnthropicAdapter(fetchImpl as never).generateStructured('k', request);
    expect(res.web).toBeUndefined();
  });

  it('reads search results and citation excerpts only from provider blocks', () => {
    expect(anthropicWebSources([{ type: 'text', text: 'no citations' }])).toEqual([]);
  });
});

describe('OpenAI hosted web search', () => {
  it('adds the web_search tool, requests sources, and parses calls and citations', async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return json({ status: 'completed', output: [
        { type: 'web_search_call', action: { type: 'search', query: 'kit launch', sources: [{ type: 'url', url: 'https://kit.example/blog' }] } },
        { type: 'message', content: [{ type: 'output_text', text: '{"summary":"ok"}', annotations: [{ type: 'url_citation', url: 'https://kit.example/blog', title: 'Kit blog' }] }] },
      ] });
    });
    const res = await new OpenAiAdapter(fetchImpl as never).generateStructured('k', { ...request, model: 'gpt-6-luna', webSearch: { maxSearches: 4 } });
    expect(body.tools).toEqual([{ type: 'web_search' }]);
    expect(body.include).toEqual(['web_search_call.action.sources']);
    expect(res.data).toEqual({ summary: 'ok' });
    expect(res.web).toEqual({ searches: 1, sources: [{ url: 'https://kit.example/blog', title: 'Kit blog', text: null }] });
    expect(openAiWebSources([{ type: 'web_search_call', action: { type: 'open_page' } }]).searches).toBe(0);
  });
});

describe('Claude subscription web tool traffic', () => {
  it('ties fetched page text to its URL and search text to the URLs it lists', () => {
    const web = { searches: 0, sources: [] as Array<{ url: string; text?: string | null }> };
    collectToolTraffic({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 't1', name: 'WebFetch', input: { url: 'https://infoq.example/qcon' } },
      { type: 'tool_use', id: 't2', name: 'WebSearch', input: { query: 'qcon' } },
    ] } }, web);
    collectToolTraffic({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Registration is open for QCon London.' }] },
      { type: 'tool_result', tool_use_id: 't2', content: 'Results: https://infoq.example/a https://infoq.example/b' },
    ] } }, web);
    expect(web.searches).toBe(2);
    expect(web.sources).toEqual([
      { url: 'https://infoq.example/qcon', title: null, text: 'Registration is open for QCon London.' },
      { url: 'https://infoq.example/a', title: null, text: 'Results: https://infoq.example/a https://infoq.example/b' },
      { url: 'https://infoq.example/b', title: null, text: 'Results: https://infoq.example/a https://infoq.example/b' },
    ]);
  });
});

describe('grounding web research findings', () => {
  const ids = prospectIdentifiers({ companyName: 'Basecamp', website: 'https://basecamp.example', email: 'jason@basecamp.example', firstName: 'Jason', lastName: 'Fried' });
  const finding = { category: 'signal' as const, text: 'Basecamp released version 5.', quote: 'Basecamp 5 is here with AI agents.', url: 'https://basecamp.example/news#top', sourceTitle: 'News', publishedAt: null };
  const page = (text: string, status = 200) => async (url: string) => ({ url, title: 'News', text, status });

  it('identifies the prospect by company, domain and full name, ignoring free mail domains', () => {
    expect(ids).toEqual(expect.arrayContaining(['basecamp', 'basecamp.example', 'jason fried']));
    expect(prospectIdentifiers({ companyName: 'X', email: 'a@gmail.com' })).toEqual([]);
    expect(mentionsProspect(ids, 'https://instagram.com/basecamphq')).toBe(true);
    expect(mentionsProspect(ids, 'A different company launched something.')).toBe(false);
    expect(sameSource('https://www.basecamp.example/news/', 'https://basecamp.example/news?ref=x')).toBe(true);
  });

  it('uses only independently returned first-party titles when the page body cannot be checked', () => {
    const content = { ...finding, category: 'content' as const, sourceTitle: 'Invented title from the model' };
    const candidate = { url: finding.url, title: 'A conversation about running small teams' };
    expect(firstPartyContentTitle(content, [], 'https://basecamp.example')).toBeNull();
    expect(firstPartyContentTitle(content, [candidate], 'https://basecamp.example')).toEqual(candidate);
    expect(firstPartyContentTitle(content, [candidate], 'https://other.example')).toBeNull();
    expect(firstPartyContentTitle(finding, [candidate], 'https://basecamp.example')).toBeNull();
  });

  it('keeps a quote found on the page the platform fetched', async () => {
    const decision = await groundFinding(finding, [], ids, page('Updates. Basecamp 5 is here with AI agents. Try it.'));
    expect(decision).toMatchObject({ keep: true, verification: 'PAGE', url: 'https://basecamp.example/news' });
  });

  it('keeps a social-profile quote only when the provider returned that text for the same URL', async () => {
    const social = { ...finding, url: 'https://www.instagram.com/basecamphq/', quote: 'New episode of our weekly show is live now' };
    const fetchPage = vi.fn(page(''));
    expect(await groundFinding(social, [], ids, fetchPage)).toMatchObject({ keep: false });
    expect(fetchPage).not.toHaveBeenCalled();
    const sources = [{ url: 'https://instagram.com/basecamphq', text: 'Basecamp (@basecamphq) · New episode of our weekly show is live now.' }];
    expect(await groundFinding(social, sources, ids, fetchPage)).toMatchObject({ keep: true, verification: 'PROVIDER_EXCERPT' });
  });

  it('drops invented quotes, other organizations and unverifiable URLs', async () => {
    expect(await groundFinding(finding, [], ids, page('Basecamp pricing and plans.'))).toEqual({ keep: false, reason: 'quote not found on the page or in the search results' });
    const other = { ...finding, url: 'https://news.example/acme', quote: 'Acme 5 is here with AI agents today.' };
    expect(await groundFinding(other, [], ids, page('Acme 5 is here with AI agents today.'))).toEqual({ keep: false, reason: 'page is not about this prospect' });
    expect(await groundFinding({ ...finding, url: 'ftp://basecamp.example/x' }, [], ids, page(''))).toMatchObject({ keep: false, reason: 'unsupported URL' });
    expect(await groundFinding({ ...finding, quote: 'short' }, [], ids, page('short'))).toMatchObject({ keep: false });
  });

  it('treats a web-verified third-party observation as eligible evidence, and nothing else', () => {
    const claim = { status: 'NEEDS_REVIEW', confidence: 0.85, quote: 'Registration is open for QCon London.', evidence: { sourceType: 'SEARCH_RESULT', url: 'https://news.example/qcon', content: 'Registration is open for QCon London. More soon.' } };
    expect(assessPreparationEvidence(claim, 'https://infoq.example/')).toBe('UNCERTAIN');
    expect(assessPreparationEvidence(claim, 'https://infoq.example/', true)).toBe('STRONGLY_SUPPORTED_OBSERVATION');
    expect(assessPreparationEvidence({ ...claim, evidence: { ...claim.evidence, content: 'Other text.' } }, 'https://infoq.example/', true)).toBe('UNCERTAIN');
    expect(assessPreparationEvidence({ ...claim, status: 'REJECTED' }, 'https://infoq.example/', true)).toBe('UNSUPPORTED');
  });
});
