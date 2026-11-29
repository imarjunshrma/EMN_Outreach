import { httpJson, ProviderError, type FetchLike } from '../http.js';
import type { AiProviderAdapter, AiUsage, StructuredRequest, StructuredResponse, WebSource } from './types.js';
import { withPromptCompatibility } from './prompt-compat.js';

// OpenAI Responses API with strict JSON-schema structured output.
// Requires live verification with a real API key.

interface OpenAiResponse {
  id?: string;
  model?: string;
  output_text?: string;
  output?: Array<{ type: string; content?: Array<{ type: string; text?: string; annotations?: Array<{ type?: string; url?: string; title?: string }> }>;
    action?: { type?: string; query?: string; sources?: Array<{ type?: string; url?: string }> } }>;
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number }; output_tokens_details?: { reasoning_tokens?: number } };
  status?: string;
  incomplete_details?: { reason?: string } | null;
}
interface OpenAiModelsResponse { data?: Array<{ id?: string }> }

/** Strict JSON Schema mode requires every object property to be required and objects to be closed. */
export function toStrictSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toStrictSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const s = { ...(schema as Record<string, unknown>) };
  delete s.$schema;
  if (s.type === 'object' && s.properties && typeof s.properties === 'object') {
    const props = s.properties as Record<string, unknown>;
    s.properties = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, toStrictSchema(v)]));
    s.required = Object.keys(props);
    s.additionalProperties = false;
  }
  for (const key of ['items', 'anyOf', 'oneOf', 'allOf']) if (key in s) s[key] = toStrictSchema(s[key]);
  delete s.default;
  return s;
}

export class OpenAiIncompleteError extends ProviderError {
  constructor(
    message: string, code: string,
    public readonly diagnostics: { responseId?: string; responseModel?: string; finishReason?: string;
      maxOutputTokens: number; reasoningTokens?: number; partialOutput?: string; usage?: AiUsage; latencyMs: number },
  ) {
    super('openai', message, undefined, false, undefined, code);
  }
}

export class OpenAiAdapter implements AiProviderAdapter {
  readonly name = 'OPENAI' as const;
  constructor(private readonly fetchImpl?: FetchLike, private readonly baseUrl = 'https://api.openai.com') {}

  async listModels(apiKey: string): Promise<string[]> {
    const res = await httpJson<OpenAiModelsResponse>(`${this.baseUrl}/v1/models`, { headers: { authorization: `Bearer ${apiKey}` } }, { provider: 'openai', fetchImpl: this.fetchImpl, timeoutMs: 20_000, retries: 0 });
    return [...new Set((res.data ?? []).map((m) => m.id).filter((id): id is string => !!id))].sort();
  }

  async generateStructured(apiKey: string, req: StructuredRequest): Promise<StructuredResponse> {
    const started = Date.now();
    let generationMode: StructuredResponse['generationMode'] = 'structured';
    const res = await withPromptCompatibility({
      provider: 'OPENAI', model: req.model, endpoint: this.baseUrl, system: `${req.system}\n\nReturn JSON matching this schema:\n${JSON.stringify(req.jsonSchema)}`, user: req.user,
      send: (prompt) => {
        generationMode = prompt.generationMode;
        return httpJson<OpenAiResponse>(
        `${this.baseUrl}/v1/responses`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model: req.model,
            max_output_tokens: req.maxOutputTokens,
            ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
            input: prompt.system !== null
              ? [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }]
              : [{ role: 'user', content: prompt.user }],
            text: { format: prompt.structuredOutput
              ? { type: 'json_schema', name: req.schemaName, strict: true, schema: toStrictSchema(req.jsonSchema) }
              : { type: 'json_object' } },
            ...(req.webSearch ? { tools: [{ type: 'web_search' }], tool_choice: 'auto', include: ['web_search_call.action.sources'] } : {}),
          }),
        },
        { provider: 'openai', fetchImpl: this.fetchImpl, timeoutMs: req.webSearch ? 240_000 : 90_000, retries: req.webSearch ? 1 : 2 },
        );
      },
    });
    const content = res.output?.flatMap((item) => item.content ?? []) ?? [];
    const text = res.output_text?.trim() || content
      .filter((part) => part.type === 'output_text')
      .map((part) => part.text ?? '')
      .join('').trim();
    const usage = res.usage ? {
      inputTokens: res.usage.input_tokens ?? 0,
      outputTokens: res.usage.output_tokens ?? 0,
      cachedTokens: res.usage.input_tokens_details?.cached_tokens ?? 0,
    } : undefined;
    if (res.status === 'incomplete') {
      const reason = res.incomplete_details?.reason;
      const diagnostics = {
        responseId: res.id, responseModel: res.model, finishReason: reason,
        maxOutputTokens: req.maxOutputTokens, reasoningTokens: res.usage?.output_tokens_details?.reasoning_tokens,
        partialOutput: reason === 'content_filter' ? undefined : text || undefined, usage, latencyMs: Date.now() - started,
      };
      if (reason === 'max_output_tokens') {
        throw new OpenAiIncompleteError(`response exceeded the configured output limit (${req.maxOutputTokens} tokens)`, 'OPENAI_OUTPUT_LIMIT', diagnostics);
      }
      if (reason === 'content_filter') {
        throw new OpenAiIncompleteError('response stopped by the content filter', 'OPENAI_CONTENT_FILTER', diagnostics);
      }
      throw new OpenAiIncompleteError('response was incomplete', 'OPENAI_INCOMPLETE', diagnostics);
    }
    if (content.some((part) => part.type === 'refusal')) {
      throw new ProviderError('openai', 'model refused to generate a structured response', undefined, false, undefined, 'OPENAI_REFUSAL');
    }
    if (!text) throw new ProviderError('openai', 'empty output', undefined, false, undefined, 'OPENAI_EMPTY_OUTPUT');
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ProviderError('openai', 'output was not valid JSON', undefined, false, undefined, 'OPENAI_INVALID_JSON');
    }
    return {
      data,
      usage: usage ?? { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      latencyMs: Date.now() - started,
      generationMode,
      ...(req.webSearch ? { web: openAiWebSources(res.output ?? []) } : {}),
    };
  }

  async testConnection(apiKey: string, model: string) {
    try {
      await httpJson(`${this.baseUrl}/v1/models/${encodeURIComponent(model)}`, { headers: { authorization: `Bearer ${apiKey}` } }, {
        provider: 'openai', fetchImpl: this.fetchImpl, timeoutMs: 20_000, retries: 0,
      });
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  }
}

/** Searches made and sources reported by the hosted web search tool (URLs and titles; OpenAI returns no excerpts). */
export function openAiWebSources(output: NonNullable<OpenAiResponse['output']>): { searches: number; sources: WebSource[] } {
  const byUrl = new Map<string, WebSource>();
  let searches = 0;
  for (const item of output) {
    if (item.type === 'web_search_call') {
      if (!item.action?.type || item.action.type === 'search') searches++;
      for (const source of item.action?.sources ?? []) if (source.url && !byUrl.has(source.url)) byUrl.set(source.url, { url: source.url, title: null, text: null });
    }
    for (const part of item.content ?? []) for (const a of part.annotations ?? []) {
      if (a.type === 'url_citation' && a.url) byUrl.set(a.url, { url: a.url, title: a.title ?? byUrl.get(a.url)?.title ?? null, text: null });
    }
  }
  return { searches, sources: [...byUrl.values()] };
}
