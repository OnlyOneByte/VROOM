import { fireEvent, render, screen } from '@testing-library/svelte';
import { describe, expect, test, vi } from 'vitest';
import type { GrantedShare } from '#lib/types/index.ts';

const share = (id: string, sharedWithEmail: string, status: GrantedShare['status']) =>
	({
		id,
		vehicleId: 'v1',
		ownerId: 'u1',
		sharedWithId: `u-${id}`,
		sharedWithEmail,
		sharedWithName: '',
		level: 'viewer',
		status,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z'
	}) as GrantedShare;

const resend = vi.fn((..._args: unknown[]) => Promise.resolve({}));

vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		listGranted: () =>
			Promise.resolve([
				{
					...share('s1', 'pending@example.com', 'pending'),
					createdAt: new Date(2026, 0, 15, 12, 0, 0).toISOString()
				},
				share('s2', 'accepted@example.com', 'accepted'),
				share('s3', 'revoked@example.com', 'revoked'),
				share('s4', 'declined@example.com', 'declined'),
				{ ...share('s5', 'other-vehicle@example.com', 'accepted'), vehicleId: 'v2' },
				{
					...share('s6', 'sam@example.com', 'accepted'),
					sharedWithName: 'Sam Rivera',
					photoBytes: 1_572_864,
					photoCapBytes: 524_288_000
				},
				{
					...share('s7', 'blank-name@example.com', 'accepted'),
					sharedWithName: '   ',
					photoBytes: 0,
					photoCapBytes: 524_288_000
				},
				{
					...share('s9', 'soon@example.com', 'pending'),
					expiresAt: new Date(2026, 0, 22, 12, 0, 0).toISOString(),
					expired: false
				},
				{
					...share('s10', 'late@example.com', 'pending'),
					createdAt: new Date(2026, 0, 2, 12, 0, 0).toISOString(),
					expiresAt: new Date(2026, 0, 9, 12, 0, 0).toISOString(),
					expired: true
				},
				{
					...share('s8', '', 'pending'),
					sharedWithEmail: null,
					sharedWithName: null,
					createdAt: new Date(2026, 2, 4, 12, 0, 0).toISOString()
				}
			]),
		invite: vi.fn(),
		changeLevel: vi.fn(),
		revoke: vi.fn(),
		resend: (...args: unknown[]) => resend(...args)
	}
}));

const ShareVehicleDialog = (await import('../ShareVehicleDialog.svelte')).default;

const rowDetail = (text: string) => (_content: string, element: Element | null) =>
	element?.tagName === 'P' && element.textContent === text;

describe('ShareVehicleDialog "People with access"', () => {
	test('lists only pending and accepted shares of this vehicle', async () => {
		render(ShareVehicleDialog, {
			props: { open: true, vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('pending@example.com')).toBeInTheDocument();
		expect(screen.getByText('accepted@example.com')).toBeInTheDocument();
		expect(screen.queryByText('revoked@example.com')).toBeNull();
		expect(screen.queryByText('declined@example.com')).toBeNull();
		expect(screen.queryByText('other-vehicle@example.com')).toBeNull();
	});

	test('a row shows the invitee by name, with their email and status, never their user id', async () => {
		render(ShareVehicleDialog, {
			props: { open: true, vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('Sam Rivera')).toBeInTheDocument();
		expect(screen.getByText(rowDetail('Accepted · sam@example.com'))).toBeInTheDocument();
		expect(
			screen.getByRole('button', { name: 'Revoke access for Sam Rivera' })
		).toBeInTheDocument();
		expect(screen.queryByText('u-s6')).toBeNull();
	});

	test('only accepted members get a Permissions button', async () => {
		render(ShareVehicleDialog, {
			props: { open: true, vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(
			await screen.findByRole('button', { name: 'Permissions for Sam Rivera' })
		).toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Permissions for pending@example.com' })
		).toBeNull();
	});

	test("a member who has added photos shows their usage against the cap; one who can't add any doesn't", async () => {
		render(ShareVehicleDialog, {
			props: { open: true, vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		await screen.findByText('Sam Rivera');
		const usage = screen.getAllByText(
			(_content, element) =>
				element?.tagName === 'P' && /^Photos added:/.test(element.textContent ?? '')
		);
		expect(usage).toHaveLength(1);
		expect(usage[0]).toHaveTextContent('Photos added: 1.5 MB of 500.0 MB', {
			normalizeWhitespace: true
		});
	});

	test('a blank display name falls back to the email', async () => {
		render(ShareVehicleDialog, {
			props: { open: true, vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(
			await screen.findByRole('button', { name: 'Revoke access for blank-name@example.com' })
		).toBeInTheDocument();
	});

	test('a pending invitation shows the email the owner typed and when it was sent', async () => {
		render(ShareVehicleDialog, {
			props: { open: true, vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('pending@example.com')).toBeInTheDocument();
		expect(screen.getByText(rowDetail('Pending · sent Jan 15, 2026'))).toBeInTheDocument();
	});

	test('a pending invitation the API does not name is shown by when it was sent, never by id', async () => {
		render(ShareVehicleDialog, {
			props: { open: true, vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('Invited')).toBeInTheDocument();
		expect(screen.getByText(rowDetail('Pending · sent Mar 4, 2026'))).toBeInTheDocument();
		expect(
			screen.getByRole('button', { name: 'Revoke access for the invitation sent Mar 4, 2026' })
		).toBeInTheDocument();
		expect(screen.queryByText('u-s8')).toBeNull();
	});

	test('a pending invitation shows when it expires', async () => {
		render(ShareVehicleDialog, {
			props: { open: true, vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('soon@example.com')).toBeInTheDocument();
		expect(screen.getByText(rowDetail('Pending · expires Jan 22, 2026'))).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Send again to soon@example.com' })).toBeNull();
	});

	test('an expired invitation is marked expired and can be sent again', async () => {
		render(ShareVehicleDialog, {
			props: { open: true, vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('late@example.com')).toBeInTheDocument();
		expect(screen.getByText(rowDetail('Expired Jan 9, 2026'))).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Send again to late@example.com' }));
		expect(resend).toHaveBeenCalledWith('s10');
		expect(
			screen.getByRole('button', { name: 'Revoke access for late@example.com' })
		).toBeInTheDocument();
	});

	test('the list can shrink below its longest name, so the name truncates instead of widening the dialog', async () => {
		render(ShareVehicleDialog, {
			props: { open: true, vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		const heading = await screen.findByRole('heading', { name: 'People with access' });
		expect(heading.parentElement).toHaveClass('min-w-0');
		expect(await screen.findByText('accepted@example.com')).toHaveClass('truncate');
	});
});
