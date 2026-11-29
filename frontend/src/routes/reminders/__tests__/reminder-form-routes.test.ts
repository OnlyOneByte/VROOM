import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';

const { pageState, received } = vi.hoisted(() => ({
	pageState: { params: {} as Record<string, string> },
	received: [] as Array<Record<string, unknown>>
}));

vi.mock('$app/state', () => ({ page: pageState }));
vi.mock('#lib/components/reminders/ReminderFormPage.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		received.push({ reminderId: props['reminderId'], returnTo: props['returnTo'] });
	}
}));

afterEach(() => {
	cleanup();
	received.length = 0;
});

describe('reminder form routes', () => {
	test('/reminders/new opens a blank form that returns to Reminders', async () => {
		const NewPage = (await import('../new/+page.svelte')).default;
		render(NewPage);
		expect(received).toEqual([{ reminderId: undefined, returnTo: '/reminders' }]);
	});

	test('/reminders/[id]/edit opens that reminder and returns to Reminders', async () => {
		pageState.params = { id: 'r42' };
		const EditPage = (await import('../[id]/edit/+page.svelte')).default;
		render(EditPage);
		expect(received).toEqual([{ reminderId: 'r42', returnTo: '/reminders' }]);
	});
});
