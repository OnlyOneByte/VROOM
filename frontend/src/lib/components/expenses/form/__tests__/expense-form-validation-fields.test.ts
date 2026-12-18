import { describe, expect, test } from 'vitest';
import type { Vehicle } from '#lib/types/index.ts';
import { validateExpenseField } from '../expense-form-validation';

type Ctx = Parameters<typeof validateExpenseField>[1];

function ctx(over: Partial<Ctx> = {}): Ctx {
	return {
		category: 'misc',
		vehicle: null,
		volumeUnit: 'liters',
		chargeUnit: 'kwh',
		allVehicleExpenses: [],
		formData: {},
		...over
	} as Ctx;
}

describe('validateExpenseField — required selects', () => {
	test('vehicleId: empty → "Please select a vehicle"; present → null', () => {
		expect(validateExpenseField('vehicleId', ctx({ formData: { vehicleId: '' } }))).toBe(
			'Please select a vehicle'
		);
		expect(validateExpenseField('vehicleId', ctx({ formData: { vehicleId: 'v1' } }))).toBeNull();
	});

	test('category: empty → "Please select a category"; present → null', () => {
		expect(validateExpenseField('category', ctx({ formData: { category: '' } }))).toBe(
			'Please select a category'
		);
		expect(validateExpenseField('category', ctx({ formData: { category: 'fuel' } }))).toBeNull();
	});

	test('tags is never validated here (returns null immediately)', () => {
		expect(validateExpenseField('tags', ctx({ formData: { tags: ['a', 'b'] } }))).toBeNull();
	});
});

describe('validateExpenseField — amount bounds', () => {
	test('zero / negative / empty → "Amount must be greater than 0"', () => {
		expect(validateExpenseField('amount', ctx({ formData: { amount: '0' } }))).toBe(
			'Amount must be greater than 0'
		);
		expect(validateExpenseField('amount', ctx({ formData: { amount: '-5' } }))).toBe(
			'Amount must be greater than 0'
		);
		expect(validateExpenseField('amount', ctx({ formData: { amount: '' } }))).toBe(
			'Amount must be greater than 0'
		);
	});

	test('the API cap: 1,000,000 passes, anything over it gets the API sentence', () => {
		expect(validateExpenseField('amount', ctx({ formData: { amount: '1000000' } }))).toBeNull();
		expect(validateExpenseField('amount', ctx({ formData: { amount: '999999.01' } }))).toBeNull();
		expect(validateExpenseField('amount', ctx({ formData: { amount: '1000000.01' } }))).toBe(
			'Amount must be 1,000,000 or less'
		);
	});

	test('more than 2 decimals → the API sentence; 1 or 2 decimals pass', () => {
		expect(validateExpenseField('amount', ctx({ formData: { amount: '12.345' } }))).toBe(
			'Amount can have at most 2 decimal places'
		);
		expect(validateExpenseField('amount', ctx({ formData: { amount: '0.29' } }))).toBeNull();
		expect(validateExpenseField('amount', ctx({ formData: { amount: '19.9' } }))).toBeNull();
	});

	test('a 3-decimal currency takes thousandths and refuses a fourth digit', () => {
		const bhd = (amount: string) => ctx({ currency: 'BHD', formData: { amount } });
		expect(validateExpenseField('amount', bhd('12.345'))).toBeNull();
		expect(validateExpenseField('amount', bhd('12.3456'))).toBe(
			'Amount can have at most 3 decimal places'
		);
	});

	test("a shared car checks decimals in its owner's currency, not the viewer's", () => {
		const yenCar = { id: 'v1', ownerCurrency: 'JPY' } as Vehicle;
		const dollarCar = { id: 'v2', ownerCurrency: 'USD' } as Vehicle;
		const amount = { amount: '12.50' };
		expect(validateExpenseField('amount', ctx({ vehicle: yenCar, formData: amount }))).toBe(
			'Amount must be a whole number'
		);
		expect(
			validateExpenseField('amount', ctx({ vehicle: dollarCar, formData: amount }))
		).toBeNull();
	});

	test("a split checks decimals in the split cars' owner currency", () => {
		const dollarCar = { id: 'v2', ownerCurrency: 'USD' } as Vehicle;
		const amount = { amount: '12.50' };
		expect(
			validateExpenseField('amount', ctx({ vehicle: dollarCar, currency: 'JPY', formData: amount }))
		).toBe('Amount must be a whole number');
		expect(
			validateExpenseField('amount', ctx({ vehicle: null, currency: 'USD', formData: amount }))
		).toBeNull();
	});

	test('a normal positive amount → null', () => {
		expect(validateExpenseField('amount', ctx({ formData: { amount: '42.50' } }))).toBeNull();
	});
});

describe('validateExpenseField — volume gating (fuel + non-electric only)', () => {
	test('non-fuel category skips volume entirely (null even when empty)', () => {
		expect(
			validateExpenseField('volume', ctx({ category: 'misc', formData: { volume: '' } }))
		).toBeNull();
	});

	test('fuel + liquid fuel: empty/zero → unit-labelled "required"; >1000 → "too large"; normal → null', () => {
		const base = { category: 'fuel', volumeUnit: 'liters' as const };
		expect(
			validateExpenseField(
				'volume',
				ctx({ ...base, formData: { fuelType: 'regular', volume: '' } })
			)
		).toContain('required for fuel expenses');
		expect(
			validateExpenseField(
				'volume',
				ctx({ ...base, formData: { fuelType: 'regular', volume: '2000' } })
			)
		).toContain('seems too large');
		expect(
			validateExpenseField(
				'volume',
				ctx({ ...base, formData: { fuelType: 'regular', volume: '40' } })
			)
		).toBeNull();
	});

	test('fuel + ELECTRIC fuelType skips volume (it routes to charge instead)', () => {
		expect(
			validateExpenseField(
				'volume',
				ctx({ category: 'fuel', formData: { fuelType: 'Electric', volume: '' } })
			)
		).toBeNull();
	});
});

describe('validateExpenseField — charge gating (fuel + electric only)', () => {
	test('fuel + electric: empty/zero → "required for charging"; >1000 → "too large"; normal → null', () => {
		const base = { category: 'fuel', chargeUnit: 'kwh' as const };
		expect(
			validateExpenseField(
				'charge',
				ctx({ ...base, formData: { fuelType: 'Electric', charge: '' } })
			)
		).toContain('required for charging expenses');
		expect(
			validateExpenseField(
				'charge',
				ctx({ ...base, formData: { fuelType: 'Electric', charge: '5000' } })
			)
		).toContain('seems too large');
		expect(
			validateExpenseField(
				'charge',
				ctx({ ...base, formData: { fuelType: 'Electric', charge: '60' } })
			)
		).toBeNull();
	});

	test('fuel + liquid fuelType skips charge (it routes to volume instead)', () => {
		expect(
			validateExpenseField(
				'charge',
				ctx({ category: 'fuel', formData: { fuelType: 'regular', charge: '' } })
			)
		).toBeNull();
	});
});

describe('validateExpenseField — fuelType length', () => {
	test('over 50 chars → error; within → null', () => {
		expect(validateExpenseField('fuelType', ctx({ formData: { fuelType: 'x'.repeat(51) } }))).toBe(
			'Fuel type must be 50 characters or less'
		);
		expect(validateExpenseField('fuelType', ctx({ formData: { fuelType: 'premium' } }))).toBeNull();
	});
});

describe('validateMileage (via the mileage field) — odometer order', () => {
	const fuelVehicle = { initialMileage: 10000 } as Vehicle;

	test('a non-fuel mileage is optional but, once entered, must fit between the entries around it', () => {
		const history = [
			{ id: 'a', date: '2026-01-01T12:00:00.000Z', mileage: 10_000 },
			{ id: 'b', date: '2026-03-01T12:00:00.000Z', mileage: 12_000 }
		];
		const misc = (mileage: string) =>
			validateExpenseField(
				'mileage',
				ctx({
					category: 'misc',
					allVehicleExpenses: history,
					formData: { mileage, date: '2026-02-01' }
				})
			);
		expect(misc('')).toBeNull();
		expect(misc('0')).toBe('Mileage must be greater than 0');
		expect(misc('11000')).toBeNull();
		expect(misc('9000')).toBe('Mileage must be greater than 10,000 (from earlier entry)');
		expect(misc('12500')).toBe('Mileage must be less than 12,000 (from later entry)');
	});

	test('fuel: empty/zero mileage is required', () => {
		expect(
			validateExpenseField('mileage', ctx({ category: 'fuel', formData: { mileage: '0' } }))
		).toBe('Mileage required for fuel expenses');
	});

	test('below the vehicle initialMileage is rejected', () => {
		expect(
			validateExpenseField(
				'mileage',
				ctx({ category: 'fuel', vehicle: fuelVehicle, formData: { mileage: '9000' } })
			)
		).toBe('Mileage cannot be less than initial mileage');
	});

	test('must exceed the reading on the nearest earlier day', () => {
		const c = ctx({
			category: 'fuel',
			vehicle: fuelVehicle,
			formData: { mileage: '20000', date: '2024-06-01' },
			allVehicleExpenses: [{ id: 'e1', date: '2024-05-01', mileage: 25000 }]
		});
		expect(validateExpenseField('mileage', c)).toContain('must be greater than 25,000');
	});

	test('must be below the reading on the nearest later day', () => {
		const c = ctx({
			category: 'fuel',
			vehicle: fuelVehicle,
			formData: { mileage: '30000', date: '2024-06-01' },
			allVehicleExpenses: [{ id: 'e1', date: '2024-07-01', mileage: 28000 }]
		});
		expect(validateExpenseField('mileage', c)).toContain('must be less than 28,000');
	});

	test('a strictly-increasing reading between neighbors passes', () => {
		const c = ctx({
			category: 'fuel',
			vehicle: fuelVehicle,
			formData: { mileage: '26000', date: '2024-06-01' },
			allVehicleExpenses: [
				{ id: 'e1', date: '2024-05-01', mileage: 25000 },
				{ id: 'e2', date: '2024-07-01', mileage: 27000 }
			]
		});
		expect(validateExpenseField('mileage', c)).toBeNull();
	});

	test('the row being edited (matching expenseId) is excluded from the neighbor checks', () => {
		const c = ctx({
			category: 'fuel',
			vehicle: fuelVehicle,
			expenseId: 'self',
			formData: { mileage: '26000', date: '2024-06-01' },
			allVehicleExpenses: [{ id: 'self', date: '2024-05-01', mileage: 99999 }]
		});
		expect(validateExpenseField('mileage', c)).toBeNull();
	});
});
