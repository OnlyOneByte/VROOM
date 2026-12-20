import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { getLocale, overwriteGetLocale } from '#lib/paraglide/runtime.js';
import type { ReminderWithVehicles } from '#lib/types/index.ts';
import DashboardHero from '../DashboardHero.svelte';
import NeedsAttentionCard from '../NeedsAttentionCard.svelte';
import { attentionItems, noPerDistanceReason, PERIOD_PHRASES } from '../dashboard-data';

const englishLocale = getLocale;
const NOW = new Date(2026, 10, 23, 12).getTime();

describe('dashboard in Spanish', () => {
	beforeEach(() => overwriteGetLocale(() => 'es'));
	afterEach(() => {
		cleanup();
		overwriteGetLocale(englishLocale);
	});

	test('period phrases follow the locale when read', () => {
		expect(PERIOD_PHRASES['30d'].label).toBe('Gastado en los últimos 30 días');
		expect(PERIOD_PHRASES['30d'].chip).toBe('30 días');
		expect(noPerDistanceReason(PERIOD_PHRASES.all.chip)).not.toBe(
			noPerDistanceReason(PERIOD_PHRASES['30d'].chip)
		);
	});

	test('the hero shows the period spend and its change in Spanish', () => {
		const { container } = render(DashboardHero, {
			props: {
				period: '30d',
				total: 624.04,
				previousTotal: 664,
				buckets: { ownership: 372.86, energy: 168.19, upkeep: 82.99 },
				runningPerDistance: 0.21,
				distanceLabel: 'mi',
				isLoading: false,
				onPeriodChange: () => {}
			}
		});

		expect(screen.getByText('Gastado en los últimos 30 días')).toBeInTheDocument();
		const text = container.textContent?.replace(/\s+/g, ' ') ?? '';
		expect(text).toContain('Un 6 % menos que los 30 días anteriores');
		expect(screen.getByRole('combobox', { name: 'Periodo: 30 días' })).toBeInTheDocument();
	});

	test('reminder details and the attention card read in Spanish', () => {
		const reminders = [
			{
				reminder: {
					id: 'm1',
					name: 'Aceite',
					isActive: true,
					nextDueDate: null,
					nextDueOdometer: 45000
				},
				vehicleIds: ['v1'],
				mileageDue: true
			}
		] as unknown as ReminderWithVehicles[];

		const items = attentionItems(reminders, [], () => 'Coche', String, NOW);
		expect(items[0]?.detail).toMatch(/^Alcanzados /);

		render(NeedsAttentionCard, { props: { items, showAll: true } });
		expect(screen.getByText('Para ti')).toBeInTheDocument();
		expect(screen.getByText('Vencido')).toBeInTheDocument();
	});
});
