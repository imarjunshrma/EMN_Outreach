export function insufficientIdentityMayPass(input: {
  firstName: string | null; lastName: string | null; status: string; verifiedAt: Date | null;
  freshnessDays: number; now?: number;
}) {
  const now = input.now ?? Date.now();
  return !!input.firstName?.trim() && !!input.lastName?.trim()
    && input.status === 'VALID' && !!input.verifiedAt
    && input.verifiedAt.getTime() <= now
    && now - input.verifiedAt.getTime() < input.freshnessDays * 86_400_000;
}
