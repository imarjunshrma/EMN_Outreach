import { expect, it } from 'vitest';
import { CampaignSendingPolicy, policyTarget } from '../../backend/src/services/deliverability.js';

const gradual = CampaignSendingPolicy.parse({ mode: 'GRADUAL', starting: 2, maximum: 7, increase: 2, qualifyingDays: 3, minimumDailySample: 2 });
it('requires qualifying history and caps gradual progression', () => {
  expect(policyTarget(gradual, 2, true)).toBe(2);
  expect(policyTarget(gradual, 3, true)).toBe(4);
  expect(policyTarget(gradual, 18, true)).toBe(7);
  expect(policyTarget(gradual, 18, false)).toBe(2);
});
it('rejects contradictory policy caps and preserves a manual cap', () => {
  expect(CampaignSendingPolicy.safeParse({ ...gradual, starting: 9 }).success).toBe(false);
  expect(policyTarget({ mode: 'MANUAL', maximum: 3 }, 0, false)).toBe(3);
});

it('keeps mailbox-full and policy bounces separate from permanent recipient suppression', async () => {
  const { bounceFailureClass, providerFailureClass } = await import('../../backend/src/services/deliverability.js');
  expect(bounceFailureClass('5.1.1')).toBe('INVALID_RECIPIENT');
  expect(bounceFailureClass('5.2.2')).toBe('MAILBOX_FULL');
  expect(bounceFailureClass('4.1.0')).toBe('TEMPORARY_RECIPIENT_FAILURE');
  expect(bounceFailureClass('5.7.1')).toBe('POLICY_REJECTION');
  // Other ways servers say "this mailbox does not exist".
  for (const code of ['5.1.10', '5.1.6', '5.1.3']) expect(bounceFailureClass(code)).toBe('INVALID_RECIPIENT');
  expect(bounceFailureClass('5.4.1', '550 5.4.1 Recipient address rejected: Access denied')).toBe('UNKNOWN_RECIPIENT_FAILURE');
  expect(bounceFailureClass('5.4.14', 'Hop count exceeded, user unknown')).toBe('ROUTING_LOOP');
  expect(bounceFailureClass('5.7.26')).toBe('AUTHENTICATION_REJECTION');
  expect(bounceFailureClass('5.2.1')).toBe('MAILBOX_UNAVAILABLE');
  expect(bounceFailureClass('5.4.1', '550 5.4.1 Access denied')).toBe('UNKNOWN_RECIPIENT_FAILURE');
  expect(bounceFailureClass(null, '550 User unknown')).toBe('INVALID_RECIPIENT');
  expect(bounceFailureClass('5.0.0', 'The email account that you tried to reach does not exist')).toBe('INVALID_RECIPIENT');
  expect(bounceFailureClass('5.7.1', 'user unknown or blocked as spam')).toBe('POLICY_REJECTION');
  expect(bounceFailureClass('4.4.7', 'user unknown')).toBe('TEMPORARY_RECIPIENT_FAILURE');
  expect(providerFailureClass(429)).toBe('THROTTLED');
  expect(providerFailureClass(undefined)).toBe('CONNECTION_OR_UNKNOWN');
});
