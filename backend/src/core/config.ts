import { z } from 'zod';

try { process.loadEnvFile(process.env.EMN_ENV_FILE ?? '.env'); } catch { /* real env vars may be provided by systemd */ }

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_URL: z.string().url().default('http://localhost:3000'),
  API_PORT: z.coerce.number().int().default(4000),
  API_HOST: z.string().default('127.0.0.1'), // 0.0.0.0 only inside a container network
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).default('redis://127.0.0.1:6379/0'),
  SESSION_SECRET: z.string().min(32),
  ENCRYPTION_KEYS: z.string().min(1), // "1:<base64 32 bytes>,2:<…>"
  ENCRYPTION_ACTIVE_KEY: z.coerce.number().int().default(1),
  STORAGE_ROOT: z.string().default('./storage'),
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().optional(),
  S3_ENDPOINT: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: bool.optional(),
  S3_PREFIX: z.string().optional(),
  PUBLIC_REGISTRATION: bool.default(false),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  GMAIL_PUSH_TOPIC: z.string().regex(/^projects\/[^/]+\/topics\/[^/]+$/).optional(),
  GMAIL_PUSH_SUBSCRIPTION: z.string().regex(/^projects\/[^/]+\/subscriptions\/[^/]+$/).optional(),
  GMAIL_PUSH_AUDIENCE: z.string().url().optional(),
  GMAIL_PUSH_SERVICE_ACCOUNT: z.string().email().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  MICROSOFT_CLIENT_ID: z.string().optional(),
  MICROSOFT_CLIENT_SECRET: z.string().optional(),
  MICROSOFT_TENANT: z.string().default('common'),
  GRAPH_WEBHOOKS_ENABLED: bool.default(false),
  WORKER_CONCURRENCY_SEND: z.coerce.number().int().default(4),
  VERIFIER_HEALTH_ENVIRONMENT: z.enum(['production', 'staging', 'local']).default('local'),
  VERIFIER_HEALTH_FULL_MINUTES: z.coerce.number().int().min(0).max(10080).default(0),
  VERIFIER_HEALTH_CONNECTIVITY_MINUTES: z.coerce.number().int().min(0).max(1440).default(0),
  VERIFIER_HEALTH_OUTBOUND_IPS: z.string().default(''),
  VERIFIER_HEALTH_DNSBL_ZONES: z.string().default(''),
  EMAIL_VERIFY_BENCHMARK_DOMAINS: z.string().default(''),
  EMAIL_VERIFY_SMTP_ENABLED: bool.default(false),
  EMAIL_VERIFY_CATCH_ALL_ENABLED: bool.default(false),
  EMAIL_VERIFY_MAIL_FROM: z.string().email().optional(),
  EMAIL_VERIFY_VALID_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  EMAIL_VERIFY_CATCH_ALL_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  EMAIL_VERIFY_UNCERTAIN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(3),
  EMAIL_VERIFY_CSV_CHUNK_SIZE: z.coerce.number().int().min(25).max(500).default(250),
  EMAIL_VERIFY_DNS_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).max(3600).default(300),
  EMAIL_VERIFY_DNS_TIMEOUT_MS: z.coerce.number().int().min(250).max(10000).default(2500),
  /** Self-hosted Reacher (check-if-email-exists) backend, reached internally, e.g. http://127.0.0.1:8080. Optional. */
  REACHER_URL: z.string().url().optional(),
  /** Must equal RCH__HEADER_SECRET in the Reacher container. When unset, RCH__HEADER_SECRET from the same env file is used. */
  REACHER_SECRET: z.string().min(1).optional(),
  RCH__HEADER_SECRET: z.string().optional(),
  /** Reacher's own request limit. Outvexa paces its checks to it so the service never has to refuse them. */
  RCH__THROTTLE__MAX_REQUESTS_PER_MINUTE: z.preprocess((v) => v === '' ? undefined : v, z.coerce.number().int().min(1).max(6000).optional()),
  /** Overrides the pace above, for when Reacher is shared with something else. */
  REACHER_MAX_PER_MINUTE: z.coerce.number().int().min(1).max(6000).optional(),
  REACHER_TIMEOUT_MS: z.coerce.number().int().min(5000).max(180000).default(60000),
  /** Optional HELO name override sent by Reacher; Reacher's own RCH__HELLO_NAME is used otherwise. */
  REACHER_HELLO_NAME: z.string().trim().min(1).max(253).optional(),
  EMAIL_VERIFY_SMTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(15000).default(5000),
  EMAIL_VERIFY_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  EMAIL_VERIFY_PER_DOMAIN_PER_MINUTE: z.coerce.number().int().min(1).max(60).default(5),
  EMAIL_VERIFY_GLOBAL_PER_MINUTE: z.coerce.number().int().min(1).max(600).default(60),
  EMAIL_VERIFY_RETRY_DELAYS_MS: z.string().default('300000,1800000,7200000').transform((v) => v.split(',').map((n) => Number(n.trim()))).refine((v) => v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 1000 && n <= 86_400_000), 'Expected three comma-separated retry delays in milliseconds'),
  TRUST_PROXY: bool.default(true),
});

export type AppConfig = z.infer<typeof EnvSchema>;

let cached: AppConfig | null = null;

export function loadConfig(overrides: Partial<Record<keyof AppConfig, string>> = {}): AppConfig {
  const parsed = EnvSchema.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  if (parsed.data.STORAGE_DRIVER === 's3' && !parsed.data.S3_BUCKET) throw new Error('Invalid environment configuration:\nS3_BUCKET is required when STORAGE_DRIVER=s3');
  return parsed.data;
}

export function config(): AppConfig {
  if (!cached) cached = loadConfig();
  return cached;
}

export function setConfigForTests(c: AppConfig) {
  cached = c;
}

/** Connection settings for the optional self-hosted Reacher verifier, or null when it is not configured. */
export function reacherClientConfig() {
  const env = config();
  if (!env.REACHER_URL) return null;
  return {
    url: env.REACHER_URL, secret: env.REACHER_SECRET || env.RCH__HEADER_SECRET?.trim() || undefined, timeoutMs: env.REACHER_TIMEOUT_MS,
    perMinute: env.REACHER_MAX_PER_MINUTE ?? env.RCH__THROTTLE__MAX_REQUESTS_PER_MINUTE ?? env.EMAIL_VERIFY_GLOBAL_PER_MINUTE,
  };
}
