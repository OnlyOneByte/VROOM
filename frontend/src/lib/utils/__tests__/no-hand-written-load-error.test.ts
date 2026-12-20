import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { collectSvelteFiles } from './_helpers/collect-svelte-files';
import { ratchet } from './_helpers/debt-ratchet';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SHARED_CARD = 'lib/components/common/LoadErrorCard.svelte';

const INLINE_FIELD_ERRORS = [
	'lib/components/expenses/form/expense-form/ExpenseDetailsSection.svelte#1',
	'lib/components/expenses/form/expense-form/ExpenseVehicleNotices.svelte#1'
];

const NOT_LOAD_ERRORS = [
	'lib/active-trip/ActiveTripBanner.svelte#1',
	'lib/active-trip/ActiveTripBanner.svelte#2',
	'lib/components/analytics/year-review/ShareYearDialog.svelte#1',
	'lib/components/charts/ChartCard.svelte#1',
	'lib/components/common/media/CameraTab.svelte#1',
	'lib/components/expenses/expenses-table/PendingSyncNote.svelte#1',
	'lib/components/expenses/expenses-table/PendingSyncNote.svelte#2',
	'lib/components/expenses/expenses-table/PendingSyncNote.svelte#3',
	'lib/components/expenses/form/ReceiptScanButton.svelte#1',
	'lib/components/sync/CachedDataNotice.svelte#1',
	'lib/components/sync/OfflineIndicator.svelte#1',
	'lib/components/sync/OfflineIndicator.svelte#2',
	'routes/+error.svelte#1',
	'routes/assistant/+page.svelte#1'
];

const RETRY_TEXT = String.raw`(?:Retry|Try again|\{m\.(?:common_retry|expf_try_again)\(\)\})`;
const RETRY_LABEL = new RegExp(String.raw`>\s*${RETRY_TEXT}\s*<`);
const RETRY_LINE = new RegExp(String.raw`^\s*${RETRY_TEXT}\s*$`);

function retrySites(source: string): number {
	return source.split('\n').filter(line => RETRY_LABEL.test(line) || RETRY_LINE.test(line)).length;
}

const files = collectSvelteFiles(SRC_ROOT)
	.map(file => ({ file, rel: relative(SRC_ROOT, file).replace(/\\/g, '/') }))
	.filter(({ rel }) => rel !== SHARED_CARD && !rel.includes('/__tests__/'));

ratchet({
	name: 'load errors use LoadErrorCard instead of a hand-written error and Retry button',
	tolerated: [...INLINE_FIELD_ERRORS, ...NOT_LOAD_ERRORS],
	guidance:
		'A new Retry or Try again button. If it retries a failed load, render LoadErrorCard ' +
		'(`compact` inside a card) with the title, the userFacingErrorMessage and onRetry, so the ' +
		'text, alert role and focus handling stay the same everywhere. If it retries something ' +
		'else (a camera, a sync, a scan, a send), add it to NOT_LOAD_ERRORS. A message inside a ' +
		'form field, whose Retry is described by that message and sits in the form flow, goes ' +
		'in INLINE_FIELD_ERRORS. New sites:',
	scan: () =>
		files.flatMap(({ file, rel }) =>
			Array.from({ length: retrySites(readFileSync(file, 'utf-8')) }, (_, i) => `${rel}#${i + 1}`)
		),
	probe: () => {
		expect(retrySites('<Button onclick={() => load()}>Retry</Button>')).toBe(1);
		expect(retrySites('<Button size="lg" onclick={retry}>\n\t\tTry again\n\t</Button>')).toBe(1);
		expect(retrySites('<span class="max-lg:sr-only">Retry</span>')).toBe(1);
		expect(retrySites('<LoaderCircle />\n\t\t\tRetrying…')).toBe(0);
		expect(retrySites('<p>Retry later if this keeps happening.</p>')).toBe(0);
		expect(files.length, 'the .svelte walk found almost nothing').toBeGreaterThan(20);
	}
});
