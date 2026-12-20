import { describe, expect, it } from 'vitest';
import type { VehicleFinancing } from '#lib/types/index.ts';
import {
	amortizationFor,
	emptyFinancingForm,
	emptyVehicleForm,
	financingPayload,
	loanTermsDiffer,
	optionalVehicleFields,
	payoffConfirmCopyFor,
	unitChangeDescription
} from '../vehicle-form-model.ts';

const savedLoan = {
	id: 'f1',
	vehicleId: 'v1',
	financingType: 'loan',
	provider: 'Bank',
	originalAmount: 20000,
	apr: 5,
	termMonths: 60,
	startDate: '2026-01-01',
	paymentAmount: 377,
	paymentFrequency: 'monthly',
	paymentDayOfMonth: 1,
	interestMethod: 'monthly',
	isActive: true
} as unknown as VehicleFinancing;

describe('vehicle form model', () => {
	it('sends blank optional fields as undefined and upper-cases the VIN', () => {
		const form = { ...emptyVehicleForm(), vin: 'abc123', nickname: '' };
		expect(optionalVehicleFields(form)).toEqual({
			licensePlate: undefined,
			nickname: undefined,
			vin: 'ABC123',
			initialMileage: undefined,
			purchasePrice: undefined,
			purchaseDate: undefined
		});
	});

	it('only previews amortization for a financed loan with valid terms', () => {
		const form = { ...emptyFinancingForm(), originalAmount: 12000, apr: 0, termMonths: 12 };
		expect(amortizationFor('own', form)).toBeNull();
		expect(amortizationFor('finance', { ...form, apr: Number.NaN })).toBeNull();
		const preview = amortizationFor('finance', { ...form, interestMethod: 'monthly' });
		expect(preview?.monthlyPayment).toBe(1000);
		expect(preview?.totalInterest).toBe(0);
	});

	it('keeps lease-only fields off a loan payload and loan-only fields off a lease', () => {
		const form = {
			...emptyFinancingForm(),
			provider: 'Bank',
			originalAmount: 100,
			apr: 3,
			residualValue: 50
		};
		const loan = financingPayload(form, '2026-01-01', 10);
		expect(loan.apr).toBe(3);
		expect(loan.residualValue).toBeUndefined();
		const lease = financingPayload({ ...form, financingType: 'lease' }, '2026-01-01', 10);
		expect(lease.apr).toBeUndefined();
		expect(lease.residualValue).toBe(50);
		expect(lease.paymentAmount).toBe(10);
	});

	it('notices a changed loan term against the saved financing', () => {
		const same = {
			...emptyFinancingForm(),
			originalAmount: 20000,
			apr: 5,
			termMonths: 60,
			interestMethod: 'monthly' as const
		};
		expect(loanTermsDiffer(savedLoan, same)).toBe(false);
		expect(loanTermsDiffer(savedLoan, { ...same, termMonths: 72 })).toBe(true);
	});

	it('words the payoff confirmation for the financing being ended', () => {
		expect(payoffConfirmCopyFor(null).title).toBe('');
		expect(payoffConfirmCopyFor(savedLoan).confirmLabel).toBe('Mark paid off');
		expect(payoffConfirmCopyFor({ ...savedLoan, financingType: 'lease' }).description).toContain(
			'ends the lease with Bank'
		);
	});

	it('describes only the units that changed', () => {
		const saved = {
			distanceUnit: 'miles',
			volumeUnit: 'gallons_us',
			chargeUnit: 'kwh'
		} as const;
		expect(unitChangeDescription(undefined, saved)).toBe('');
		const text = unitChangeDescription(saved, { ...saved, distanceUnit: 'kilometers' });
		expect(text).toMatch(/^You're changing distance from /);
		expect(text).not.toContain('fuel volume');
	});
});
