export const EMAIL_SEQUENCE_COLUMNS = [
  'lead_id', 'email', 'initial_subject', 'initial_body',
  'followup_1_subject', 'followup_1_body', 'followup_2_subject', 'followup_2_body',
  'followup_3_subject', 'followup_3_body',
] as const;

export function suggestEmailSequenceMapping(headers: string[]) {
  const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  return Object.fromEntries(EMAIL_SEQUENCE_COLUMNS.flatMap(field => {
    const index = headers.findIndex(header => key(header) === key(field));
    return index < 0 ? [] : [[field, index]];
  }));
}

export type UploadedMessage = { subject: string; body: string };
