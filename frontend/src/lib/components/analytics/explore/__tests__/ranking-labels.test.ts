import { describe, expect, it } from 'vitest';
import { fitRankingLabels } from '../ranking-labels';

describe('fitRankingLabels', () => {
	it('leaves labels that fit alone', () => {
		expect(fitRankingLabels([{ name: 'Daily', details: 'Civic' }, { name: 'Van' }], 30)).toEqual([
			'Daily (Civic)',
			'Van'
		]);
	});

	it('shortens the name before the details', () => {
		const [label] = fitRankingLabels(
			[{ name: 'My very long car name', details: '2020 Civic' }],
			20
		);
		expect(label).toBe('My ver… (2020 Civic)');
		expect(label?.length).toBeLessThanOrEqual(20);
	});

	it('keeps only the details that differ between cars of the same name', () => {
		expect(
			fitRankingLabels(
				[
					{ name: 'Daily', details: '2020 Honda Civic' },
					{ name: 'Daily', details: '2020 Honda Civic · Shared by Alex' }
				],
				22
			)
		).toEqual(['Da… (2020 Honda Civic)', 'Daily (Shared by Alex)']);
	});

	it('falls back to the details when there is no room for the name', () => {
		expect(fitRankingLabels([{ name: 'Daily', details: '2018 Toyota Corolla' }], 21)).toEqual([
			'2018 Toyota Corolla'
		]);
	});

	it('cuts long details at a part boundary', () => {
		expect(
			fitRankingLabels(
				[
					{ name: 'Daily runabout', details: '2019 Honda Civic' },
					{ name: 'Daily runabout', details: '2020 Toyota Camry · Shared by Alex' }
				],
				20
			)
		).toEqual(['2019 Honda Civic', '2020 Toyota Camry…']);
	});

	it('cuts plain names that are too long', () => {
		expect(fitRankingLabels([{ name: 'A really long name' }], 10)).toEqual(['A really…']);
	});
});

describe('fitRankingLabels when the differing details start the same', () => {
	const rows = [
		{ name: 'Civic', details: '2020' },
		{ name: 'Civic', details: '2020 · Shared by Alexander Smith' },
		{ name: 'Civic', details: '2020 · Shared by Alexander Smyth' }
	];

	it.each([12, 15, 20, 26])('keeps every label different at %i characters', chars => {
		const labels = fitRankingLabels(rows, chars);
		expect(new Set(labels).size).toBe(rows.length);
		expect(labels.every(label => label.length <= chars)).toBe(true);
	});

	it('shows the words that differ instead of the shared start', () => {
		expect(fitRankingLabels(rows, 15)).toEqual([
			'Civic (2020)',
			'Civic (…Smith)',
			'Civic (…Smyth)'
		]);
	});

	it('numbers labels that still match when nothing else fits', () => {
		const same = [
			{ name: 'Van', details: 'Shared by Pat Lee one' },
			{ name: 'Van', details: 'Shared by Pat Lee two' }
		];
		const labels = fitRankingLabels(same, 4);
		expect(new Set(labels).size).toBe(2);
	});
});

describe('fitRankingLabels numbered fallback', () => {
	const clashing = [
		{ name: 'Civic', details: 'Hatchback2020 · Sam', rank: 12 },
		{ name: 'Civic', details: 'Hatchback2021 · Sam', rank: 3 },
		{ name: 'Accord', rank: 1 }
	];

	it('numbers clashing labels by their rank and keeps the car name', () => {
		expect(fitRankingLabels(clashing, 12)).toEqual(['Civic #12', 'Civic #3', 'Accord']);
	});

	it.each([6, 8, 12, 15])('stays within %i characters from row 10 on', chars => {
		const rows = [
			...Array.from({ length: 10 }, (_, i) => ({ name: `Car ${i}` })),
			{ name: 'Civic', details: 'Hatchbackfamilyedition2020' },
			{ name: 'Civic', details: 'Hatchbackfamilyedition2021' }
		];
		const labels = fitRankingLabels(rows, chars);
		expect(new Set(labels).size).toBe(rows.length);
		expect(labels.every(label => label.length <= chars)).toBe(true);
	});
});
