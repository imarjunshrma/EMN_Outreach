# Autonomous preparation — fixes after the first live validation

Scope: the five issues found in the 10-prospect live run (OpenAI `gpt-6-luna`). Drafts only; nothing in
this change sends email, creates enrollments or touches `emn_dev`, `test2`, Firebase files or existing
campaign history. No migration, no new dependency, no AI output schema change (frozen campaigns keep
their pinned schema hash).

## Phase 1 — opportunity matching

`shared/src/autonomous-evidence.ts` → `assessOpportunity()` makes a server-side decision after the model
answers. All four dimensions are required, and each is recorded with its reason:

| Dimension | Requirement |
|---|---|
| signal | Every `serviceMatchClaimIds` entry is an eligible claim supplied to the writer, and is stated as a source fact. |
| opportunity | A stated hypothesis that shares substance with the cited signal (a generic pitch fails), and asserts no problem, gap, goal or demand that the cited excerpts do not state (`unsupportedNeedAssertions`). |
| service | A campaign-approved, eligible service version with an explained fit; a cited public/regulatory function is not a commercial opportunity unless the source shows an explicit external engagement (RFP, partners, sponsors). |
| timing | The cited excerpt itself evidences a launch, upcoming event, active initiative or recent change. Tightened: bare "new", a bare year, "campaign" in how-to copy, and evergreen educational content no longer count; dated excerpts must also match the signal and fall inside 90 days (upcoming events: in the future). |

Any missing dimension → `NO_RELEVANT_OPPORTUNITY`, however much research exists. The decision, the
source facts (exact excerpts) and the model's hypotheses are stored separately in
`scoreExplanation.opportunityDecision`. In autonomous mode the row is held before QA spend and before
a rewrite, so no pitch is forced. The draft body is also checked for unsourced need assertions.

Regression fixtures (synthetic, not referenced by production code): `tests/fixtures/opportunity-matching/prospects.ts`
— Basecamp (relevant), InfoQ/QCon (relevant), Kit educational-only and Kit with an invented need (rejected),
IANA (rejected), a generic pitch on Basecamp evidence (rejected).

## Phase 2 — citation persistence

- `partitionCitationIds()` accepts only arrays of individual UUIDs. `"a, b"` is malformed; it is reported,
  never split or guessed.
- `citationIntegrity()` checks every citation field of writer and QA output; any malformed or foreign
  reference adds a failing `citation_integrity` check (`MALFORMED_CITATION: …`). The draft is held, its
  content is not stored, and approval is refused.
- QA (`factCheck`) marks malformed citations `UNSUPPORTED` with `MALFORMED_CITATION`; a combined-ID QA
  response that fails the schema becomes `INVALID_QA_OUTPUT`, a structured failure.
- Only individually valid, eligible claim IDs are persisted or used in a claim query; the throw inside
  the save transaction was replaced by this structured path. Stored lists are filtered with
  `queryableIds()` before UUID queries (`getPersonalization`, `getOutbound`), so a legacy row cannot
  raise P2007.

## Phase 3 — approved service scope

The writer already received only `APPROVED`, unexpired, non-archived, campaign-selected versions. In
addition, scope inside an approved version that is still marked draft/pending/TBD/placeholder (description,
deliverables, problems, outcomes, boundaries) is held out and recorded in
`scoreExplanation.excludedServiceScope`. A match to any other service version fails the service dimension.

## Phase 4 — sender identity

`resolveDraftSender()` uses only: the campaign mailbox display name, the workspace sender legal name, or
the approved profile company name. A value equal to the workspace display name (the profile company name
defaults to it) or an email address is ignored unless the sender legal name explicitly sets it. A
deterministic `sender_identity` check fails any draft that names the workspace display name when it is
not an authorized identity. The resolved identity is stored in `scoreExplanation.senderIdentity`.

## Phase 5 — source collection

- Failure codes: `SOURCE_RESTRICTED` (robots disallow, 401/403), `INVALID_ROBOTS_RESPONSE` (malformed
  or HTML robots.txt), `SOURCE_UNAVAILABLE` (timeouts, DNS, 5xx, 429). `INSUFFICIENT_CONTEXT` is the
  research outcome when nothing usable was collected; `coverage.sourceAccessOutcome` names the access
  failure behind it.
- Bounded alternative: when the company homepage fails for a reason other than a restriction, the other
  canonical host (www ↔ apex) is tried once within the page budget, with its own robots.txt check.
  Supplied links and licensed search continue as before. A restriction is never worked around.
- The robots parser now reads leading-`*` rules as patterns (and enforces them); unparseable lines still
  hold the crawl.
- An access failure gives `NEEDS_RESEARCH` with `INSUFFICIENT_CONTEXT: <code> on <url> … This is not a
  relevance decision.`, never `NO_RELEVANT_OPPORTUNITY`.

## Tests

- New: `tests/unit/opportunity-matching.test.ts`, `tests/integration/autonomous-preparation-regressions.test.ts`,
  two robots cases in `tests/unit/robots-fetcher.test.ts`.
- The new integration file fails 10/10 against the previous commit (Kit was drafted, the legacy row
  raised P2007, the workspace-named mailbox was used as sender, no alternate source was tried).
- Updated fixtures that predated the earlier structured-citation and paid-fallback-consent changes:
  fact-check fakes return `claimIds` arrays; the fallback test grants explicit consent; the cost-limit test
  estimates with the task's configured output limit.

## Second live validation (operator-run)

Live calls are not possible from the build environment. Run on a fresh cohort in a separate validation
workspace (not `emn_dev`, not `test2`), with a strict pre-reserved budget:

1. New workspace → AI provider with the validation key. Settings: monthly AI budget = the reserved
   amount (for example $3), per-lead cap $0.30. No paid fallback consent.
2. Sender legal name and mailbox display name set to the real sender identity.
3. Approve only the services to test; select them on a new campaign. Import 5–8 fresh prospects not
   in the first cohort.
4. Activate preparation (drafts only). Do not approve or start the campaign.
5. Report (read-only transaction; exits non-zero if any outbound email or enrollment exists):

   ```
   node --import tsx scripts/autonomous-validation-report.ts --workspace <id> --campaign <id> --since <activation time> --out validation.json
   ```

6. Review each draft independently against its cited excerpts before drawing conclusions.
