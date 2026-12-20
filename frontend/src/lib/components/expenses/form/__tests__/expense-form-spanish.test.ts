import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { getLocale, overwriteGetLocale } from '#lib/paraglide/runtime.js';
import type { Vehicle } from '#lib/types/index.ts';
import { CHARGER_TYPE_LABELS } from '#lib/types/expense.ts';
import { validateExpenseField } from '../expense-form-validation';
import { offlineQueuedMessage, submitFailureMessage } from '../expense-form/expense-submit-outcome';
import SplitConfigEditor from '../../split/SplitConfigEditor.svelte';
import PendingPhotoPreview from '../PendingPhotoPreview.svelte';

const englishLocale = getLocale;

type Ctx = Parameters<typeof validateExpenseField>[1];

const ctx = (formData: Ctx['formData']): Ctx => ({
	category: 'misc',
	vehicle: null,
	volumeUnit: 'liters',
	chargeUnit: 'kwh',
	allVehicleExpenses: [],
	formData
});

const CAMRY: Vehicle = {
	id: 'v1',
	year: 2020,
	make: 'Toyota',
	model: 'Camry',
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	createdAt: '2026-01-01T00:00:00Z',
	updatedAt: '2026-01-01T00:00:00Z'
};

describe('expense form in Spanish', () => {
	beforeEach(() => overwriteGetLocale(() => 'es'));
	afterEach(() => {
		cleanup();
		overwriteGetLocale(englishLocale);
	});

	test('validation messages follow the locale when shown', () => {
		expect(validateExpenseField('vehicleId', ctx({ vehicleId: '' }))).toBe(
			'Selecciona un vehículo'
		);
		expect(validateExpenseField('date', ctx({ date: '' }))).toBe('La fecha es obligatoria');
		overwriteGetLocale(englishLocale);
		expect(validateExpenseField('date', ctx({ date: '' }))).toBe('Date is required');
	});

	test('save outcomes and charger labels read in Spanish', () => {
		expect(offlineQueuedMessage('auth')).toBe(
			'Sesión cerrada: guardado en este dispositivo. Inicia sesión para sincronizarlo.'
		);
		expect(submitFailureMessage(new Error('x'))).toMatch(/^No se pudo guardar este gasto\. /);
		expect(CHARGER_TYPE_LABELS.home).toBe('Casa');
	});

	test('the split editor and queued photos read in Spanish', () => {
		render(SplitConfigEditor, {
			vehicles: [CAMRY, { ...CAMRY, id: 'v2', model: 'RAV4' }],
			totalAmount: 100,
			splitMethod: 'absolute',
			allocations: [
				{ vehicleId: 'v1', amount: 30 },
				{ vehicleId: 'v2', amount: 30 }
			],
			onMethodChange: vi.fn()
		});
		expect(screen.getByRole('button', { name: 'A partes iguales' })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Importe fijo' })).toBeInTheDocument();
		expect(screen.getByText('Restante')).toBeInTheDocument();
		expect(screen.getByLabelText('Importe para 2020 Toyota Camry')).toBeInTheDocument();
		cleanup();

		const file = new File(['pdf'], 'tique.pdf', { type: 'application/pdf' });
		render(PendingPhotoPreview, { files: [file], onAdd: vi.fn(), onRemove: vi.fn() });
		expect(screen.getByText('Fotos y tiques')).toBeInTheDocument();
		expect(screen.getByText('1 archivo en cola. Se subirá al guardar.')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Quitar tique.pdf' })).toBeInTheDocument();
	});
});
