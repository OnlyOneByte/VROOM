import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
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
		listForVehicle: () =>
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
					...share('s11', 'editor-no-photos@example.com', 'accepted'),
					level: 'editor',
					photoBytes: 0,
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

const ShareList = (await import('../ShareList.svelte')).default;

const rowDetail = (text: string) => (_content: string, element: Element | null) =>
	element?.tagName === 'P' && element.textContent === text;

async function openMenu(person: string): Promise<HTMLElement> {
	await fireEvent.click(await screen.findByRole('button', { name: `More for ${person}` }));
	return screen.findByRole('dialog', { name: `Actions for ${person}` });
}

describe('ShareList "People with access"', () => {
	test('lists pending and accepted shares', async () => {
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('pending@example.com')).toBeInTheDocument();
		expect(screen.getByText('accepted@example.com')).toBeInTheDocument();
	});

	test('a row shows the invitee by name, with their email and status, never their user id', async () => {
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('Sam Rivera')).toBeInTheDocument();
		expect(screen.getByText(rowDetail('Accepted · sam@example.com'))).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'More for Sam Rivera' })).toBeInTheDocument();
		expect(screen.queryByText('u-s6')).toBeNull();
		const menu = await openMenu('Sam Rivera');
		expect(
			within(menu).getByRole('button', { name: 'Remove access… for Sam Rivera' })
		).toBeInTheDocument();
	});

	test('only accepted members get a Permissions item', async () => {
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		const member = await openMenu('Sam Rivera');
		expect(
			within(member).getByRole('button', { name: 'Permissions… for Sam Rivera' })
		).toBeInTheDocument();
		await fireEvent.keyDown(member, { key: 'Escape' });
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

		const invitee = await openMenu('pending@example.com');
		expect(within(invitee).queryByRole('button', { name: /Permissions/ })).toBeNull();
		expect(
			within(invitee).getByRole('button', { name: 'Cancel invitation… for pending@example.com' })
		).toBeInTheDocument();
	});

	test('photo usage shows only for a member who has added photos, as used of cap', async () => {
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		await screen.findByText('Sam Rivera');
		expect(screen.getByText('editor-no-photos@example.com')).toBeInTheDocument();
		const usage = screen.getAllByText(
			(_content, element) => element?.tagName === 'P' && /^Photos:/.test(element.textContent ?? '')
		);
		expect(usage).toHaveLength(1);
		expect(usage[0]).toHaveTextContent('Photos: 1.5 MB of 500.0 MB', {
			normalizeWhitespace: true
		});
	});

	test('members and invitations are listed apart, the owner first under Members, each with an avatar', async () => {
		render(ShareList, {
			props: {
				vehicleId: 'v1',
				vehicleName: 'Daily Driver',
				owner: { name: 'Alex Owner', you: true }
			}
		});

		const members = await screen.findByRole('region', { name: 'Members' });
		const invitations = screen.getByRole('region', { name: 'Invitations' });
		const rowsOf = (section: HTMLElement) =>
			within(section)
				.getAllByRole('listitem')
				.map(item => item.querySelector('p')?.textContent?.trim());
		expect(rowsOf(members)[0]).toBe('Alex Owner (you)');
		const ownerRow = within(members).getAllByRole('listitem')[0] as HTMLElement;
		expect(ownerRow).toHaveTextContent('Owner');
		expect(ownerRow.querySelector('p')).toHaveClass('min-w-0');
		expect(ownerRow.querySelector('p')).not.toHaveClass('min-w-40');
		expect(rowsOf(members)).toContain('Sam Rivera');
		expect(rowsOf(members)).not.toContain('pending@example.com');
		expect(rowsOf(invitations)).toEqual(
			expect.arrayContaining(['pending@example.com', 'soon@example.com', 'late@example.com'])
		);
		expect(rowsOf(invitations)).not.toContain('Sam Rivera');
		expect(screen.queryByText('revoked@example.com')).toBeNull();
		expect(screen.queryByText('declined@example.com')).toBeNull();
		const avatar = within(members)
			.getAllByRole('listitem')[1]
			?.querySelector('[data-slot="initials-avatar"]');
		expect(avatar).toHaveAttribute('aria-hidden', 'true');
	});

	test('a blank display name falls back to the email', async () => {
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(
			await screen.findByRole('button', { name: 'More for blank-name@example.com' })
		).toBeInTheDocument();
	});

	test('a pending invitation shows the email the owner typed and when it was sent', async () => {
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('pending@example.com')).toBeInTheDocument();
		expect(screen.getByText(rowDetail('Pending · sent Jan 15, 2026'))).toBeInTheDocument();
	});

	test('a pending invitation the API does not name is shown by when it was sent, never by id', async () => {
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('Invited')).toBeInTheDocument();
		expect(screen.getByText(rowDetail('Pending · sent Mar 4, 2026'))).toBeInTheDocument();
		expect(screen.queryByText('u-s8')).toBeNull();
		const menu = await openMenu('the invitation sent Mar 4, 2026');
		expect(
			within(menu).getByRole('button', {
				name: 'Cancel invitation… for the invitation sent Mar 4, 2026'
			})
		).toBeInTheDocument();
	});

	test('a pending invitation shows when it expires', async () => {
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('soon@example.com')).toBeInTheDocument();
		expect(screen.getByText(rowDetail('Pending · expires Jan 22, 2026'))).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Send again to soon@example.com' })).toBeNull();
	});

	test('an expired invitation is marked expired and can be sent again', async () => {
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('late@example.com')).toBeInTheDocument();
		expect(screen.getByText(rowDetail('Expired Jan 9, 2026'))).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Send again to late@example.com' }));
		expect(resend).toHaveBeenCalledWith('s10');
		const menu = await openMenu('late@example.com');
		expect(
			within(menu).getByRole('button', { name: 'Cancel invitation… for late@example.com' })
		).toBeInTheDocument();
		expect(within(menu).queryByRole('button', { name: /loan and insurance/ })).toBeNull();
	});

	test('a long name truncates instead of widening the list', async () => {
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		expect(await screen.findByText('accepted@example.com')).toHaveClass('truncate');
	});
});
