import { defineConfig } from '@playwright/test';
import a11y from './playwright.config';

const SMOKE_SUITE_BUDGET_MS = 180_000;
const SMOKE_TEST_BUDGET_MS = 60_000;

export default defineConfig({
	...a11y,
	testMatch: /smoke(-[a-z]+)?\.spec\.ts$/,
	testIgnore: [],
	globalTimeout: SMOKE_SUITE_BUDGET_MS,
	timeout: SMOKE_TEST_BUDGET_MS,
	reporter: [['list'], ['html', { open: 'never', outputFolder: '../playwright-report/smoke' }]],
	outputDir: '../test-results/smoke'
});
