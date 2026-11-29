/**
 * Synthetic regression fixtures modelled on the first live validation cohort. The quotes are written for
 * these tests (they are not copied from the organizations' sites), and no production code refers to them.
 *
 * Each fixture pairs source claims with the opportunity analysis a model returned (or plausibly could
 * return) and the decision the matcher must reach.
 */
export type FixtureClaim = { id: string; category: string; quote: string };
export type FixtureAnalysis = {
  opportunity: string | null; serviceFit: string | null; recommendedApproach: string | null;
  serviceMatchClaimIds: string[]; facts: Array<{ statement: string; claimId: string }>;
  inferences: Array<{ statement: string; claimIds: string[] }>;
  contactTiming: { signal: 'LAUNCH' | 'UPCOMING_EVENT' | 'ACTIVE_INITIATIVE' | 'RECENT_CHANGE' | 'NONE'; reason: string; claimIds: string[] } | null;
};
export type OpportunityFixture = {
  name: string; website: string; claims: FixtureClaim[]; analysis: FixtureAnalysis;
  expected: 'RELEVANT_OPPORTUNITY' | 'NO_RELEVANT_OPPORTUNITY'; failedDimensions?: string[];
};

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const basecamp: OpportunityFixture = {
  name: 'Basecamp', website: 'https://basecamp.example/',
  claims: [
    { id: id(1), category: 'signal', quote: 'Basecamp 5 is here. New: bring AI agents into your projects.' },
    { id: id(2), category: 'content', quote: 'The Basecamp team publishes a weekly video series about calm work.' },
  ],
  analysis: {
    opportunity: 'Turn the Basecamp 5 AI agents release into short walkthrough clips for the existing video series.',
    serviceFit: 'Social & Content production can cut release walkthroughs from the weekly video series.',
    recommendedApproach: 'Offer three sample clip outlines for the release.',
    serviceMatchClaimIds: [id(1)], facts: [{ statement: 'Basecamp 5 is here with AI agents.', claimId: id(1) }],
    inferences: [{ statement: 'A release walkthrough could fit the existing video series.', claimIds: [id(1), id(2)] }],
    contactTiming: { signal: 'LAUNCH', reason: 'Basecamp 5 is here.', claimIds: [id(1)] },
  },
  expected: 'RELEVANT_OPPORTUNITY',
};

export const infoq: OpportunityFixture = {
  name: 'InfoQ', website: 'https://infoq.example/',
  claims: [
    { id: id(11), category: 'signal', quote: 'QCon Software Development Conference: registration is open for the upcoming London edition.' },
    { id: id(12), category: 'content', quote: 'InfoQ publishes conference talks as videos after each event.' },
  ],
  analysis: {
    opportunity: 'Amplify the upcoming QCon London conference with speaker teaser clips before registration closes.',
    serviceFit: 'Event amplification turns speaker sessions into short promotional clips.',
    recommendedApproach: 'Offer a teaser plan for two QCon speakers.',
    serviceMatchClaimIds: [id(11)], facts: [{ statement: 'QCon London registration is open.', claimId: id(11) }],
    inferences: [],
    contactTiming: { signal: 'UPCOMING_EVENT', reason: 'Registration is open for the upcoming QCon London conference.', claimIds: [id(11)] },
  },
  expected: 'RELEVANT_OPPORTUNITY',
};

/** Kit publishes evergreen educational content; nothing cited is a launch, event or change. */
export const kitEducationalOnly: OpportunityFixture = {
  name: 'Kit', website: 'https://kit.example/',
  claims: [
    { id: id(21), category: 'content', quote: 'Kit publishes how-to guides and tips for creators building an email list.' },
    { id: id(22), category: 'content', quote: 'Learn how to write a welcome email campaign that converts new subscribers.' },
  ],
  analysis: {
    opportunity: 'Repurpose the Kit creator guides into short educational email list videos.',
    serviceFit: 'Social & Content can turn the guides into a short-form series.',
    recommendedApproach: 'Offer one sample video script.',
    serviceMatchClaimIds: [id(21)], facts: [{ statement: 'Kit publishes how-to guides for creators.', claimId: id(21) }],
    inferences: [],
    contactTiming: { signal: 'ACTIVE_INITIATIVE', reason: 'Kit is running a welcome email campaign guide series.', claimIds: [id(22)] },
  },
  expected: 'NO_RELEVANT_OPPORTUNITY', failedDimensions: ['timing'],
};

/** The same Kit evidence with an invented problem and demand signal added by the model. */
export const kitInventedNeed: OpportunityFixture = {
  ...kitEducationalOnly,
  analysis: {
    ...kitEducationalOnly.analysis,
    opportunity: 'Kit is struggling to reach creators and needs more visibility for its email list guides.',
    contactTiming: { signal: 'LAUNCH', reason: 'Kit has new subscribers guides.', claimIds: [id(21)] },
  },
  expected: 'NO_RELEVANT_OPPORTUNITY', failedDimensions: ['opportunity', 'timing'],
};

/** IANA performs a public coordination function; routine registry notices are not a sales opportunity. */
export const iana: OpportunityFixture = {
  name: 'IANA', website: 'https://iana.example/',
  claims: [
    { id: id(31), category: 'company', quote: 'The IANA role is a public service. The registries we maintain are openly published.' },
    { id: id(32), category: 'signal', quote: 'IANA announced that the root zone began using a new signing key.' },
  ],
  analysis: {
    opportunity: 'Explain the root zone signing key announcement in short social videos.',
    serviceFit: 'Social & Content production can explain the signing key announcement.',
    recommendedApproach: 'Offer an explainer video outline.',
    serviceMatchClaimIds: [id(32)], facts: [{ statement: 'IANA announced a new root zone signing key.', claimId: id(32) }],
    inferences: [],
    contactTiming: { signal: 'RECENT_CHANGE', reason: 'IANA announced a new root zone signing key.', claimIds: [id(32)] },
  },
  expected: 'NO_RELEVANT_OPPORTUNITY', failedDimensions: ['service'],
};

/** Plenty of research, but the opportunity is a generic pitch that is not derived from the cited signal. */
export const genericPitch: OpportunityFixture = {
  ...basecamp,
  analysis: { ...basecamp.analysis, opportunity: 'Grow brand awareness with a consistent social media presence.' },
  expected: 'NO_RELEVANT_OPPORTUNITY', failedDimensions: ['opportunity'],
};

export const OPPORTUNITY_FIXTURES = [basecamp, infoq, kitEducationalOnly, kitInventedNeed, iana, genericPitch];
