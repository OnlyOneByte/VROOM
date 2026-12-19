import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { getLocale, overwriteGetLocale } from '#lib/paraglide/runtime.js';
import { categoryShortLabel, EXPENSE_CATEGORY_INFO } from '#lib/constants/expense-categories.ts';
import { CATEGORY_LABELS, getCategoryLabel } from '#lib/utils/chart-colors.ts';
import { pendingSyncNote } from '#lib/utils/sync/pending-rows.ts';
import type { Expense } from '#lib/types/index.ts';
import { deleteDescription, deleteTitle } from '../expense-delete-copy';
import ExpensesTableEmptyState from '../expenses-table/ExpensesTableEmptyState.svelte';
import PendingSyncNote from '../expenses-table/PendingSyncNote.svelte';

const englishLocale = getLocale;

describe('expenses list in Spanish', () => {
	beforeEach(() => overwriteGetLocale(() => 'es'));
	afterEach(() => {
		cleanup();
		overwriteGetLocale(englishLocale);
	});

	test('category labels follow the locale when read, not when the module loaded', () => {
		expect(CATEGORY_LABELS.fuel).toBe('Combustible y carga');
		expect(getCategoryLabel('maintenance')).toBe('Mantenimiento');
		expect(EXPENSE_CATEGORY_INFO.misc.shortLabel).toBe('Varios');
		expect(categoryShortLabel('fuel', 'electric')).toBe('Carga');
		overwriteGetLocale(englishLocale);
		expect(CATEGORY_LABELS.fuel).toBe('Fuel & charging');
	});

	test('sync notes and the delete confirmation read in Spanish', () => {
		expect(pendingSyncNote({ status: 'saving' })).toBe('Sin sincronizar');
		expect(pendingSyncNote({ status: 'failed', reachedServer: false })).toBe('No guardado');
		expect(deleteTitle()).toBe('¿Eliminar el gasto?');
		const expense = {
			id: 'e1',
			description: 'Peaje',
			category: 'misc',
			amount: 4.5,
			date: '2026-03-10T12:00:00.000Z'
		} as Expense;
		const text = deleteDescription(expense, null, 'split');
		expect(text).toContain('“Peaje”');
		expect(text).toContain('Es un gasto dividido');
		expect(text).toContain('Puedes deshacerlo durante 8 segundos.');
	});

	test('the filtered empty state and a failed save read in Spanish', () => {
		render(ExpensesTableEmptyState, {
			props: {
				hasActiveFilters: true,
				emptyTitle: '',
				emptyDescription: '',
				emptyActionLabel: '',
				emptyActionHref: '/expenses/new',
				onClearFilters: () => {}
			}
		});
		expect(screen.getByText('Ningún gasto coincide')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Quitar filtros' })).toBeInTheDocument();
		cleanup();

		render(PendingSyncNote, {
			props: {
				pending: { status: 'failed', error: 'Sin red', reachedServer: false },
				entryId: 'e1',
				returnTo: '/expenses',
				label: '4,50 € Peaje'
			}
		});
		expect(screen.getByText('No guardado: Sin red')).toBeInTheDocument();
		expect(
			screen.getByRole('button', { name: 'Reintentar guardar 4,50 € Peaje' })
		).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Descartar 4,50 € Peaje' })).toBeInTheDocument();
	});
});
