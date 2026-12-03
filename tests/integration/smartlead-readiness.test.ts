import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../backend/src/core/db.js';
import { setAdapters } from '../../backend/src/core/container.js';
import { encryptSecret } from '../../backend/src/services/workspace.js';
import { exportSmartleadRecipients, reconcileSmartleadExports } from '../../backend/src/services/smartlead-sync.js';
import { SmartleadAdapter } from '../../integrations/src/providers/index.js';
import { createUserSession, installFakes, resetDb } from '../helpers/harness.js';

beforeEach(async () => { await resetDb(); installFakes(); });

describe('Smartlead suppression reconciliation', () => {
  it('tracks one export and removes a suppressed recipient from the tracked client campaign', async () => {
    const { workspaceId } = await createUserSession('smartlead-audit@example.test');
    const email = 'lead@example.test';
    await db().integration.create({ data: { workspaceId, type: 'smartlead', isEnabled: true, encryptedConfig: encryptSecret('fixture') } });
    let uploaded = 0;
    let blocked = 0;
    let removed = 0;
    setAdapters({ smartlead: new SmartleadAdapter(async (url, options) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/campaigns/77/leads')) {
        uploaded++;
        return Response.json({ ok: true, upload_count: 1 });
      }
      if (path.endsWith('/leads/')) return Response.json({ email, id: 42, lead_campaign_data: [{ campaign_id: 77, client_id: 9 }] });
      if (path.endsWith('/get-domain-block-list')) return Response.json([]);
      if (path.endsWith('/add-domain-block-list')) {
        expect(JSON.parse(String(options?.body))).toEqual({ client_id: 9, domain_block_list: [email] });
        blocked++;
      }
      if (path.endsWith('/campaigns/77/leads/42') && options?.method === 'DELETE') removed++;
      return Response.json({ success: true, ok: true });
    }) });
    await exportSmartleadRecipients(workspaceId, 'fixture', '77', [{ email }]);
    await exportSmartleadRecipients(workspaceId, 'fixture', '77', [{ email }]);
    expect(uploaded).toBe(1);
    await db().smartleadExportRecipient.updateMany({ where: { workspaceId }, data: { nextCheckAt: new Date(0) } });
    await reconcileSmartleadExports();
    expect(await db().smartleadExportRecipient.findFirst({ where: { workspaceId } })).toMatchObject({ status: 'EXPORTED' });
    await db().suppressionEntry.create({ data: { workspaceId, type: 'EMAIL', value: email, reason: 'UNSUBSCRIBED' } });
    await reconcileSmartleadExports();
    await reconcileSmartleadExports();
    expect(await db().smartleadExportRecipient.findFirst({ where: { workspaceId } })).toMatchObject({ status: 'SUPPRESSED' });
    expect([blocked, removed]).toEqual([1, 1]);
  });
});
