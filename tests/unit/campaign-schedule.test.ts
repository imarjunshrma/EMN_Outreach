import { describe, expect, it } from 'vitest';
import { campaignStartFromLocal, campaignStartToLocal } from '../../shared/src/schedule.js';
import { CampaignSettingsSchema } from '../../backend/src/services/engine.js';

describe('campaign start time', () => {
  it.each([
    ['America/New_York', '13:00', '14:00'],
    ['America/Chicago', '14:00', '15:00'],
    ['America/Denver', '15:00', '16:00'],
    ['America/Los_Angeles', '16:00', '17:00'],
    ['America/Phoenix', '16:00', '16:00'],
    ['Pacific/Honolulu', '19:00', '19:00'],
  ])('converts and displays local campaign times in %s year-round', (zone, summer, winter) => {
    const june = campaignStartFromLocal('2026-06-01T09:00', zone)?.toISOString();
    const december = campaignStartFromLocal('2026-12-01T09:00', zone)?.toISOString();
    expect(june).toBe(`2026-06-01T${summer}:00.000Z`);
    expect(december).toBe(`2026-12-01T${winter}:00.000Z`);
    expect(campaignStartToLocal(december!, zone)).toBe('2026-12-01T09:00');
  });

  it('rejects nonexistent and ambiguous DST times and zone-free timestamps', () => {
    expect(campaignStartFromLocal('2026-03-08T02:30', 'America/New_York')).toBeNull();
    expect(campaignStartFromLocal('2026-11-01T01:30', 'America/New_York')).toBeNull();
    expect(campaignStartFromLocal('2026-12-01T09:00', 'UTC+2')).toBeNull();
    expect(CampaignSettingsSchema.safeParse({ name: 'Fixture', scheduledStartAt: '2026-12-01T09:00' }).success).toBe(false);
    expect(CampaignSettingsSchema.parse({ name: 'Fixture', scheduledStartAt: '2026-12-01T09:00:00-05:00' }).scheduledStartAt).toEqual(new Date('2026-12-01T14:00:00Z'));
  });
});

describe('campaign start time outside the US', () => {
  it.each([
    ['Europe/London', '2026-07-01T09:00', '2026-07-01T08:00:00.000Z'],
    ['Europe/London', '2026-12-01T09:00', '2026-12-01T09:00:00.000Z'],
    ['Asia/Kolkata', '2026-12-01T09:00', '2026-12-01T03:30:00.000Z'],
    ['Australia/Sydney', '2026-01-15T09:00', '2026-01-14T22:00:00.000Z'],
    ['Australia/Sydney', '2026-07-15T09:00', '2026-07-14T23:00:00.000Z'],
  ])('converts %s %s to %s and back', (zone, local, utc) => {
    expect(campaignStartFromLocal(local, zone)?.toISOString()).toBe(utc);
    expect(campaignStartToLocal(utc, zone)).toBe(local);
  });

  it.each([
    ['Europe/London', '2026-03-29T01:30'], ['Europe/London', '2026-10-25T01:30'],
    ['Australia/Sydney', '2026-10-04T02:30'], ['Australia/Sydney', '2026-04-05T02:30'],
    ['America/Los_Angeles', '2026-03-08T02:15'], ['America/Los_Angeles', '2026-11-01T01:15'],
  ])('rejects the %s daylight-saving gap or overlap at %s', (zone, local) => {
    expect(campaignStartFromLocal(local, zone)).toBeNull();
  });

  it('is stable when a saved instant is displayed and saved again', () => {
    let instant = campaignStartFromLocal('2026-12-01T09:00', 'America/Chicago')!.toISOString();
    for (let i = 0; i < 5; i++) instant = campaignStartFromLocal(campaignStartToLocal(instant, 'America/Chicago'), 'America/Chicago')!.toISOString();
    expect(instant).toBe('2026-12-01T15:00:00.000Z');
  });
});
