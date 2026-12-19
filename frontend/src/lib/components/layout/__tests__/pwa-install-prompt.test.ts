import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { InviteKind } from '#lib/utils/pwa-invite.ts';
import { getLocale, overwriteGetLocale } from '#lib/paraglide/runtime.js';

const englishLocale = getLocale;

const { pwa, invite } = vi.hoisted(() => ({
	pwa: { promptInstall: vi.fn<() => Promise<boolean>>() },
	invite: {
		closeInvite: vi.fn(),
		snoozeInvite: vi.fn(),
		recordInviteAccepted: vi.fn()
	}
}));

vi.mock('#lib/utils/pwa.ts', () => ({ promptInstall: () => pwa.promptInstall() }));
vi.mock('#lib/utils/pwa-invite.ts', () => invite);

const PWAInstallPrompt = (await import('../PWAInstallPrompt.svelte')).default;

function show(kind: InviteKind) {
	const onclose = vi.fn();
	render(PWAInstallPrompt, { kind, onclose });
	return onclose;
}

const region = () => screen.queryByRole('dialog', { name: 'Install VROOM' });

beforeEach(() => {
	vi.clearAllMocks();
	pwa.promptInstall.mockResolvedValue(true);
});

afterEach(() => cleanup());

describe('PWAInstallPrompt', () => {
	test('names the benefits', () => {
		show('prompt');
		expect(region()).toBeInTheDocument();
		expect(
			screen.getByText('Opens full screen, works offline and starts faster.')
		).toBeInTheDocument();
	});

	test('uses the app icon', () => {
		show('prompt');
		const icon = region()!.querySelector('img');
		expect(icon).toHaveAttribute('src', '/pwa-64x64.png');
		expect(icon).toHaveAttribute('alt', '');
	});

	test('an accepted install records it and closes', async () => {
		const onclose = show('prompt');
		await fireEvent.click(screen.getByRole('button', { name: 'Install' }));
		await vi.waitFor(() => expect(onclose).toHaveBeenCalledTimes(1));
		expect(invite.recordInviteAccepted).toHaveBeenCalledTimes(1);
		expect(invite.snoozeInvite).not.toHaveBeenCalled();
	});

	test('a declined browser dialog counts as Not now and closes the card', async () => {
		pwa.promptInstall.mockResolvedValue(false);
		const onclose = show('prompt');
		await fireEvent.click(screen.getByRole('button', { name: 'Install' }));
		await vi.waitFor(() => expect(onclose).toHaveBeenCalledTimes(1));
		expect(invite.snoozeInvite).toHaveBeenCalledTimes(1);
		expect(invite.recordInviteAccepted).not.toHaveBeenCalled();
	});

	test('shows an installing state while the browser dialog is open', async () => {
		pwa.promptInstall.mockReturnValue(new Promise(() => {}));
		show('prompt');
		await fireEvent.click(screen.getByRole('button', { name: 'Install' }));
		expect(await screen.findByRole('button', { name: /Installing/ })).toBeDisabled();
	});

	test('Not now snoozes and closes', async () => {
		const onclose = show('prompt');
		await fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
		expect(invite.snoozeInvite).toHaveBeenCalledTimes(1);
		expect(invite.closeInvite).not.toHaveBeenCalled();
		expect(onclose).toHaveBeenCalledTimes(1);
	});

	test('the close button counts a close', async () => {
		const onclose = show('prompt');
		await fireEvent.click(screen.getByRole('button', { name: 'Close' }));
		expect(invite.closeInvite).toHaveBeenCalledTimes(1);
		expect(onclose).toHaveBeenCalledTimes(1);
	});

	test('Escape closes it while focus is inside, and focus moves to the page', async () => {
		const main = document.createElement('main');
		main.id = 'main';
		main.tabIndex = -1;
		document.body.append(main);
		const onclose = show('prompt');

		await fireEvent.keyDown(window, { key: 'Escape' });
		expect(onclose).not.toHaveBeenCalled();

		const notNow = screen.getByRole('button', { name: 'Not now' });
		notNow.focus();
		expect(document.activeElement).toBe(notNow);
		await fireEvent.keyDown(notNow, { key: 'Escape' });
		expect(invite.closeInvite).toHaveBeenCalledTimes(1);
		expect(onclose).toHaveBeenCalledTimes(1);
		expect(document.activeElement).toBe(main);
		main.remove();
	});

	test('iPhone Safari gets the Share and Add to Home Screen steps, no Install button', () => {
		show('ios-safari');
		const steps = screen.getByTestId('pwa-invite-ios-steps');
		expect(steps).toHaveTextContent("Tap Share in Safari's toolbar.");
		expect(steps).toHaveTextContent('Choose Add to Home Screen, then Add.');
		expect(screen.queryByRole('button', { name: 'Install' })).toBeNull();
		expect(screen.getByRole('button', { name: 'Not now' })).toBeInTheDocument();
	});

	test('other iPhone browsers are told to open Safari', () => {
		show('ios-other');
		expect(region()).toHaveTextContent(
			'Open VROOM in Safari, then tap Share → Add to Home Screen.'
		);
		expect(screen.queryByTestId('pwa-invite-ios-steps')).toBeNull();
		expect(screen.queryByRole('button', { name: 'Install' })).toBeNull();
	});

	test('Spanish keeps each step a whole sentence around the icons', () => {
		overwriteGetLocale(() => 'es');
		try {
			show('ios-safari');
			const steps = screen.getByTestId('pwa-invite-ios-steps');
			expect(steps).toHaveTextContent('Toca Compartir en la barra de Safari.');
			expect(steps).toHaveTextContent('Elige Añadir a pantalla de inicio y luego Añadir.');
			cleanup();
			show('ios-other');
			expect(screen.getByRole('dialog', { name: 'Instala VROOM' })).toHaveTextContent(
				'Abre VROOM en Safari y toca Compartir → Añadir a pantalla de inicio.'
			);
		} finally {
			overwriteGetLocale(englishLocale);
		}
	});
});
