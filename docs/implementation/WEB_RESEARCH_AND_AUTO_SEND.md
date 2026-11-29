# Open-web research and automatic sending

Goal: give the platform a lead and it does what a person does in a chat — searches the web, reads the
prospect's site, news, events and public social profiles, writes one short email from a real signal — and
sends it without review when every check passes. The same pipeline runs on API keys or a Claude / Codex
subscription.

## How a prospect flows (automatic sending on)

1. The email is due (campaign approved and running) → the generator runs for that prospect.
2. **Site research** (existing collector, robots.txt respected), reused for 7 days.
3. **Open-web research** (`WEB_RESEARCH` task), reused for 7 days:
   - Claude API: hosted `web_search` tool (`web_search_20250305`, `max_uses` = search budget).
   - OpenAI: Responses API `web_search` tool with sources.
   - Claude subscription: the Agent SDK's WebSearch / WebFetch tools; Codex: live web search (its tool text is not captured, so Codex findings are grounded only by the platform fetching the page).
   - The model returns findings: category, sentence, verbatim quote, URL, title, date.
4. **Grounding** — a finding is stored only if its quote is found verbatim
   - on the page, fetched by the platform's fetcher (robots.txt respected), or
   - in text the provider's tools returned for the same URL (search excerpts, fetched page text; this is
     how public social profiles are covered, since the platform never fetches social sites itself),
   and the source material (quote, URL, page title or page text — not the model's sentence) names the
   prospect. Invented quotes and other organizations are dropped and recorded with the reason.
5. Writing, fact-check and every existing gate run unchanged: four-dimension opportunity check, no
   invented needs, structured citations, approved service scope, sender identity.
6. **Pass** → approved as the system (`approvedById` empty, audit `personalization.auto_approved`) → sent
   through the campaign's mailboxes and limits. **Held** → the email is cancelled, the sequence stops
   (`STOPPED_INELIGIBLE`), the reason is shown (audit `personalization.auto_held`). Nothing unapproved is sent.

With automatic sending off, nothing changes: drafts wait for a person.

## Turning it on

Campaign → AI settings → **Send automatically** (needs pre-generated AI personalization; changing it needs
re-approval). Campaign validation shows a warning that the campaign sends without review.

## Engines

| | API keys | Claude subscription |
|---|---|---|
| Web research | Claude or OpenAI hosted search | Agent SDK web tools |
| Cost | tokens + $0.01 per search on Claude (documented); OpenAI search fees recorded as estimates; override with `WEB_SEARCH_COST_PER_SEARCH_USD` | $0 recorded |
| Campaign approval | route and prompt frozen | prompt and subscription owner frozen (previously refused) |
| Limits | per-lead cap, budgets | a usage limit pauses the prospect and retries after the reset (max 6 h), never fails it |
| Volume | intended for volume | small runs only: plan limits are shared with the owner's chat, and Anthropic does not allow a personal subscription to power a product for others |

## Changes

- `integrations/src/ai/{types,anthropic,openai}.ts`: `webSearch` request option; sources and search count in the response.
- `integrations/src/ai/subscription/claude-agent.ts`: records web tool calls and tool-result text.
- `backend/src/services/web-research.ts` (new): `webResearchLead`, grounding, identifiers.
- `backend/src/services/ai.ts`: `webResearch` run option, search fees, cost estimates, subscription prompt freezing; subscription allowed in unattended runs.
- `backend/src/services/personalization.ts`: web research in preparation and automatic sending; web-verified third-party evidence eligible; automatic approval; held-prospect skip; usage-limit pause.
- `worker/src/processors.ts`: delayed retry on a subscription usage limit.
- `shared/src/*`: `WEB_RESEARCH` schema and prompt, `autoSend` campaign option, opening check accepts the verbatim excerpt.
- Migration `20261130090000_web_research_task`: `AiTask` value `WEB_RESEARCH`; research depth `WEB_AGENT` allowed.
- UI: "Send automatically" toggle; `WEB_RESEARCH` listed in AI task routing.

## Tests

`tests/unit/web-research.test.ts` (adapters, tool traffic, grounding, evidence eligibility) and
`tests/integration/web-research-autosend.test.ts` (grounded storage and cost, policy off, automatic send
end to end, held prospect skipped, manual mode unchanged, subscription approval, usage-limit pause).
No test calls a real provider or sends real email.

## Not verified here

No live provider calls were possible from the build environment. Before scaling, run 10–20 prospects on
the real key or subscription and review the report (`scripts/autonomous-validation-report.ts`): cost per
prospect, how many findings survive grounding, and sample emails.
