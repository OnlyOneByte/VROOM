import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { appStore } from '#lib/stores/app.svelte.ts';
import { BACK_DRAFTS_KEY } from '#lib/utils/offline-owner.ts';
import { emptyReminderDraft } from '#lib/utils/reminder-form-model.ts';
import { makeVehicle } from '../reminder-form/__tests__/reminder-form-fixtures.ts';

vi.mock('$app/navigation', () => ({
	afterNavigate: vi.fn(),
	beforeNavigate: vi.fn(),
	goto: vi.fn(),
	snapshot: (options: { id: string; restore: (key: string) => void }) => {
		if (options.id === 'reminder-form') options.restore('k1');
	}
}));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { user: { id: 'user-a' } } }));
vi.mock('#lib/utils/navigation.ts', () => ({ gotoDynamic: vi.fn() }));

const ReminderForm = (await import('../ReminderForm.svelte')).default;

afterEach(() => {
	cleanup();
	sessionStorage.clear();
});

describe('ReminderForm opened with Back', () => {
	test('a new reminder form shows the draft kept when the user left it', () => {
		const vehicles = [makeVehicle('v1')];
		const draft = { ...emptyReminderDraft(vehicles, new Date()), name: 'Tyres' };
		sessionStorage.setItem(
			BACK_DRAFTS_KEY,
			JSON.stringify({ k1: ['user-a', JSON.stringify(draft)] })
		);

		render(ReminderForm, { props: { reminder: null, vehicles, returnTo: '/reminders' } });

		expect(screen.getByLabelText('Name *')).toHaveValue('Tyres');
		expect(appStore.notifications).toEqual([]);
	});
});
