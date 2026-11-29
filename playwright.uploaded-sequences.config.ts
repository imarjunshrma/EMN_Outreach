import { defineConfig } from '@playwright/test';
import draftConfig from './playwright.drafts.config.js';

export default defineConfig({
  ...draftConfig,
  testMatch: 'uploaded-sequences.spec.ts',
});
