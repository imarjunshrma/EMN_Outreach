import { beforeEach, expect, it } from 'vitest';
import { db } from '../../backend/src/core/db.js';
import { addLead, createUserSession, installFakes, resetDb } from '../helpers/harness.js';

beforeEach(async () => { await resetDb(); installFakes(); });

it('finds deep workspace leads and paginates only the filtered results', async () => {
  const s = await createUserSession('search-owner@example.test');
  const other = await createUserSession('search-other@example.test');
  const company = await db().company.create({ data: { workspaceId: s.workspaceId, name: 'Analytical Engines', website: 'https://engine-site.example' } });
  const ada = await addLead(s.workspaceId, 'ada_lovelace@example.test', {
    firstName: 'Ada', lastName: 'Lovelace', companyId: company.id, title: 'Chief Analyst',
    phone: '+44 1234 567890', website: 'https://ada-works.example', linkedinUrl: 'https://linkedin.com/in/ada-profile',
    secondaryEmail: 'backup-ada@example.test', city: 'London',
  });
  const second = await addLead(s.workspaceId, 'bertha@example.test', { firstName: 'Bertha', lastName: 'Lovelace', status: 'CONTACTED' });
  await addLead(other.workspaceId, ada.email, { firstName: 'Ada', lastName: 'Lovelace' });
  await db().$executeRaw`
    INSERT INTO "Lead" ("id", "workspaceId", "email", "emailNormalized", "tags", "createdAt", "updatedAt")
    SELECT gen_random_uuid(), ${s.workspaceId}::uuid, address, address, ARRAY[]::text[],
           CASE WHEN n <= 24999 THEN now() + interval '1 hour' ELSE now() - interval '1 hour' END, now()
    FROM generate_series(1, 49998) AS n
    CROSS JOIN LATERAL (SELECT 'fixture-' || n || '@example.test' AS address) AS fixture
  `;
  const search = (query: Record<string, string | number> = {}) => s.agent.get(`/api/v1/w/${s.workspaceId}/leads`).query(query).expect(200);

  const normal = await search();
  expect(normal.body).toMatchObject({ total: 50000, page: 1, totalPages: 1000 });
  expect(normal.body.data.map((row: { id: string }) => row.id)).not.toContain(ada.id);
  for (const q of ['  aDA   LoVe ', 'ADA_LOV', 'backup-ada@', 'Analytical Engines', 'Chief Analyst', 'ada-works', '+44 1234', 'ada-profile', 'engine-site', 'London']) {
    expect((await search({ q })).body).toMatchObject({ total: 1, data: [{ id: ada.id }] });
  }
  const pageOne = await search({ q: 'lovelace', pageSize: 1, sort: 'email' });
  const pageTwo = await search({ q: 'lovelace', pageSize: 1, page: 2, sort: 'email' });
  expect(pageOne.body).toMatchObject({ total: 2, totalPages: 2, data: [{ id: ada.id }] });
  expect(pageTwo.body).toMatchObject({ total: 2, page: 2, totalPages: 2, data: [{ id: second.id }] });
  expect((await search({ q: 'lovelace', status: 'CONTACTED' })).body).toMatchObject({ total: 1, data: [{ id: second.id }] });
  const list = await db().leadList.create({ data: {
    workspaceId: s.workspaceId, name: 'Filtered recipients',
    members: { create: { workspaceId: s.workspaceId, leadId: ada.id } },
  } });
  expect((await search({ q: 'lovelace', listId: list.id, qualificationReview: 'NEEDS_REVIEW' })).body)
    .toMatchObject({ total: 1, data: [{ id: ada.id }] });
  const exported = await s.agent.get(`/api/v1/w/${s.workspaceId}/leads/export`)
    .query({ q: 'lovelace', listId: list.id }).expect(200);
  expect(exported.text).toContain(ada.email);
  expect(exported.text).not.toContain(second.email);
  expect((await search({ q: 'ada%lov' })).body).toMatchObject({ total: 0, data: [] });
  expect((await search({ q: '  ' })).body).toEqual(normal.body);
});
