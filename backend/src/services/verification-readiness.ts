import { db } from '../core/db.js';
import { config } from '../core/config.js';
import { readSettings } from './workspace.js';
import { AppError } from '../core/errors.js';
import { diagnoseSmtpConnectivity } from '../../../integrations/src/email-verification-smtp.js';
import { validateEmailSyntax } from '../../../integrations/src/email-verification.js';

export async function checkVerificationWorkerConnectivity(workspaceId: string) {
  const workspace = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } });
  const env = config();
  const sender = readSettings(workspace.settings).verificationSmtpMailFrom || env.EMAIL_VERIFY_MAIL_FROM;
  const smtp = await diagnoseSmtpConnectivity(sender, { enabled: true, timeoutMs: env.EMAIL_VERIFY_SMTP_TIMEOUT_MS });
  return { checkedAt: new Date().toISOString(), smtp, workerSmtpEnabled: env.EMAIL_VERIFY_SMTP_ENABLED };
}

type Evidence = {
  syntax?: { valid?: boolean };
  dns?: { status?: string };
  smtp?: { classification?: string; code?: number };
  catchAll?: { status?: string; controlClassification?: string };
  engine?: string;
};

export function benchmarkPrediction(result: string, evidence: Evidence): 'EXISTS' | 'ABSENT' | 'INCONCLUSIVE' {
  if (result === 'VALID' && evidence.engine === 'reacher' && evidence.catchAll?.status === 'NOT_CATCH_ALL') return 'EXISTS';
  if (result === 'VALID' && evidence.smtp?.classification === 'ACCEPTED_BUT_UNCONFIRMED'
    && (evidence.smtp.code === 250 || evidence.smtp.code === 251) && evidence.catchAll?.status === 'NOT_CATCH_ALL'
    && evidence.catchAll.controlClassification === 'USER_UNKNOWN') return 'EXISTS';
  if (result === 'INVALID' && (evidence.smtp?.classification === 'USER_UNKNOWN'
    || ['NULL_MX', 'NO_MAIL_ROUTE', 'NXDOMAIN'].includes(evidence.dns?.status ?? ''))) return 'ABSENT';
  return 'INCONCLUSIVE';
}

export async function scoreVerificationBenchmark(workspaceId: string, cases: Array<{ verificationId: string; expected: 'EXISTS' | 'ABSENT' }>) {
  const ids = [...new Set(cases.map(({ verificationId }) => verificationId))];
  if (ids.length !== cases.length) throw new AppError('VALIDATION_FAILED', 'Use each verification result only once', 400);
  const rows = await db().emailVerification.findMany({
    where: { workspaceId, id: { in: ids }, provider: 'first-party-dns' },
    select: { id: true, email: true, result: true, details: true },
  });
  const testDomains = new Set(config().EMAIL_VERIFY_BENCHMARK_DOMAINS.split(',').map(domain => domain.trim().toLowerCase()).filter(Boolean));
  const domains = [...new Set(rows.map(row => validateEmailSyntax(row.email).domain))];
  const owned = await db().domain.count({ where: { workspaceId, name: { in: domains }, verifiedAt: { not: null } } });
  if (rows.length !== ids.length || new Set(rows.map(row => row.email)).size !== rows.length
    || owned !== domains.length || domains.some(domain => !testDomains.has(domain))) {
    throw new AppError('VALIDATION_FAILED', 'Use one result per address on a verified, configured benchmark domain', 400);
  }
  const indexed = new Map(rows.map(row => [row.id, row]));
  const counts = { truePositive: 0, trueNegative: 0, falsePositive: 0, falseNegative: 0, inconclusive: 0 };
  const results = cases.map(({ verificationId, expected }) => {
    const row = indexed.get(verificationId)!;
    const prediction = benchmarkPrediction(row.result, (row.details ?? {}) as Evidence);
    if (prediction === 'INCONCLUSIVE') counts.inconclusive++;
    else if (prediction === 'EXISTS') counts[expected === 'EXISTS' ? 'truePositive' : 'falsePositive']++;
    else counts[expected === 'ABSENT' ? 'trueNegative' : 'falseNegative']++;
    return { verificationId, expected, prediction, classification: row.result };
  });
  const decided = cases.length - counts.inconclusive;
  const decidedAbsent = counts.trueNegative + counts.falsePositive;
  const decidedPresent = counts.truePositive + counts.falseNegative;
  return {
    total: cases.length, decided, ...counts,
    coverage: decided / cases.length,
    accuracy: decided ? (counts.truePositive + counts.trueNegative) / decided : null,
    falsePositiveRate: decidedAbsent ? counts.falsePositive / decidedAbsent : null,
    falseNegativeRate: decidedPresent ? counts.falseNegative / decidedPresent : null,
    results,
  };
}

export async function verificationDeliverabilityReport(workspaceId: string, days: number) {
  const since = new Date(Date.now() - days * 86_400_000);
  const [verification, delivery] = await Promise.all([
    db().emailVerification.groupBy({
      by: ['result'], where: { workspaceId, provider: 'first-party-dns', createdAt: { gte: since },
        rawResult: { notIn: ['queued', 'processing', 'cancelled'] } }, _count: { _all: true },
    }),
    db().emailEvent.groupBy({
      by: ['type'], where: { workspaceId, occurredAt: { gte: since },
        type: { in: ['SENT', 'BOUNCED_HARD', 'BOUNCED_SOFT', 'COMPLAINED', 'UNSUBSCRIBED', 'FAILED'] } }, _count: { _all: true },
    }),
  ]);
  return {
    since,
    classifications: verification.map(({ result, _count }) => ({ result, count: _count._all })),
    deliveryEvents: delivery.map(({ type, _count }) => ({ type, count: _count._all })),
  };
}
