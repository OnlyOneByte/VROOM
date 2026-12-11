import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { InsurancePolicy, Vehicle } from '#lib/types/index.ts';
import { VEHICLES, makePolicy, settle } from './insurance-fixtures.ts';

vi.mock('$app/navigation', () => ({
	goto: () => Promise.resolve(),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn(),
	snapshot: vi.fn()
}));
vi.mock('$app/paths', async () => ({
	resolve: (await import('./insurance-fixtures.ts')).resolveRoute
}));
vi.mock('#lib/utils/navigation.ts', () => ({ gotoDynamic: () => undefined }));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showError: vi.fn(), showSuccess: vi.fn(), dismissToast: vi.fn() }
}));
const getVehicles = vi.fn<() => Promise<Vehicle[]>>();
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => getVehicles() }
}));
const getPolicy = vi.fn<(id: string) => Promise<InsurancePolicy>>();
const deletePolicy = vi.fn<(id: string) => Promise<void>>();
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: {
		getPolicy: (id: string) => getPolicy(id),
		createPolicy: vi.fn(),
		updatePolicy: vi.fn(),
		deletePolicy: (id: string) => deletePolicy(id)
	}
}));
vi.mock('#lib/components/common/date-picker.svelte', async () => ({
	default: (await import('./DatePickerStub.svelte')).default
}));

const InsurancePolicyForm = (await import('../form/InsurancePolicyForm.svelte')).default;
const { authStore } = await import('#lib/stores/auth.svelte.ts');

const source = (path: string) =>
	readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const POLICY_FORM = source('../form/InsurancePolicyForm.svelte');
const TERM_FORM = source('../form/InsuranceTermForm.svelte');
const CLAIMS = source('../ClaimsSection.svelte');

beforeEach(() => {
	vi.clearAllMocks();
	getVehicles.mockResolvedValue(VEHICLES);
	getPolicy.mockResolvedValue(makePolicy({ id: 'p9', vehicleIds: ['v1'] }));
});

afterEach(() => {
	cleanup();
	authStore.clearUser();
});

describe('Insurance forms at 375px', () => {
	test.each([
		['policy', POLICY_FORM],
		['term', TERM_FORM]
	])(
		'the %s form spaces stacked fields evenly: a 16px row gap and no extra top margins',
		(_name, form) => {
			const grids = form.match(/class="grid grid-cols-1 md:grid-cols-2[^"]*"/g) ?? [];
			expect(grids.length).toBeGreaterThan(1);
			for (const grid of grids) {
				expect(grid).toBe('class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4"');
			}
			expect(form).not.toMatch(/class="[^"]*\bmt-[1-9]/);
			const bodies = form.match(/<CardContent[^>]*>/g) ?? [];
			expect(bodies.length).toBeGreaterThan(1);
			for (const body of bodies) {
				if (body.includes('p-4')) continue;
				expect(body).toBe('<CardContent class="space-y-4">');
			}
		}
	);

	test('the policy form’s Policy details and Finance details read as headings, not field labels', async () => {
		await render(InsurancePolicyForm, { props: {} });
		await settle();
		for (const name of ['Policy details', 'Finance details']) {
			const heading = screen.getByRole('heading', { level: 3, name });
			expect(heading).toHaveClass('text-base', 'font-semibold');
		}
	});

	test('optional fields say so, and required ones keep their star', async () => {
		render(InsurancePolicyForm, { props: {} });
		await settle();
		for (const label of [
			'Notes (optional)',
			'Policy number (optional)',
			'Coverage description (optional)',
			'Agent name (optional)',
			'Premium frequency (optional)'
		]) {
			expect(screen.getByText(label)).toBeInTheDocument();
		}
		expect(screen.getByText(/^Deductible \(.+, optional\)$/)).toBeInTheDocument();
		expect(screen.getByText('Insurance company *')).toBeInTheDocument();
	});

	test('Active policy is a checkbox saved with the form, not a switch', async () => {
		render(InsurancePolicyForm, { props: {} });
		await settle();
		expect(screen.getByRole('checkbox', { name: 'Active policy' })).toBeInTheDocument();
		expect(screen.queryByRole('switch')).toBeNull();
	});

	test('in the demo garage Delete looks and reads like the disabled save, and opens nothing', async () => {
		authStore.setUser({
			id: 'demo-garage',
			email: 'demo-garage@vroom.invalid',
			displayName: 'Demo',
			createdAt: '2026-01-01T00:00:00Z',
			updatedAt: '2026-01-01T00:00:00Z',
			demo: true
		});
		render(InsurancePolicyForm, { props: { policyId: 'p9' } });
		await settle();

		const del = screen.getByRole('button', { name: /Delete/ });
		const save = screen.getByRole('button', { name: /Update policy/ });
		for (const button of [del, save]) {
			expect(button).toHaveAttribute('aria-disabled', 'true');
			expect(button).not.toBeDisabled();
			expect(button).toHaveAccessibleDescription('Saving is off in the demo garage.');
		}
		await fireEvent.click(del);
		await settle();
		expect(screen.queryByRole('alertdialog')).toBeNull();
		expect(deletePolicy).not.toHaveBeenCalled();
	});

	test('the term form’s section titles are headings, and none carries a lone icon', () => {
		expect(TERM_FORM).not.toMatch(/FileText/);
		for (const title of [
			'Coverage period',
			'Finance details',
			'Covered vehicles',
			'Policy details'
		]) {
			expect(TERM_FORM).toContain(`<CardTitle level={2}>${title}</CardTitle>`);
		}
	});

	test('the covered-vehicles box draws the same strong border as the fields', () => {
		expect(POLICY_FORM).not.toMatch(/border-input/);
		expect(TERM_FORM).not.toMatch(/border-input/);
	});

	test('the claims list draws rules between claims and above them, but none under the last one', () => {
		expect(CLAIMS).toContain('divide-y divide-border border-t border-border');
		expect(CLAIMS).not.toMatch(/divide-y divide-border border-y/);
	});

	test('the date pickers in both forms use the inputs’ 16px text on a phone', () => {
		for (const form of [POLICY_FORM, TERM_FORM]) {
			const pickers = form.match(
				/class=\{cn\('text-base md:text-sm', errors\.(start|end)Date && 'border-destructive'\)\}/g
			);
			expect(pickers).toHaveLength(2);
		}
	});

	test('the premium frequency dropdowns use the inputs’ 16px text on a phone', () => {
		for (const form of [POLICY_FORM, TERM_FORM]) {
			expect(form).toContain(
				'<Select.Trigger id="premium-frequency" class="w-full text-base md:text-sm">'
			);
		}
	});
});
