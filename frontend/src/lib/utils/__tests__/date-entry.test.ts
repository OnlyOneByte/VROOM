import { describe, expect, test } from 'vitest';
import { dateEntryHint, parseDateEntry, pickerYears } from '../date-entry.ts';

const today = new Date(2026, 11, 4);

describe('pickerYears', () => {
	test('runs from 1980 to next year', () => {
		const years = pickerYears([], today);
		expect(years[0]).toBe(1980);
		expect(years.at(-1)).toBe(2027);
		expect(years).toHaveLength(48);
	});

	test('widens to include every selected year outside the range', () => {
		expect(pickerYears([1975, undefined], today)[0]).toBe(1975);
		expect(pickerYears([2020, 2031], today).at(-1)).toBe(2031);
		expect(pickerYears([1975, 2031], today)).toHaveLength(57);
	});
});

describe('dateEntryHint', () => {
	test.each([
		['en-US', 'mm/dd/yyyy'],
		['en-GB', 'dd/mm/yyyy'],
		['de-DE', 'dd.mm.yyyy'],
		['ja-JP', 'yyyy/mm/dd'],
		['ar-EG', 'dd/mm/yyyy']
	])('%s reads %s', (locale, hint) => {
		expect(dateEntryHint(locale)).toBe(hint);
	});
});

describe('parseDateEntry', () => {
	test.each([
		['3/14/2015', 'en-US', '2015-03-14'],
		['03-14-15', 'en-US', '2015-03-14'],
		['14/3/2015', 'en-GB', '2015-03-14'],
		['14.03.2015', 'de-DE', '2015-03-14'],
		['2015-03-14', 'en-GB', '2015-03-14'],
		['2015/3/14', 'ja-JP', '2015-03-14'],
		[' 2/29/2024 ', 'en-US', '2024-02-29'],
		['1/2/99', 'en-US', '1999-01-02'],
		['1/2/27', 'en-US', '2027-01-02']
	])('%s in %s is %s', (text, locale, value) => {
		expect(parseDateEntry(text, locale, today)).toEqual({ value });
	});

	test.each([
		['', 'Enter a date as mm/dd/yyyy.'],
		['3/14', 'Enter a date as mm/dd/yyyy.'],
		['next tuesday', 'Enter a date as mm/dd/yyyy.'],
		['3/14/201', 'Enter a date as mm/dd/yyyy.'],
		['13/45/2019', "That date doesn't exist. Enter a date as mm/dd/yyyy."],
		['2/29/2023', "That date doesn't exist. Enter a date as mm/dd/yyyy."],
		['1/1/1979', 'Enter a year from 1980 to 2027.'],
		['1/1/2028', 'Enter a year from 1980 to 2027.']
	])('%s is rejected with a reason', (text, error) => {
		expect(parseDateEntry(text, 'en-US', today)).toEqual({ error });
	});

	test('reads day first where the locale does', () => {
		expect(parseDateEntry('13/3/2015', 'en-US', today)).toHaveProperty('error');
		expect(parseDateEntry('13/3/2015', 'en-GB', today)).toEqual({ value: '2015-03-13' });
	});
});
