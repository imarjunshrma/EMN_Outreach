ALTER TYPE "EmailVerificationStatus" ADD VALUE 'PENDING';
ALTER TYPE "EmailVerificationStatus" ADD VALUE 'TEMPORARY_FAILURE';

CREATE TABLE "EmailVerificationAttempt" (
    "id" UUID NOT NULL,
    "verificationId" UUID NOT NULL,
    "attempt" INTEGER NOT NULL,
    "method" TEXT NOT NULL,
    "evidence" JSONB NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailVerificationAttempt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EmailVerificationAttempt_verificationId_fkey"
        FOREIGN KEY ("verificationId") REFERENCES "EmailVerification"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "EmailVerificationAttempt_verificationId_createdAt_idx"
    ON "EmailVerificationAttempt"("verificationId", "createdAt");
