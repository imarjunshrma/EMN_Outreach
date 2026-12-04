export const IMPORT_FIELDS = [
  'email', 'secondaryEmail', 'firstName', 'lastName', 'fullName', 'title', 'companyName', 'companyDomain',
  'website', 'linkedinUrl', 'phone', 'country', 'city', 'timezone', 'tags',
  'companyLinkedinUrl', 'companyIndustry', 'companyEmployeeCount', 'companyCity', 'companyCountry',
] as const;

const aliases = new Map(Object.entries({
  email: 'email', emailaddress: 'email', workemail: 'email', emailfirst: 'email', primaryemail: 'email', firstemail: 'email',
  emailsecond: 'secondaryEmail', secondaryemail: 'secondaryEmail', secondemail: 'secondaryEmail', alternateemail: 'secondaryEmail', backupemail: 'secondaryEmail',
  firstname: 'firstName', first: 'firstName', lastname: 'lastName', last: 'lastName',
  fullname: 'fullName', name: 'fullName', title: 'title', jobtitle: 'title',
  company: 'companyName', companyname: 'companyName', organization: 'companyName',
  domain: 'companyDomain', companydomain: 'companyDomain', website: 'website', url: 'website', companywebsite: 'website',
  linkedin: 'linkedinUrl', linkedinurl: 'linkedinUrl', personlinkedinurl: 'linkedinUrl',
  phone: 'phone', workdirectphone: 'phone', country: 'country', city: 'city', timezone: 'timezone', tags: 'tags',
  companylinkedinurl: 'companyLinkedinUrl', industry: 'companyIndustry', companyindustry: 'companyIndustry',
  employees: 'companyEmployeeCount', employeecount: 'companyEmployeeCount', companyemployeecount: 'companyEmployeeCount',
  companycity: 'companyCity', companycountry: 'companyCountry',
  youtube: 'custom.youtubeUrl', youtubeurl: 'custom.youtubeUrl', instagramurl: 'custom.instagramUrl',
  facebookurl: 'custom.facebookUrl', socialurl: 'custom.socialUrl', transcripturl: 'custom.transcriptUrl',
  profileurl: 'custom.publicProfileUrl', publicprofileurl: 'custom.publicProfileUrl',
  notes: 'custom.notes', additionalnotes: 'custom.notes',
}));

export function suggestLeadImportMapping(headers: string[]) {
  const used = new Set<string>();
  const sourceFields = new Set(headers.map(header => `custom.${header}`));
  return Object.fromEntries(headers.map(header => {
    const sourceField = `custom.${header}`;
    const alias = aliases.get(header.toLowerCase().replace(/[^a-z]/g, ''));
    const field = alias && !used.has(alias) && (!sourceFields.has(alias) || alias === sourceField) ? alias : sourceField;
    used.add(field);
    return [header, field];
  }));
}

const regions = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
const countryCodes = new Map<string, string>();
for (const first of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
  for (const last of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const code = first + last;
    if (new Intl.Locale(`en-${code}`).region !== code) continue;
    const name = regions.of(code);
    if (name) countryCodes.set(name.toLowerCase(), code);
  }
}
countryCodes.set('united states of america', 'US');

export function importCountryCode(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const code = value.toUpperCase();
  if (/^[A-Z]{2}$/.test(code)) return new Intl.Locale(`en-${code}`).region;
  return countryCodes.get(value.toLowerCase());
}
