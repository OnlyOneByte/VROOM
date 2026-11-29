import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import { Input } from '#lib/components/ui/input/index.ts';
import { Textarea } from '#lib/components/ui/textarea/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENTS = join(HERE, '..', '..', '..');
const TRIGGER = readFileSync(join(COMPONENTS, 'ui', 'select', 'select-trigger.svelte'), 'utf8');
const PICKER = readFileSync(join(COMPONENTS, 'common', 'date-picker.svelte'), 'utf8');
const COMPOSER = readFileSync(
	join(COMPONENTS, '..', '..', 'routes', 'assistant', '+page.svelte'),
	'utf8'
);

const FIELD = ['bg-surface', 'border-border-strong', 'border-[1.5px]', 'rounded-[var(--r-md)]'];

describe('form fields share one look', () => {
	test('a text box uses the same fill, border and radius as a text input', () => {
		render(Input, { props: { 'aria-label': 'input' } });
		render(Textarea, { props: { 'aria-label': 'textarea' } });
		const input = screen.getByRole('textbox', { name: 'input' });
		const textarea = screen.getByRole('textbox', { name: 'textarea' });
		for (const cls of FIELD) {
			expect(input).toHaveClass(cls);
			expect(textarea).toHaveClass(cls);
		}
		expect(textarea).not.toHaveClass('bg-transparent');
		expect(textarea).not.toHaveClass('border-input');
		expect(textarea.className).not.toMatch(/dark:bg-input/);
	});

	test('the shared date picker keeps its size, so quick-entry chips like Add expense’s stay matched', () => {
		expect(PICKER).not.toMatch(/text-base/);
	});

	test('the assistant’s one-line composer sets its own padding, so it stays level with its 40px send button', () => {
		expect(COMPOSER).toMatch(/class="min-h-10 resize-none py-1\.5"/);
	});

	test('the shared select trigger keeps 14px, so compact selects that pass text-xs stay small', () => {
		expect(TRIGGER).toMatch(/ text-sm /);
		expect(TRIGGER).not.toMatch(/md:text-sm/);
	});

	test('a text box focuses like a text input: a strong edge and the 3px ring', () => {
		render(Textarea, { props: { 'aria-label': 'focus' } });
		const textarea = screen.getByRole('textbox', { name: 'focus' });
		for (const cls of [
			'focus-visible:border-foreground',
			'focus-visible:ring-ring/50',
			'focus-visible:ring-[3px]',
			'aria-invalid:border-destructive'
		]) {
			expect(textarea).toHaveClass(cls);
		}
	});
});
