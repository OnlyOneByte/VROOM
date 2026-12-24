import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	amountPlaceholder,
	amountStep,
	capitalize,
	currencyFractionDigits,
	currentLocale,
	dateOnlyToISO,
	formatCompactRelativeTime,
	formatCurrency,
	formatDate,
	formatBytes,
	fromMinor,
	minorUnitScale,
	toMinor,
	formatNumber,
	formatNumberUpTo,
	formatRate,
	formatRelativeTime,
	getCurrencySymbol,
	plainDecimal,
	padAmountInput,
	toAmountInput,
	toDateInputValue
} from '#lib/utils/formatters.ts';

describe('formatRate (a mileage rate with the decimals it has)', () => {
	test.each([
		[0.67, 'USD', '$0.67'],
		[0.4163, 'USD', '$0.4163'],
		[1, 'USD', '$1.00'],
		[300, 'KRW', '₩300'],
		[804.672, 'KRW', '₩804.672'],
		[0.00002485, 'USD', '$0.000025']
	])('%s %s reads %s', (rate, currency, expected) => {
		expect(formatRate(rate, currency)).toBe(expected);
	});
});

describe('plainDecimal', () => {
	test.each([
		[0.0000001, '0.0000001'],
		[0.4163, '0.4163'],
		[1234567.5, '1234567.5'],
		[300, '300'],
		[1e-21, '0.000000000000000000001'],
		[1.5e-25, '0.00000000000000000000000015'],
		[0.0000000000000000000123456789, '0.0000000000000000000123456789']
	])('%s is written as %s, never with an exponent or grouping', (value, expected) => {
		expect(plainDecimal(value)).toBe(expected);
	});

	test('a browser that allows only 20 decimals still shows the rate, to 20 decimals', () => {
		const real = Number.prototype.toLocaleString;
		const capped = vi.spyOn(Number.prototype, 'toLocaleString').mockImplementation(function (
			this: number,
			locales,
			options
		) {
			if ((options?.maximumFractionDigits ?? 0) > 20) {
				throw new RangeError('maximumFractionDigits value is out of range.');
			}
			return real.call(this, locales, options);
		});
		try {
			expect(plainDecimal(0.4163)).toBe('0.4163');
			expect(plainDecimal(0.0000000000000000000123456789)).toBe('0.00000000000000000001');
		} finally {
			capped.mockRestore();
		}
	});
});

describe('formatCurrency', () => {
	test('defaults to USD with 2 decimals', () => {
		expect(formatCurrency(50)).toBe('$50.00');
	});

	test('renders the EUR symbol, not a dollar sign', () => {
		const out = formatCurrency(50, 'EUR');
		expect(out).toContain('€');
		expect(out).not.toContain('$');
	});

	test('renders the GBP symbol, not a dollar sign', () => {
		const out = formatCurrency(50, 'GBP');
		expect(out).toContain('£');
		expect(out).not.toContain('$');
	});

	test('honors a custom fraction-digit count (fuel price-per-unit)', () => {
		expect(formatCurrency(3.499, 'USD', 3)).toBe('$3.499');
		expect(formatCurrency(3.5, 'EUR', 3)).toContain('3.500');
	});

	test('still defaults to 2 decimals when fractionDigits is omitted', () => {
		expect(formatCurrency(3.499)).toBe('$3.50');
	});
});

describe('getCurrencySymbol', () => {
	test('returns the bare symbol, not a formatted amount', () => {
		expect(getCurrencySymbol('USD')).toBe('$');
	});

	test('follows the requested currency (€ / £, never $ for non-USD)', () => {
		expect(getCurrencySymbol('EUR')).toBe('€');
		expect(getCurrencySymbol('GBP')).toBe('£');
		expect(getCurrencySymbol('EUR')).not.toContain('$');
	});

	test('falls back to the raw code when there is no distinct symbol', () => {
		expect(getCurrencySymbol('CHF')).toBe('CHF');
	});
});

describe('dateOnlyToISO', () => {
	test('preserves the calendar day through a formatDate round-trip', () => {
		expect(formatDate(dateOnlyToISO('2024-03-15'))).toBe('Mar 15, 2024');
		expect(formatDate(dateOnlyToISO('2024-01-01'))).toBe('Jan 1, 2024');
		expect(formatDate(dateOnlyToISO('2024-12-31'))).toBe('Dec 31, 2024');
	});

	test('anchors at noon local time (not midnight)', () => {
		const d = new Date(dateOnlyToISO('2024-06-15'));
		expect(d.getHours()).toBe(12);
		expect(d.getFullYear()).toBe(2024);
		expect(d.getMonth()).toBe(5);
		expect(d.getDate()).toBe(15);
	});

	test('falls back to now for empty/invalid input', () => {
		expect(() => new Date(dateOnlyToISO('')).toISOString()).not.toThrow();
		expect(Number.isNaN(new Date(dateOnlyToISO(undefined)).getTime())).toBe(false);
	});
});

describe('toDateInputValue — LOCAL date → YYYY-MM-DD input value', () => {
	test('formats a Date to its LOCAL calendar date (zero-padded)', () => {
		expect(toDateInputValue(new Date(2024, 2, 5, 8, 30))).toBe('2024-03-05');
		expect(toDateInputValue(new Date(2024, 0, 1, 0, 0))).toBe('2024-01-01');
		expect(toDateInputValue(new Date(2024, 11, 31, 23, 59))).toBe('2024-12-31');
	});

	test('zero-pads single-digit month and day', () => {
		expect(toDateInputValue(new Date(2025, 6, 9, 12))).toBe('2025-07-09');
	});

	test('keeps a plain calendar date as that day west of UTC', () => {
		const zone = process.env['TZ'];
		process.env['TZ'] = 'America/New_York';
		try {
			expect(toDateInputValue('2026-03-10')).toBe('2026-03-10');
		} finally {
			if (zone === undefined) delete process.env['TZ'];
			else process.env['TZ'] = zone;
		}
	});

	test('round-trips with dateOnlyToISO in EVERY timezone (the noon-local anchor)', () => {
		for (const dateOnly of ['2024-03-15', '2024-01-01', '2024-12-31', '2024-02-29']) {
			expect(toDateInputValue(dateOnlyToISO(dateOnly))).toBe(dateOnly);
		}
	});

	test('accepts an ISO string input (the stored-date call sites pass strings)', () => {
		const stored = new Date(2024, 5, 15, 12, 0, 0).toISOString();
		expect(toDateInputValue(stored)).toBe('2024-06-15');
	});
});

describe('capitalize — extracted from 5 hand-rolled sites', () => {
	test('upper-cases the first character, leaving the rest unchanged', () => {
		expect(capitalize('loan')).toBe('Loan');
		expect(capitalize('monthly')).toBe('Monthly');
		expect(capitalize('lease')).toBe('Lease');
	});

	test('is a no-op on an empty string and leaves an already-capitalized word', () => {
		expect(capitalize('')).toBe('');
		expect(capitalize('Owned')).toBe('Owned');
	});

	test('only touches the first character (does not lower-case the rest)', () => {
		expect(capitalize('mDY')).toBe('MDY');
	});
});

describe('formatNumber', () => {
	test('formats with the default 2 decimals', () => {
		expect(formatNumber(1234.5)).toBe('1,234.50');
	});

	test('honors a custom decimal count (0 → integer, 3 → fuel-price style)', () => {
		expect(formatNumber(1234.567, 0)).toBe('1,235');
		expect(formatNumber(3.4, 3)).toBe('3.400');
	});
});

describe('formatDate', () => {
	const SHORT_MONTHS = [
		'Jan',
		'Feb',
		'Mar',
		'Apr',
		'May',
		'Jun',
		'Jul',
		'Aug',
		'Sep',
		'Oct',
		'Nov',
		'Dec'
	];

	test('renders a Date as "Mon D, YYYY" (en-US short month)', () => {
		expect(formatDate(new Date(2024, 2, 15, 12))).toBe('Mar 15, 2024');
	});

	test('accepts an ISO string carrying an explicit instant', () => {
		expect(formatDate(new Date(2024, 2, 15, 12).toISOString())).toBe('Mar 15, 2024');
	});

	test('renders the LOCAL calendar day of an instant, not the UTC one', () => {
		for (const iso of ['2024-03-15T00:30:00.000Z', '2024-03-15T23:30:00.000Z']) {
			const local = new Date(iso);
			expect(formatDate(iso)).toBe(
				`${SHORT_MONTHS[local.getMonth()]} ${local.getDate()}, ${local.getFullYear()}`
			);
		}
	});
});

describe('formatRelativeTime — local calendar days, host-independent', () => {
	const NOW = new Date(2024, 5, 15, 12, 0, 0);
	const daysAgo = (n: number) => new Date(2024, 5, 15 - n, 12, 0, 0);

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test('null → "Never"', () => {
		expect(formatRelativeTime(null)).toBe('Never');
	});

	test('the day/week/month/year buckets', () => {
		expect(formatRelativeTime(daysAgo(0))).toBe('Today');
		expect(formatRelativeTime(daysAgo(1))).toBe('Yesterday');
		expect(formatRelativeTime(daysAgo(3))).toBe('3 days ago');
		expect(formatRelativeTime(daysAgo(14))).toBe('2 weeks ago');
		expect(formatRelativeTime(daysAgo(60))).toBe('2 months ago');
		expect(formatRelativeTime(daysAgo(400))).toBe('1 year ago');
	});

	test('singular grammar at each bucket boundary', () => {
		expect(formatRelativeTime(daysAgo(7))).toBe('1 week ago');
		expect(formatRelativeTime(daysAgo(13))).toBe('1 week ago');
		expect(formatRelativeTime(daysAgo(30))).toBe('1 month ago');
		expect(formatRelativeTime(daysAgo(59))).toBe('1 month ago');
		expect(formatRelativeTime(daysAgo(365))).toBe('1 year ago');
	});

	test('a future date clamps to "Today" (the Math.max(0, …) guard, not a negative bucket)', () => {
		expect(formatRelativeTime(new Date(2024, 5, 20, 12, 0, 0))).toBe('Today');
	});

	test('accepts an ISO string as well as a Date', () => {
		expect(formatRelativeTime(daysAgo(1).toISOString())).toBe('Yesterday');
	});

	test('last night is "Yesterday" even when fewer than 24 hours have passed', () => {
		vi.setSystemTime(new Date(2024, 5, 15, 8, 0, 0));
		expect(formatRelativeTime(new Date(2024, 5, 14, 23, 30, 0))).toBe('Yesterday');
		vi.setSystemTime(new Date(2024, 5, 15, 0, 5, 0));
		expect(formatRelativeTime(new Date(2024, 5, 14, 23, 55, 0))).toBe('Yesterday');
	});

	test('earlier the same day is "Today" even near a full day ago', () => {
		vi.setSystemTime(new Date(2024, 5, 15, 23, 59, 0));
		expect(formatRelativeTime(new Date(2024, 5, 15, 0, 1, 0))).toBe('Today');
	});

	test('two calendar days back is "2 days ago" even when fewer than 48 hours have passed', () => {
		vi.setSystemTime(new Date(2024, 5, 15, 1, 0, 0));
		expect(formatRelativeTime(new Date(2024, 5, 13, 23, 0, 0))).toBe('2 days ago');
	});

	test('the week bucket starts on the seventh calendar day back', () => {
		vi.setSystemTime(new Date(2024, 5, 15, 1, 0, 0));
		expect(formatRelativeTime(new Date(2024, 5, 8, 23, 0, 0))).toBe('1 week ago');
		expect(formatRelativeTime(new Date(2024, 5, 9, 0, 0, 0))).toBe('6 days ago');
	});

	test('a date-only string reads as that local calendar day', () => {
		expect(formatRelativeTime('2024-06-15')).toBe('Today');
		expect(formatRelativeTime('2024-06-14')).toBe('Yesterday');
	});

	test.each([
		['US', 2, 5],
		['EU', 2, 28],
		['NZ', 8, 26]
	])('a week spanning the %s spring-forward night is still "1 week ago"', (_zone, month, day) => {
		vi.setSystemTime(new Date(2024, month, day + 7, 0, 30, 0));
		expect(formatRelativeTime(new Date(2024, month, day, 0, 30, 0))).toBe('1 week ago');
	});
});

describe('formatCompactRelativeTime', () => {
	const MIN = 60000;

	test('null → "Never"', () => {
		expect(formatCompactRelativeTime(null)).toBe('Never');
	});

	test('the minute/hour/day buckets', () => {
		expect(formatCompactRelativeTime(new Date(Date.now() - 30 * 1000))).toBe('Just now');
		expect(formatCompactRelativeTime(new Date(Date.now() - 5 * MIN))).toBe('5m ago');
		expect(formatCompactRelativeTime(new Date(Date.now() - 3 * 60 * MIN))).toBe('3h ago');
		expect(formatCompactRelativeTime(new Date(Date.now() - 2 * 24 * 60 * MIN))).toBe('2d ago');
	});

	test('a future date clamps to "Just now" (the Math.max(0, …) guard)', () => {
		expect(formatCompactRelativeTime(new Date(Date.now() + 10 * MIN))).toBe('Just now');
	});
});

describe('locale and currency decimals', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test('uses the browser language as the locale', () => {
		vi.spyOn(navigator, 'language', 'get').mockReturnValue('de-DE');
		expect(currentLocale()).toBe('de-DE');
		expect(formatNumber(1234.5, 1)).toBe('1.234,5');
	});

	test('falls back to en-US when the browser reports no language', () => {
		vi.spyOn(navigator, 'language', 'get').mockReturnValue('');
		expect(currentLocale()).toBe('en-US');
	});

	test("reads each currency's decimal places from the pinned no-decimals list", () => {
		expect(currencyFractionDigits('USD')).toBe(2);
		expect(currencyFractionDigits('JPY')).toBe(0);
		expect(currencyFractionDigits('HUF')).toBe(0);
		expect(currencyFractionDigits('KWD')).toBe(3);
	});

	test('the amount input step follows the currency', () => {
		expect(amountStep('USD')).toBe('0.01');
		expect(amountStep('BHD')).toBe('0.001');
		expect(amountStep('JPY')).toBe('1');
		expect(amountStep('IDR')).toBe('1');
	});
});

describe('Intl formatter reuse', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test('a repeated call reuses the formatter instead of building a new one', () => {
		formatCurrency(1, 'CAD');
		formatDate('2026-01-02');
		const numberSpy = vi.spyOn(Intl, 'NumberFormat');
		const dateSpy = vi.spyOn(Intl, 'DateTimeFormat');
		expect(formatCurrency(1, 'CAD')).toBe(formatCurrency(1, 'CAD'));
		formatDate('2026-03-04');
		expect(numberSpy).not.toHaveBeenCalled();
		expect(dateSpy).not.toHaveBeenCalled();
	});

	test('keeps one formatter per currency and per locale', () => {
		expect(formatCurrency(5, 'USD')).toBe('$5.00');
		expect(formatCurrency(5, 'JPY')).toBe('¥5');
		expect(formatCurrency(5, 'USD')).toBe('$5.00');
		vi.spyOn(navigator, 'language', 'get').mockReturnValue('de-DE');
		expect(formatNumber(1234.5, 1)).toBe('1.234,5');
		vi.restoreAllMocks();
		expect(formatNumber(1234.5, 1)).toBe('1,234.5');
	});

	test('a cached date formatter follows a change of system time zone', () => {
		const previous = process.env['TZ'];
		const instant = new Date('2026-06-01T12:00:00Z');
		try {
			process.env['TZ'] = 'Pacific/Pago_Pago';
			expect(formatDate(instant)).toBe('Jun 1, 2026');
			process.env['TZ'] = 'Pacific/Kiritimati';
			expect(formatDate(instant)).toBe('Jun 2, 2026');
		} finally {
			if (previous === undefined) delete process.env['TZ'];
			else process.env['TZ'] = previous;
		}
	});
});

describe('amountPlaceholder and formatBytes', () => {
	test("the amount placeholder has the currency's decimal places", () => {
		expect(amountPlaceholder('USD')).toBe('0.00');
		expect(amountPlaceholder('JPY')).toBe('0');
		expect(amountPlaceholder('HUF')).toBe('0');
	});

	test('file sizes read in B, KB, MB or GB with one decimal', () => {
		expect(formatBytes(512)).toBe('512 B');
		expect(formatBytes(1536)).toBe('1.5 KB');
		expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
		expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.5 GB');
	});
});

describe('toAmountInput', () => {
	test("writes an amount for a number input with the currency's decimals and a dot", () => {
		expect(toAmountInput(450, 'USD')).toBe('450.00');
		expect(toAmountInput(45000.4, 'JPY')).toBe('45000');
	});
});

describe('padAmountInput', () => {
	test("pads to the currency's decimals but never rounds a stored amount", () => {
		expect(padAmountInput(60, 'USD')).toBe('60.00');
		expect(padAmountInput(37.5, 'USD')).toBe('37.50');
		expect(padAmountInput(1200, 'JPY')).toBe('1200');
		expect(padAmountInput(37.5, 'JPY')).toBe('37.5');
		expect(padAmountInput(12.345, 'USD')).toBe('12.345');
	});
});

describe('formatNumberUpTo', () => {
	test('keeps up to the given decimals and drops trailing zeros', () => {
		expect(formatNumberUpTo(1234.56, 1)).toBe('1,234.6');
		expect(formatNumberUpTo(16198, 1)).toBe('16,198');
		expect(formatNumberUpTo(2.5, 2)).toBe('2.5');
	});
});

describe('minor units', () => {
	test('round-trip through the scale the backend stores at', () => {
		expect(minorUnitScale('USD')).toBe(100);
		expect(toMinor(12.34, 'USD')).toBe(1234);
		expect(toMinor(0.1 + 0.2, 'USD')).toBe(30);
		expect(fromMinor(1234, 'USD')).toBe(12.34);
		expect(fromMinor(toMinor(19.999, 'USD'), 'USD')).toBe(20);
	});

	test('no-decimal currencies store whole units, including ones Bun and Safari give 2 digits', () => {
		for (const code of ['JPY', 'HUF', 'IDR']) {
			expect(minorUnitScale(code)).toBe(1);
			expect(toMinor(1234.4, code)).toBe(1234);
			expect(fromMinor(1234, code)).toBe(1234);
		}
	});

	test('3-decimal currencies store thousandths and show all three digits', () => {
		for (const code of ['BHD', 'JOD', 'KWD', 'OMR', 'TND']) {
			expect(minorUnitScale(code)).toBe(1000);
			expect(toMinor(12.345, code)).toBe(12345);
			expect(fromMinor(12345, code)).toBe(12.345);
			expect(toAmountInput(1.5, code)).toBe('1.500');
			expect(amountPlaceholder(code)).toBe('0.000');
		}
		expect(formatCurrency(12.345, 'KWD')).toContain('12.345');
		expect(formatCurrency(1, 'BHD')).toContain('1.000');
	});

	test('input digits come from the pinned list even where the browser says 2 (Safari)', () => {
		const real = Intl.NumberFormat.prototype.resolvedOptions;
		const spy = vi
			.spyOn(Intl.NumberFormat.prototype, 'resolvedOptions')
			.mockImplementation(function (this: Intl.NumberFormat) {
				return { ...real.call(this), minimumFractionDigits: 2, maximumFractionDigits: 2 };
			});
		try {
			expect(currencyFractionDigits('HUF')).toBe(0);
			expect(amountStep('HUF')).toBe('1');
			expect(amountPlaceholder('IDR')).toBe('0');
			expect(toAmountInput(1234, 'HUF')).toBe('1234');
			expect(currencyFractionDigits('USD')).toBe(2);
			expect(amountStep('USD')).toBe('0.01');
		} finally {
			spy.mockRestore();
		}
	});

	test('formats a no-decimal currency without decimals even where the browser defaults to 2 (Safari)', async () => {
		const RealNumberFormat = Intl.NumberFormat;
		class SafariNumberFormat extends RealNumberFormat {
			constructor(locales?: string | string[], options?: Intl.NumberFormatOptions) {
				const twoByDefault =
					options?.style === 'currency' && options.maximumFractionDigits === undefined
						? { ...options, minimumFractionDigits: 2, maximumFractionDigits: 2 }
						: options;
				super(locales, twoByDefault);
			}
		}
		vi.stubGlobal('Intl', { ...Intl, NumberFormat: SafariNumberFormat });
		vi.resetModules();
		try {
			const fresh = await import('#lib/utils/formatters.ts');
			expect(fresh.formatCurrency(1234, 'HUF').replace(/\s/g, ' ')).toBe('HUF 1,234');
			expect(fresh.formatCurrency(12.5, 'USD')).toBe('$12.50');
		} finally {
			vi.unstubAllGlobals();
			vi.resetModules();
		}
	});

	test('formats no-decimal currencies without decimals and others with two', () => {
		expect(formatCurrency(1234, 'JPY')).toBe('¥1,234');
		expect(formatCurrency(12.5, 'USD')).toBe('$12.50');
		expect(formatCurrency(12.5, 'USD', 0)).toBe('$13');
	});
});
