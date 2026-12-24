import { describe, expect, test } from 'vitest';
import { DETECT_SAMPLE_LENGTH, inferDateOrder } from '#lib/utils/import-mapping-helpers.ts';

const HEADER = 'Date,Odometer,Fill Amount,Price';

describe('inferDateOrder', () => {
	test('a day above 12 in the first place settles day-first', () => {
		expect(inferDateOrder(`${HEADER}\n04/03/2026,1,1,1\n25/03/2026,2,2,2`)).toBe('dmy');
	});

	test('a day above 12 in the second place settles month-first', () => {
		expect(inferDateOrder(`${HEADER}\r\n03/25/2026,1,1,1`)).toBe('mdy');
	});

	test('dates that read either way leave the order open', () => {
		expect(inferDateOrder(`${HEADER}\n04/03/2026,1,1,1\n01/02/2026,2,2,2`)).toBeNull();
	});

	test('dates that disagree leave the order open', () => {
		expect(inferDateOrder(`${HEADER}\n25/03/2026,1,1,1\n03/25/2026,2,2,2`)).toBeNull();
	});

	test('reads the date column wherever it sits, with a semicolon delimiter', () => {
		expect(inferDateOrder('Odometer;"Date";Volume\n1000;"13.04.2026";40')).toBe('dmy');
	});

	test('a file without a date column, or with ISO dates, has no order to settle', () => {
		expect(inferDateOrder('Odometer,Price\n13,25')).toBeNull();
		expect(inferDateOrder(`${HEADER}\n2026-03-25,1,1,1`)).toBeNull();
		expect(inferDateOrder('')).toBeNull();
	});

	test('looks only at the detection sample, as the server does', () => {
		const padding = `${'04/03/2026,1,1,1\n'.repeat(Math.ceil(DETECT_SAMPLE_LENGTH / 17))}`;
		expect(inferDateOrder(`${HEADER}\n${padding}25/03/2026,1,1,1`)).toBeNull();
	});
});
