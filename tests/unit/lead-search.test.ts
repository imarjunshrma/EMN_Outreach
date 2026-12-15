import { describe, expect, it } from 'vitest';
import { leadWhere } from '../../backend/src/services/leads.js';

describe('lead search filters', () => {
  it('ignores blank queries and preserves existing filters', () => {
    expect(leadWhere('workspace', { q: ' \t ', status: 'NEW' })).toEqual({ workspaceId: 'workspace', status: 'NEW' });
  });

  it('normalizes and deduplicates terms and treats SQL wildcard characters literally', () => {
    const where = leadWhere('workspace', { q: '  ADA\t ada  Example_% ', qualificationReview: 'NEEDS_REVIEW' });
    expect(where.AND).toMatchObject([
      { OR: expect.arrayContaining([{ firstName: { contains: 'ada', mode: 'insensitive' } }]) },
      { OR: expect.arrayContaining([{ emailNormalized: { contains: 'example\\_\\%', mode: 'insensitive' } }]) },
      { OR: [{ qualificationReview: null }, { qualificationReview: 'NEEDS_REVIEW' }] },
    ]);
  });
});
