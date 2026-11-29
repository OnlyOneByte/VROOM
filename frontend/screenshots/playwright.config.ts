import { defineConfig, devices } from '@playwright/test';

// Captures the README screenshots from the demo garage. See docs/screenshots/README.md.
export default defineConfig({
	testDir: '.',
	workers: 1,
	retries: 0,
	reporter: [['list']],
	timeout: 180_000,
	expect: { timeout: 20_000 },
	use: {
		...devices['Desktop Chrome'],
		baseURL: process.env['SHOTS_BASE_URL'] ?? 'http://127.0.0.1:4173',
		...(process.env['SHOTS_CHROMIUM'] && {
			launchOptions: { executablePath: process.env['SHOTS_CHROMIUM'] }
		})
	}
});
