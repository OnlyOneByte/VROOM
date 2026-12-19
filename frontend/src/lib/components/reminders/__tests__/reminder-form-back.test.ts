import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { BACK_DRAFTS_KEY } from '#lib/utils/offline-owner.ts';
import { emptyReminderDraft, type ReminderDraft } from '#lib/utils/reminder-form-model.ts';
import { makeVehicle } from '../reminder-form/__tests__/reminder-form-fixtures.ts';

vi.mock('$app/navigation', () => ({
	afterNavigate: vi.fn(),
	beforeNavigate: vi.fn(),
	goto: vi.fn(),
	snapshot: (options: { id: string; restore: (key: string) => void }) => {
		if (options.id === 'reminder-form') options.restore('k1');
	}
}));
vi.mock('#lib/stores/auth.svelte.ts', () => ({
	authStore: { user: { id: 'user-a' } },
	onSignOut: vi.fn()
}));
vi.mock('#lib/utils/navigation.ts', () => ({ gotoDynamic: vi.fn() }));

const ReminderForm = (await import('../ReminderForm.svelte')).default;

function keep(vehicles: Vehicle[], change: Partial<ReminderDraft>): void {
	const draft = { ...emptyReminderDraft(vehicles, new Date()), ...change };
	sessionStorage.setItem(
		BACK_DRAFTS_KEY,
		JSON.stringify({ k1: ['user-a', JSON.stringify(draft)] })
	);
}

afterEach(() => {
	cleanup();
	sessionStorage.clear();
	appStore.clearNotifications();
});

describe('ReminderForm opened with Back', () => {
	test('a new reminder form shows the draft kept when the user left it', () => {
		const vehicles = [makeVehicle('v1')];
		keep(vehicles, { name: 'Tyres' });

		render(ReminderForm, { props: { reminder: null, vehicles, returnTo: '/reminders' } });

		expect(screen.getByLabelText('Name *')).toHaveValue('Tyres');
		expect(appStore.notifications).toEqual([]);
	});

	test('a kept draft from today cleared by the user takes Start again', async () => {
		const vehicles = [makeVehicle('v1')];
		const today = emptyReminderDraft(vehicles, new Date()).startDate;
		keep(vehicles, { name: 'Tyres', startDate: today });
		const props = { reminder: null, vehicles, returnTo: '/reminders' };
		const { rerender } = render(ReminderForm, { props });
		await fireEvent.input(screen.getByLabelText('Name *'), { target: { value: '' } });

		await rerender({ ...props, presetQuery: '?name=Oil' });

		expect(screen.getByLabelText('Name *')).toHaveValue('Oil');
		expect(appStore.notifications).toEqual([]);
	});

	test('a kept draft from an earlier day still holds its date after the name is cleared', async () => {
		const vehicles = [makeVehicle('v1')];
		keep(vehicles, { name: 'Tyres', startDate: '2020-01-06' });
		const props = { reminder: null, vehicles, returnTo: '/reminders' };
		const { rerender } = render(ReminderForm, { props });
		await fireEvent.input(screen.getByLabelText('Name *'), { target: { value: '' } });

		await rerender({ ...props, presetQuery: '?name=Oil' });

		expect(screen.getByLabelText('Name *')).toHaveValue('');
		expect(appStore.notifications.map(n => n.message)).toEqual([
			'Kept what you typed. Clear the form, then choose Start again.'
		]);
	});

	test('a kept expense draft uses its car currency', () => {
		const vehicles = [makeVehicle('v1', { ownerCurrency: 'JPY' })];
		keep(vehicles, { kind: 'expense', name: 'Tyres', expenseAmount: '5000' });

		render(ReminderForm, { props: { reminder: null, vehicles, returnTo: '/reminders' } });

		expect(document.getElementById('reminder-expense-amount')).toHaveAttribute('step', '1');
	});
});
