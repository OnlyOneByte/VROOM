import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { ratchet } from './_helpers/debt-ratchet';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const PICKS_A_DAY = /\[data-bits-day\]/;
const WARMS_CALENDAR = /\bwarmDatePickerCalendar\b/;

function collectTestFiles(dir: string, acc: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) collectTestFiles(full, acc);
		else if (entry.name.endsWith('.test.ts')) acc.push(full);
	}
	return acc;
}

const files = collectTestFiles(SRC_ROOT);

ratchet({
	name: 'tests that pick a calendar day load the calendar first',
	tolerated: [],
	guidance:
		'A test that waits for a [data-bits-day] cell without loading the lazy calendar first. ' +
		"The calendar chunk loads on first open, so on a slow worker the wait can time out. Add " +
		"beforeAll(warmDatePickerCalendar) from src/test-utils/date-picker. Files:",
	scan: () =>
		files
			.filter(file => {
				const source = readFileSync(file, 'utf-8');
				return PICKS_A_DAY.test(source) && !WARMS_CALENDAR.test(source);
			})
			.map(file => relative(SRC_ROOT, file).split('\\').join('/')),
	probe: () => {
		expect(PICKS_A_DAY.test("document.querySelector('[data-bits-day][data-value=\"x\"]')")).toBe(
			true
		);
		expect(WARMS_CALENDAR.test('beforeAll(warmDatePickerCalendar);')).toBe(true);
		expect(files.length, 'the .test.ts walk found almost nothing').toBeGreaterThan(100);
	}
});
