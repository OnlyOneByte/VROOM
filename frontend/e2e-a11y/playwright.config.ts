import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
	testDir: '.',
	testIgnore: /smoke(-[a-z]+)?\.spec\.ts$/,
	fullyParallel: true,
	forbidOnly: !!process.env['CI'],
	grepInvert: /@quarantine/,
	retries: 0,
	workers: 2,
	reporter: [['list'], ['html', { open: 'never', outputFolder: '../playwright-report' }]],
	timeout: 180_000,
	expect: { timeout: 20_000 },
	use: {
		...devices['Desktop Chrome'],
		baseURL: process.env['A11Y_BASE_URL'] ?? 'http://127.0.0.1:4173',
		trace: 'retain-on-failure',
		...(process.env['A11Y_CHROMIUM'] && {
			launchOptions: { executablePath: process.env['A11Y_CHROMIUM'] }
		})
	}
});
