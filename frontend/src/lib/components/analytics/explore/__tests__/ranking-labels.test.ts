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
