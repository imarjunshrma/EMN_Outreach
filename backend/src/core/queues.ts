import { guardBrowserE2eQueue } from './browser-e2e-safety.js';
import { Queue, type JobsOptions } from 'bullmq';
import { newRedis } from './redis.js';

// Queue names and producers. Processors live in worker/src.

export const QUEUES = {
  scheduler: 'scheduler',
  warmup: 'warmup',
  prepare: 'outbound-prepare',
  send: 'send',
  replySend: 'reply-send',
  sync: 'mailbox-sync',
  ai: 'ai',
  research: 'research',
  imports: 'import',
  // Knowledge Importer stages. Separate from lead CSV imports so a long AI extraction cannot hold up other
  // workspaces' lead imports, and so the stage can have a timeout sized for AI work.
  knowledgeImport: 'knowledge-import',
  verify: 'verify',
  domain: 'domain-health',
  maintenance: 'maintenance',
  automation: 'automation',
  webhooks: 'webhooks',
  privacy: 'privacy',
  personalize: 'personalize',
  // Owner-only AI workflow stages, one queue per provider family so each can be paused/limited separately.
  aiClaude: 'ai-sub-claude',
  aiCodex: 'ai-sub-codex',
  aiApi: 'ai-workflow-api',
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

const DEFAULTS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: { age: 86_400, count: 5_000 },
  removeOnFail: { age: 7 * 86_400 },
};

const queues = new Map<string, Queue>();
let connection: ReturnType<typeof newRedis> | null = null;

export function queue(name: QueueName): Queue {
  guardBrowserE2eQueue(name, 'publish');
  let q = queues.get(name);
  if (!q) {
    connection ??= newRedis();
    q = new Queue(name, { connection, defaultJobOptions: DEFAULTS, prefix: process.env.QUEUE_PREFIX ?? 'emn' });
    queues.set(name, q);
  }
  return q;
}

export async function enqueue(name: QueueName, jobName: string, data: Record<string, unknown>, opts: JobsOptions = {}) {
  return queue(name).add(jobName, data, opts);
}

export async function closeQueues() {
  await Promise.all([...queues.values()].map((q) => q.close()));
  queues.clear();
  if (connection) { await connection.quit().catch(() => undefined); connection = null; }
}

export const ALL_QUEUE_NAMES = Object.values(QUEUES);

// Per-queue processing heartbeats written by the worker. They reflect jobs actually processed, not API availability.
const healthKey = (name: string) => `${process.env.QUEUE_PREFIX ?? 'emn'}:health:${name}`;

export async function recordQueueOutcome(name: QueueName, outcome: 'completed' | 'failed', at = new Date()) {
  const { redis } = await import('./redis.js');
  await redis().hset(healthKey(name), outcome === 'completed' ? 'lastCompletedAt' : 'lastFailedAt', at.toISOString());
}

export async function queueHeartbeat(name: QueueName): Promise<{ lastCompletedAt: string | null; lastFailedAt: string | null }> {
  const { redis } = await import('./redis.js');
  const h = await redis().hgetall(healthKey(name));
  return { lastCompletedAt: h.lastCompletedAt ?? null, lastFailedAt: h.lastFailedAt ?? null };
}
