import { z } from 'zod';

export const OutputLimitModeSchema = z.enum(['auto', 'recommended', 'custom']);
export type OutputLimitMode = z.infer<typeof OutputLimitModeSchema>;

export function modelOutputMaximum(provider: string, model: string): number | null {
  const id = model.toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, '');
  if (provider === 'OPENAI') {
    // https://developers.openai.com/api/docs/models/gpt-6-luna
    if (id === 'gpt-6-luna') return 128_000;
    if (['gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5.4'].includes(id)) return 128_000;
    if (['gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano'].includes(id)) return 32_768;
    if (['gpt-4o', 'gpt-4o-mini'].includes(id)) return 16_384;
  }
  if (provider === 'ANTHROPIC') {
    if (['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-sonnet-5-5'].includes(id)) return 128_000;
    if (['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'].includes(id)) return 64_000;
  }
  if (provider === 'GOOGLE' && ['gemini-2.5-flash', 'gemini-2.5-pro'].includes(id.replace(/^models\//, ''))) return 65_536;
  return null;
}

export function recommendedOutputTokens(task: string) {
  if (task === 'KNOWLEDGE_IMPORT_EXTRACTION') return 4000;
  if (task === 'FACT_EXTRACTION') return 3200;
  if (task === 'WEB_RESEARCH') return 4000;
  if (task === 'PERSONALIZATION' || task === 'COPILOT' || task === 'LEAD_QUALIFICATION') return 2400;
  return 1500;
}

export function resolveOutputLimit(task: string, provider: string, model: string, mode: OutputLimitMode, custom?: number | null) {
  const maximum = modelOutputMaximum(provider, model);
  const requested = mode === 'custom' ? custom ?? recommendedOutputTokens(task)
    : mode === 'auto' ? maximum ?? recommendedOutputTokens(task) : recommendedOutputTokens(task);
  return { mode, maximum, tokens: Math.min(requested, maximum ?? requested), verifiedMaximum: maximum !== null };
}
