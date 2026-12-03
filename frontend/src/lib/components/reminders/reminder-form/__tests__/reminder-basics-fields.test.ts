import { afterEach, describe, expect, test } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import ReminderBasicsFields from '../ReminderBasicsFields.svelte';
import { ReminderFormState } from '../reminder-form-state.svelte';

afterEach(() => cleanup());

describe('ReminderBasicsFields', () => {
	test('Name comes first, and every field is marked required', () => {
		const form = new ReminderFormState();
		const { container } = render(ReminderBasicsFields, { props: { form } });
		const labels = [...container.querySelectorAll('label')].map(l => l.textContent?.trim());
		expect(labels).toEqual(['Name *', 'Type *', 'Trigger when *']);
	});

	test('each select is described by its one-line helper', () => {
		const form = new ReminderFormState();
		render(ReminderBasicsFields, { props: { form } });
		expect(screen.getByText('Reminds you when it’s due.').id).toBe('reminder-type-help');
		expect(screen.getByText('Due on a repeating date.').id).toBe('reminder-trigger-help');
		expect(document.getElementById('reminder-type')).toHaveAttribute(
			'aria-describedby',
			'reminder-type-help'
		);
		expect(document.getElementById('reminder-trigger-mode')).toHaveAttribute(
			'aria-describedby',
			'reminder-trigger-help'
		);
	});
});
