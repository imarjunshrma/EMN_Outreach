import { db, Prisma, type LeadStatus } from '../core/db.js';
import { isSuppressed } from './compliance.js';

export const BACKUP_EMAIL_RESULTS = ['INVALID', 'UNKNOWN', 'CATCH_ALL', 'RISKY'] as const;
const eligibleLeadStatus: LeadStatus[] = ['NEW', 'RESEARCHED', 'QUALIFIED', 'CONTACTED', 'REPLIED', 'INTERESTED', 'MEETING_BOOKED'];

export async function findBackupCandidate(workspaceId: string, leadId: string, primary: string) {
  const lead = await db().lead.findFirst({
    where: {
      workspaceId, id: leadId, emailNormalized: primary, secondaryEmail: { not: null },
      emailVerificationStatus: { in: [...BACKUP_EMAIL_RESULTS] }, status: { in: eligibleLeadStatus },
      enrollments: { none: { status: { in: ['ACTIVE', 'PAUSED'] } } },
    },
    select: { secondaryEmail: true, emailVerifiedAt: true },
  });
  const backup = lead?.secondaryEmail;
  if (!backup || !lead?.emailVerifiedAt || backup === primary) return null;
  const [primarySuppression, backupSuppression, duplicate] = await Promise.all([
    isSuppressed(workspaceId, primary), isSuppressed(workspaceId, backup),
    db().lead.findUnique({ where: { workspaceId_emailNormalized: { workspaceId, emailNormalized: backup } }, select: { id: true } }),
  ]);
  if (primarySuppression.suppressed || backupSuppression.suppressed || duplicate) return null;
  return { backup, checkedAt: lead.emailVerifiedAt };
}

export async function promoteVerifiedBackup(workspaceId: string, leadId: string, primary: string, backup: string, primaryCheckedAt: Date | null, verifiedAt: Date) {
  if (primary === backup || !primaryCheckedAt) return false;
  const database = db();
  const [primarySuppression, backupSuppression] = await Promise.all([isSuppressed(workspaceId, primary), isSuppressed(workspaceId, backup)]);
  if (primarySuppression.suppressed || backupSuppression.suppressed) return false;
  try {
    const changed = await database.lead.updateMany({
      where: {
        workspaceId, id: leadId, emailNormalized: primary, secondaryEmail: backup,
        emailVerifiedAt: primaryCheckedAt, emailVerificationStatus: { in: [...BACKUP_EMAIL_RESULTS] },
        status: { in: eligibleLeadStatus },
        enrollments: { none: { status: { in: ['ACTIVE', 'PAUSED'] } } },
      },
      data: { email: backup, emailNormalized: backup, secondaryEmail: primary, emailVerificationStatus: 'VALID', emailVerifiedAt: verifiedAt },
    });
    return changed.count > 0;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return false;
    throw error;
  }
}
