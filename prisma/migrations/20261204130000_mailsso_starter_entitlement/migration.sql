-- Update the original built-in Starter list while preserving customized plans.
UPDATE "Plan"
SET "entitlements" = jsonb_set(
  "entitlements", '{integrations}', ("entitlements"->'integrations') || '["mailsso"]'::jsonb
)
WHERE "code" = 'starter'
  AND "entitlements"->'integrations' = '["openai","anthropic","millionverifier","brave","serper"]'::jsonb;
