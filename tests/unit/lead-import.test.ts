import { describe, expect, it } from 'vitest';
import { importCountryCode, suggestLeadImportMapping } from '../../shared/src/lead-import.js';

describe('lead import mappings', () => {
  it('maps Apollo contact and company fields and preserves other columns by their original names', () => {
    const headers = [
      'Email', 'Person Linkedin Url', 'Company Linkedin Url', 'Work Direct Phone', 'Mobile Phone',
      '# Employees', 'Industry', 'Country', 'Company Country', 'Secondary Email',
      'Primary Email Catch-all Status', 'Parent company (Apollo data - Organization ID)', 'Do Not Call',
    ];
    expect(suggestLeadImportMapping(headers)).toEqual({
      Email: 'email',
      'Person Linkedin Url': 'linkedinUrl',
      'Company Linkedin Url': 'companyLinkedinUrl',
      'Work Direct Phone': 'phone',
      'Mobile Phone': 'custom.Mobile Phone',
      '# Employees': 'companyEmployeeCount',
      Industry: 'companyIndustry',
      Country: 'country',
      'Company Country': 'companyCountry',
      'Secondary Email': 'custom.Secondary Email',
      'Primary Email Catch-all Status': 'custom.Primary Email Catch-all Status',
      'Parent company (Apollo data - Organization ID)': 'custom.Parent company (Apollo data - Organization ID)',
      'Do Not Call': 'custom.Do Not Call',
    });
  });

  it('assigns distinct destinations to aliases and punctuation variants', () => {
    const headers = ['Email', 'Work Email', 'Notes', 'notes', 'Other-ID', 'Other ID'];
    const mapping = suggestLeadImportMapping(headers);
    expect(mapping['Work Email']).toBe('custom.Work Email');
    expect(new Set(Object.values(mapping)).size).toBe(headers.length);
  });

  it('resolves contact and company countries without truncating names', () => {
    expect(['India', 'China', 'United States', 'Singapore', 'United Kingdom', 'gb'].map(importCountryCode))
      .toEqual(['IN', 'CN', 'US', 'SG', 'GB', 'GB']);
    expect(importCountryCode('Unrecognized location')).toBeUndefined();
  });
});
