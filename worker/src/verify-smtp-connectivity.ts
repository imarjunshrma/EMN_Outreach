import { diagnoseSmtpConnectivity } from '../../integrations/src/email-verification-smtp.js';
import { config } from '../../backend/src/core/config.js';

// Run inside the worker container or service environment with its normal configuration.
const env = config();
const result = await diagnoseSmtpConnectivity(process.argv[2] ?? env.EMAIL_VERIFY_MAIL_FROM, {
  enabled: true,
  timeoutMs: env.EMAIL_VERIFY_SMTP_TIMEOUT_MS,
});
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), ...result }));
if (result.status !== 'CONNECTED' || result.stages?.startTls === 'FAILED') process.exitCode = 1;
