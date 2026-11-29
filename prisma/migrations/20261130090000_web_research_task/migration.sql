-- Open-web prospect research runs as its own AI task (routing, prompts, cost and execution log).
ALTER TYPE "AiTask" ADD VALUE IF NOT EXISTS 'WEB_RESEARCH';

-- Open-web research reports are stored alongside site collection reports.
ALTER TABLE "ResearchReport" DROP CONSTRAINT "ResearchReport_researchDepth_check";
ALTER TABLE "ResearchReport" ADD CONSTRAINT "ResearchReport_researchDepth_check" CHECK ("researchDepth" IN ('INITIAL','DEEP','WEB_AGENT'));
