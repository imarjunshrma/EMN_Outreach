import { httpJson, ProviderError, type FetchLike } from '../http.js';
import type { AiProviderAdapter, StructuredRequest, StructuredResponse, WebSource } from './types.js';
import { withPromptCompatibility } from './prompt-compat.js';

// Anthropic Messages API. Structured output is obtained by forcing a single tool whose
// input_schema is the task's JSON schema; the tool input is the structured result.
// Requires live verification with a real API key.

type AnthropicBlock = {
  type: string; name?: string; input?: unknown; text?: string;
  content?: unknown;
  citations?: Array<{ type?: string; url?: string; title?: string; cited_text?: string }>;
};
interface AnthropicResponse {
  content: AnthropicBlock[];
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; server_tool_use?: { web_search_requests?: number } };
  stop_reason?: string;
}

/** Web search tool version that searches directly (no code execution), supported on current models. */
export const ANTHROPIC_WEB_SEARCH_TOOL = 'web_search_20250305';
interface AnthropicModelsResponse { data?: Array<{ id?: string }>; has_more?: boolean; last_id?: string | null }

export class AnthropicAdapter implements AiProviderAdapter {
  readonly name = 'ANTHROPIC' as const;
  constructor(private readonly fetchImpl?: FetchLike, private readonly baseUrl = 'https://api.anthropic.com') {}

  async listModels(apiKey: string): Promise<string[]> {
    const res = await httpJson<AnthropicModelsResponse>(`${this.baseUrl}/v1/models?limit=100`, { headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } }, { provider: 'anthropic', fetchImpl: this.fetchImpl, timeoutMs: 20_000, retries: 0 });
    return [...new Set((res.data ?? []).map((m) => m.id).filter((id): id is string => !!id))].sort();
  }

  async generateStructured(apiKey: string, req: StructuredRequest): Promise<StructuredResponse> {
    if (req.webSearch) return this.generateWithWebSearch(apiKey, req, req.webSearch.maxSearches);
    const started = Date.now();
    let generationMode: StructuredResponse['generationMode'] = 'structured';
    const res = await withPromptCompatibility({
      provider: 'ANTHROPIC', model: req.model, endpoint: this.baseUrl, system: req.system, user: req.user,
      send: (prompt) => {
        generationMode = prompt.generationMode;
        return httpJson<AnthropicResponse>(
        `${this.baseUrl}/v1/messages`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            model: req.model,
            max_tokens: req.maxOutputTokens,
            ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
            ...(prompt.system !== null ? { system: [{ type: 'text', text: prompt.system, cache_control: { type: 'ephemeral' } }] } : {}),
            messages: [{ role: 'user', content: prompt.structuredOutput ? prompt.user : `${prompt.user}\n\nReturn JSON matching this schema:\n${JSON.stringify(req.jsonSchema)}` }],
            ...(prompt.structuredOutput ? {
              tools: [{ name: req.schemaName, description: 'Return the structured result.', input_schema: req.jsonSchema }],
              tool_choice: { type: 'tool', name: req.schemaName },
            } : {}),
          }),
        },
        { provider: 'anthropic', fetchImpl: this.fetchImpl, timeoutMs: 90_000, retries: 2 },
        );
      },
    });
    if (res.stop_reason === 'max_tokens') throw new ProviderError('anthropic', 'Claude stopped at its output token limit (max_tokens).', undefined, false, undefined, 'AI_OUTPUT_LIMIT');
    const tool = res.content?.find((c) => c.type === 'tool_use');
    let data: unknown;
    if (tool) data = tool.input;
    else {
      const text = res.content?.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
      if (!text) throw new ProviderError('anthropic', `no structured or text output in response (stop_reason=${res.stop_reason})`);
      try { data = JSON.parse(text); } catch { throw new ProviderError('anthropic', 'output was not valid JSON'); }
    }
    return {
      data,
      usage: {
        inputTokens: res.usage?.input_tokens ?? 0,
        outputTokens: res.usage?.output_tokens ?? 0,
        cachedTokens: res.usage?.cache_read_input_tokens ?? 0,
      },
      latencyMs: Date.now() - started,
      generationMode,
    };
  }

  /**
   * Research with the hosted web search tool, then return the result through the structured-output tool.
   * The API runs searches server-side; a long turn can pause (`pause_turn`) and is resumed unchanged.
   * If the model ends its turn without the result tool, one follow-up forces the result tool.
   */
  private async generateWithWebSearch(apiKey: string, req: StructuredRequest, maxSearches: number): Promise<StructuredResponse> {
    const started = Date.now();
    const tools = [
      { type: ANTHROPIC_WEB_SEARCH_TOOL, name: 'web_search', max_uses: Math.max(1, Math.min(20, maxSearches)) },
      { name: req.schemaName, description: 'Return the final structured result once research is complete.', input_schema: req.jsonSchema },
    ];
    const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [{ role: 'user', content: `${req.user}\n\nWhen research is complete, call the ${req.schemaName} tool exactly once with the result.` }];
    const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
    const sources: WebSource[] = [];
    let searches = 0;
    let forced = false;
    for (let round = 0; round < 6; round++) {
      const res = await httpJson<AnthropicResponse>(`${this.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: req.model, max_tokens: req.maxOutputTokens,
          ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
          system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
          messages, tools,
          tool_choice: forced ? { type: 'tool', name: req.schemaName } : { type: 'auto' },
        }),
      }, { provider: 'anthropic', fetchImpl: this.fetchImpl, timeoutMs: 180_000, retries: 1 });
      usage.inputTokens += res.usage?.input_tokens ?? 0;
      usage.outputTokens += res.usage?.output_tokens ?? 0;
      usage.cachedTokens += res.usage?.cache_read_input_tokens ?? 0;
      searches += res.usage?.server_tool_use?.web_search_requests ?? 0;
      sources.push(...anthropicWebSources(res.content ?? []));
      const result = res.content?.find((block) => block.type === 'tool_use' && block.name === req.schemaName);
      if (result) return { data: result.input, usage, latencyMs: Date.now() - started, generationMode: 'structured', web: { searches, sources: dedupeSources(sources) } };
      if (res.stop_reason === 'max_tokens') throw new ProviderError('anthropic', 'Claude stopped at its output token limit (max_tokens).', undefined, false, undefined, 'AI_OUTPUT_LIMIT');
      messages.push({ role: 'assistant', content: res.content ?? [] });
      if (res.stop_reason === 'pause_turn') continue;
      if (forced) break;
      forced = true;
      messages.push({ role: 'user', content: `Research is complete. Call the ${req.schemaName} tool now with the result.` });
    }
    throw new ProviderError('anthropic', 'Claude did not return the structured research result.', undefined, false, undefined, 'AI_OUTPUT_INVALID');
  }

  async testConnection(apiKey: string, model: string) {
    try {
      await httpJson(
        `${this.baseUrl}/v1/messages`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({ model, max_tokens: 5, messages: [{ role: 'user', content: 'ping' }] }),
        },
        { provider: 'anthropic', fetchImpl: this.fetchImpl, timeoutMs: 20_000, retries: 0 },
      );
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  }
}

/** Sources from web search result blocks and citation excerpts (provider-returned text only). */
export function anthropicWebSources(content: AnthropicBlock[]): WebSource[] {
  const out: WebSource[] = [];
  for (const block of content) {
    if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      for (const r of block.content as Array<{ type?: string; url?: string; title?: string }>) {
        if (r.type === 'web_search_result' && r.url) out.push({ url: r.url, title: r.title ?? null, text: null });
      }
    }
    for (const c of block.citations ?? []) if (c.url) out.push({ url: c.url, title: c.title ?? null, text: c.cited_text ?? null });
  }
  return out;
}

export function dedupeSources(sources: WebSource[]): WebSource[] {
  const byUrl = new Map<string, WebSource>();
  for (const s of sources) {
    const prev = byUrl.get(s.url);
    if (!prev) byUrl.set(s.url, { ...s });
    else {
      prev.title ??= s.title ?? null;
      if (s.text && !(prev.text ?? '').includes(s.text)) prev.text = [prev.text, s.text].filter(Boolean).join('\n');
    }
  }
  return [...byUrl.values()];
}
