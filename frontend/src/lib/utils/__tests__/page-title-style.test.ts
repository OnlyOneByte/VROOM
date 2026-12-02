import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { collectSvelteFiles } from './_helpers/collect-svelte-files';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel: string) => readFileSync(join(SRC_ROOT, rel), 'utf8');

const TOP_LEVEL_PAGES = [
	'routes/dashboard/+page.svelte',
	'routes/expenses/+page.svelte',
	'routes/vehicles/+page.svelte',
	'lib/components/vehicles/VehicleHeader.svelte',
	'routes/analytics/+page.svelte',
	'routes/reminders/+page.svelte',
	'routes/insurance/+page.svelte',
	'routes/trips/+page.svelte',
	'routes/assistant/+page.svelte',
	'routes/settings/+page.svelte',
	'routes/profile/+page.svelte',
	'lib/components/admin/AdminShell.svelte'
];

const FORMS_AND_SUB_PAGES = [
	'lib/components/expenses/form/expense-form/ExpenseFormHeader.svelte',
	'lib/components/vehicles/form/VehicleForm.svelte',
	'lib/components/reminders/ReminderForm.svelte',
	'lib/components/insurance/form/InsurancePolicyForm.svelte',
	'lib/components/insurance/form/InsuranceTermForm.svelte',
	'routes/vehicles/[id]/odometer/new/+page.svelte',
	'routes/vehicles/[id]/odometer/[entryId]/edit/+page.svelte',
	'routes/settings/ai/+page.svelte',
	'routes/settings/storage/+page.svelte',
	'routes/settings/providers/[id]/edit/+page.svelte'
];

const pageHeaders = (source: string) => source.match(/<PageHeader\b[^>]*>/g) ?? [];

describe('one page-title style', () => {
	test.each(TOP_LEVEL_PAGES)('%s titles itself with the display style', file => {
		const headers = pageHeaders(read(file));
		expect(headers.length).toBeGreaterThan(0);
		for (const header of headers) expect(header).toContain('variant="display"');
	});

	test.each(FORMS_AND_SUB_PAGES)('%s, a form or sub-page, uses the default style', file => {
		const headers = pageHeaders(read(file));
		expect(headers.length).toBeGreaterThan(0);
		for (const header of headers) expect(header).not.toContain('variant="display"');
	});

	test('no page puts a label above its title', () => {
		const withEyebrow = collectSvelteFiles(SRC_ROOT)
			.filter(file => /<PageHeader\b[^>]*\beyebrow=/.test(readFileSync(file, 'utf8')))
			.map(file => relative(SRC_ROOT, file));
		expect(withEyebrow).toEqual([]);
	});
});

describe('one vehicle name', () => {
	test('only vehicle-helpers spells out "year make model"', () => {
		const handBuilt = /\$\{[\w.?]*year\} \$\{[\w.?]*make\} \$\{[\w.?]*model\}/;
		const offenders = collectSvelteFiles(SRC_ROOT)
			.filter(file => !file.includes('__tests__'))
			.filter(file => handBuilt.test(readFileSync(file, 'utf8')))
			.map(file => relative(SRC_ROOT, file));
		expect(offenders).toEqual([]);
		expect(handBuilt.test('`${v.year} ${v.make} ${v.model}`')).toBe(true);
	});
});
