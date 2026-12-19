import { describe, expect, it } from 'vitest';
import { telHref } from '#lib/utils/phone.ts';

describe('telHref', () => {
	it('keeps digits and a leading plus', () => {
		expect(telHref('+1 (800) 555-0100')).toBe('tel:+18005550100');
	});

	it('cuts the number at an extension', () => {
		expect(telHref('(555) 0199 ext. 42')).toBe('tel:5550199');
		expect(telHref('555-0199 x42')).toBe('tel:5550199');
		expect(telHref('555-0199x42')).toBe('tel:5550199');
		expect(telHref('555-0199, 3')).toBe('tel:5550199');
		expect(telHref('555-0199 #7')).toBe('tel:5550199');
	});

	it('dials lettered numbers on the keypad', () => {
		expect(telHref('1-800-TAXI-NOW')).toBe('tel:18008294669');
		expect(telHref('1-800-TEXT-NOW')).toBe('tel:18008398669');
		expect(telHref('1-800-BOX9-111')).toBe('tel:18002699111');
	});

	it('gives no link when nothing can be dialled', () => {
		expect(telHref('')).toBeNull();
		expect(telHref(null)).toBeNull();
		expect(telHref('ext 5')).toBeNull();
		expect(telHref('call the app')).toBeNull();
	});
});
