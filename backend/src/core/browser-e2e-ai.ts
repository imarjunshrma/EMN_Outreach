import { appendFileSync } from 'node:fs';
import type { AiProviderAdapter } from '../../../integrations/src/ai/types.js';
import { assertBrowserE2eSafety, E2E_STORAGE_ROOT } from './browser-e2e-safety.js';

const pages = {
  'signalwork.example': [
    'Ava Reed is the founder of Signalwork.',
    'Signalwork publishes a weekly podcast about running consulting businesses.',
    'Signalwork publishes written notes for its podcast episodes.',
  ],
  'signalwork.example/about': ['Signalwork maintains an archive of consulting podcast episodes.'],
  'learnfield.example': ['Learnfield publishes educational tutorials about onboarding retail staff.'],
  'eventfield.example': ['Eventfield organizes an annual conference about video production.'],
  'basicfield.example': ['Basicfield supplies office furniture.'],
  'registryfield.example': ['Registryfield is a public authority that publishes notices for the internet community.'],
  'ledgerfield.example': [
    'Noah West is the finance director at Ledgerfield.',
    'Ledgerfield supplies accounting software to regional retailers.',
  ],
} as const;

export const browserE2eFetcher = {
  async fetchPage(rawUrl: string) {
    const url = new URL(rawUrl);
    const page = pages[url.hostname as keyof typeof pages];
    if (url.hostname.endsWith('linkedin.com')) throw new Error('Restricted public profile in browser fixture.');
    if (!page || url.protocol !== 'https:' || url.pathname !== '/') throw new Error('No synthetic research fixture for this URL.');
    return { url: url.href, title: url.hostname, status: 200, text: page.join('\n'), links: [] };
  },
};

export function browserE2eAi(name: AiProviderAdapter['name']): AiProviderAdapter {
  if (!assertBrowserE2eSafety()) throw new Error('The browser AI mock requires the isolated profile.');
  return {
    name,
    async listModels() { return ['outvexa-e2e-fixture-v1']; },
    async testConnection() { return { ok: true }; },
    async generateStructured(_key, request) {
      const { schemaName, model, user } = request;
      appendFileSync(`${E2E_STORAGE_ROOT}/mock-ai.jsonl`, JSON.stringify({ at: new Date().toISOString(), schemaName, resolvedProvider: name, resolvedModel: model, actualModel: 'outvexa-e2e-fixture-v1' }) + '\n', { mode: 0o600 });
      let data: unknown;
      switch (schemaName) {
        case 'fact_extraction': {
          const claims = [...user.matchAll(/<document evidenceId="([^"]+)" url="https:\/\/([^"]+)"[^>]*>([\s\S]*?)<\/document>/g)]
            .flatMap(([, evidenceId, host, document]) => (pages[host.replace(/\/$/, '') as keyof typeof pages] ?? [])
              .flatMap((quote, index) => document.includes(quote) ? [{ text: quote, quote, evidenceId, confidence: 1, category: index === 0 && /^(signalwork|ledgerfield)\.example$/.test(host) ? 'professional_identity' : 'content' }] : []));
          data = { summary: claims.map(claim => claim.text).join(' '), industry: null, services: [], audience: null, businessModel: null, claims };
          break;
        }
        case 'lead_qualification': {
          const claimIds = user.split(/(?=^- \[)/m).flatMap(block => {
            const id = /^- \[([\da-f-]{36})\]/.exec(block)?.[1];
            return id && Object.values(pages).some(([identity]) => block.includes(identity)) ? [id] : [];
          });
          const fits = claimIds.length > 0 && user.includes(pages['signalwork.example'][1]);
          const reasons = [{ criterion: 'Founder', met: fits, explanation: fits ? 'The fixture homepage identifies Ava as founder.' : 'The fixture homepage does not identify a founder.', claimIds: fits ? claimIds : [] }];
          const condition = 'Prospect explicitly requests an unapproved guarantee.';
          if (user.includes(condition)) {
            const evidence = user.split(/(?=^- \[)/m).find(block => /^- \[/.test(block) &&
              /Fixture policy: (rejects|requests) unapproved guarantees/.test(block));
            const claimId = evidence?.match(/^- \[([\da-f-]{36})\]/)?.[1];
            if (claimId) reasons.push({ criterion: condition, met: evidence!.includes('requests unapproved guarantees'), explanation: 'Cited synthetic policy statement.', claimIds: [claimId] });
          }
          data = { score: fits ? 85 : 15, reasons, risks: [], identityAssessment: { status: claimIds.length ? 'VERIFIED' : 'UNKNOWN', evidenceClaimIds: claimIds, reason: 'Synthetic company homepage identity' } };
          break;
        }
        case 'personalization': {
          const observations = [pages['signalwork.example'][1], pages['learnfield.example'][0], pages['eventfield.example'][0], pages['registryfield.example'][0]];
          const claim = [...user.matchAll(/^- \[([\da-f-]{36})\] \(content\) (.+)$/gm)].find(([, , text]) => observations.some(observation => observation === text));
          const service = /^\{"id":"([\da-f-]{36})","name":"(?:Synthetic podcast repurposing|Social & Content)"/m.exec(user)?.[1];
          const profileOnly = !claim && user.includes('"company":"Profilefield"') && user.includes('"title":"Podcast Producer"');
          const quote = claim?.[2] ?? (profileOnly ? 'You produce podcasts at Profilefield.' : '');
          const fits = Boolean(claim || profileOnly);
          const company = profileOnly ? 'Profilefield' : quote.split(' ')[0] || 'Your team';
          const cta = 'Would a sample outline be useful?';
          const opportunity = quote.includes('conference') ? 'Adapt a conference session into a short video preview.'
            : quote.includes('tutorials') ? 'Adapt one onboarding tutorial into a short training clip.'
              : 'Adapt a podcast takeaway into a short LinkedIn clip.';
          const unsupported = !profileOnly && quote.includes('podcast') && !user.includes('Rewrite once') ? ' Your audience doubled last month.' : '';
          data = {
            subject: `An idea for ${company}`, subjectAlternatives: [], openingLine: quote || null,
            body: fits ? `Hi ${company} team,\n\n${quote}${unsupported} One idea would be to ${opportunity[0].toLowerCase()}${opportunity.slice(1)} I can sketch a version that works as a standalone clip.\n\n${cta}` : '',
            cta, usedClaimIds: claim ? [claim[1]] : [], personalizationBasis: quote, insufficientContext: !fits,
            opportunityAnalysis: {
              qualification: fits ? 'POSSIBLE_FIT' : 'INSUFFICIENT_INFORMATION', businessModel: { statement: null, basis: 'UNKNOWN', claimIds: [] },
              facts: claim ? [{ statement: quote, claimId: claim[1] }] : [], inferences: [], unknowns: [],
              opportunity: fits ? opportunity : null, serviceFit: fits ? 'Short-form repurposing applies to this material.' : null,
              serviceVersionId: fits ? service ?? null : null, contactTiming: null,
              serviceMatchClaimIds: claim ? [claim[1]] : [], confidence: claim ? 0.9 : 0, missingInformation: [], recommendedApproach: null,
            },
          };
          break;
        }
        case 'fact_check': {
          const evidence = user.split('Supported claims:').at(-1) ?? '';
          const draft = /<untrusted_content source="draft">([\s\S]*?)<\/untrusted_content>/.exec(user)?.[1] ?? '';
          const sentences = draft.split(/\n+|(?<=[.!?])\s+/).map(text => text.trim()).filter(Boolean).map(text => {
            const block = evidence.split(/(?=^- \[)/m).find(part => part.includes(text));
            const claimId = block?.match(/^- \[([\da-f-]{36})\]/)?.[1];
            return { text, claimIds: claimId ? [claimId] : [], verdict: claimId || (text === 'You produce podcasts at Profilefield.' && user.includes('"title":"Podcast Producer"')) ? 'SUPPORTED' : text.includes('doubled') ? 'UNSUPPORTED' : 'GENERIC',
              reason: 'Deterministic fixture wording check.' };
          });
          data = { sentences, draftRelevance: { targeting: 3, observation: 3, businessAndAudience: 3,
            opportunity: 3, serviceFit: 3, specificValue: 3, naturalLanguage: 3, reason: 'Synthetic commercial review.' } };
          break;
        }
        case 'copilot': {
          const propose = user.endsWith('Create a campaign draft named Copilot E2E draft.');
          data = { answer: propose ? 'I can create the draft after you confirm.' : 'This is the Elite Media Networks E2E workspace. The mailbox fixture is offline.', recommendations: [],
            proposedActions: propose ? [{ type: 'create_campaign_draft', summary: 'Create Copilot E2E draft', params: [{ key: 'name', value: 'Copilot E2E draft' }] }] : [] };
          break;
        }
        default:
          throw new Error(`No deterministic browser E2E AI result for ${schemaName}.`);
      }
      return { data, usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, latencyMs: 0 };
    },
  };
}
