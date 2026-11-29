import { describe, expect, it } from 'vitest';
import { resolveOutputLimit } from '../../shared/src/ai-output-limits.js';
import { GoogleAiAdapter } from '../../integrations/src/ai/google.js';
import { AnthropicAdapter } from '../../integrations/src/ai/anthropic.js';
import { OpenAiAdapter } from '../../integrations/src/ai/openai.js';
import { OpenAiCompatibleAdapter } from '../../integrations/src/ai/openai-compatible.js';

describe('AI output limits', () => {
  it('uses the selected model maximum and changes it when the model changes', () => {
    expect(resolveOutputLimit('FACT_EXTRACTION', 'OPENAI', 'gpt-5.4', 'auto').tokens).toBe(128000);
    expect(resolveOutputLimit('FACT_EXTRACTION', 'OPENAI', 'gpt-4.1', 'auto').tokens).toBe(32768);
  });

  it('resolves the documented Luna API ID without inferring limits for lookalikes', () => {
    for (const task of ['LEAD_QUALIFICATION', 'FACT_EXTRACTION']) {
      expect(resolveOutputLimit(task, 'OPENAI', 'gpt-6-luna', 'auto')).toMatchObject({ tokens: 128000, verifiedMaximum: true });
    }
    expect(resolveOutputLimit('LEAD_QUALIFICATION', 'OPENAI', 'gpt-6-luna-custom', 'auto')).toMatchObject({ tokens: 2400, verifiedMaximum: false });
  });

  it('keeps incomplete diagnostics even when the partial JSON looks valid', async () => {
    const adapter = new OpenAiAdapter(async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'gpt-6-luna', max_output_tokens: 128000 });
      return Response.json({ id: 'resp_mock', model: 'gpt-6-luna', status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' }, output_text: '{"score":90}',
        usage: { input_tokens: 700, output_tokens: 128000, output_tokens_details: { reasoning_tokens: 127990 } } });
    });
    await expect(adapter.generateStructured('mock', { model: 'gpt-6-luna', system: 'System', user: 'User',
      jsonSchema: { type: 'object' }, schemaName: 'test', maxOutputTokens: 128000 }))
      .rejects.toMatchObject({ code: 'OPENAI_OUTPUT_LIMIT', diagnostics: { responseId: 'resp_mock',
        finishReason: 'max_output_tokens', maxOutputTokens: 128000, reasoningTokens: 127990,
        partialOutput: '{"score":90}', usage: { inputTokens: 700, outputTokens: 128000 } } });
  });

  it('supports a custom limit capped by the model maximum', () => {
    expect(resolveOutputLimit('COPILOT', 'OPENAI', 'gpt-4.1', 'custom', 8000).tokens).toBe(8000);
    expect(resolveOutputLimit('COPILOT', 'OPENAI', 'gpt-4.1', 'custom', 50000).tokens).toBe(32768);
  });

  it('keeps task recommendations distinct and marks unknown maxima', () => {
    expect(resolveOutputLimit('FACT_EXTRACTION', 'OPENAI', 'custom-model', 'auto')).toMatchObject({ tokens: 3200, maximum: null });
    expect(resolveOutputLimit('EMAIL_WRITING', 'OPENAI', 'gpt-5.4', 'recommended').tokens).toBe(1500);
  });

  const reply = (value: unknown) => async () => Response.json(value);
  it.each([
    [new OpenAiAdapter(reply({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })), 'OPENAI_OUTPUT_LIMIT'],
    [new GoogleAiAdapter(reply({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{}' }] } }] })), 'AI_OUTPUT_LIMIT'],
    [new AnthropicAdapter(reply({ stop_reason: 'max_tokens', content: [{ type: 'tool_use', input: {} }] })), 'AI_OUTPUT_LIMIT'],
    [new OpenAiCompatibleAdapter('DEEPSEEK', 'https://example.test', reply({ choices: [{ finish_reason: 'length', message: { content: '{}' } }] })), 'AI_OUTPUT_LIMIT'],
  ])('rejects the adapter output-limit signal before parsing', async (adapter, code) => {
    await expect(adapter.generateStructured('mock', { model: 'mock', system: 'System', user: 'User', jsonSchema: { type: 'object' }, schemaName: 'test', maxOutputTokens: 100 })).rejects.toMatchObject({ code });
  });
});
