<script lang="ts">
	import { MediaQuery } from 'svelte/reactivity';
	import { LoaderCircle } from '@lucide/svelte';
	import * as Sheet from '#lib/components/ui/sheet/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import Segmented from '#lib/components/common/Segmented.svelte';
	import { adminApi, type ServerAccount } from '#lib/services/admin-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';
	import { accountName } from '#lib/utils/admin-accounts.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import type { AccountToDelete } from './admin-delete-account.ts';

	interface Props {
		account: ServerAccount | null;
		adminRole: { id: string; name: string } | null;
		canManage: boolean;
		canManageRoles: boolean;
		canDelete: boolean;
		onClose: () => void;
		onChanged: () => Promise<void>;
	}

	let { account, adminRole, canManage, canManageRoles, canDelete, onClose, onChanged }: Props =
		$props();

	const wide = new MediaQuery('min-width: 64rem');
	let confirmDisable = $state(false);
	let confirmSessions = $state(false);
	let confirmAdmin = $state(false);
	let busy = $state<'enable' | 'role' | null>(null);
	let deleting = $state<AccountToDelete | null>(null);
	let deleteOpen = $state(false);
	let deleteLoaded = $state(false);
	const deleteDialog = lazyChunk(
		() => import('./AdminDeleteAccountDialog.svelte'),
		"Couldn't open the delete confirmation"
	);

	$effect(() => {
		if (deleting && account?.id !== deleting.id) {
			deleteOpen = false;
			deleting = null;
		}
	});

	function askToDelete() {
		if (!account) return;
		const id = account.id;
		deleting = { id, email: account.email, name };
		deleteDialog.open(() => {
			if (deleting?.id !== id) return;
			deleteLoaded = true;
			deleteOpen = true;
		});
	}

	async function afterScheduled(accountId: string) {
		if (deleting?.id === accountId) {
			deleting = null;
			onClose();
		}
		await onChanged();
	}

	let name = $derived(account ? accountName(account) : '');
	let admin = $derived(account?.admin ?? false);
	let adminLabel = $derived(adminRole?.name ?? 'Admin');
	let roleLabel = $derived(
		account ? (account.roles.filter(role => role !== adminLabel)[0] ?? 'Member') : ''
	);

	async function run(action: () => Promise<unknown>, success: string, failure: string) {
		try {
			await action();
			appStore.showSuccess(success);
			await onChanged();
		} catch (error) {
			handleErrorWithNotification(error, failure);
			throw error;
		}
	}

	async function enable() {
		if (!account || busy) return;
		busy = 'enable';
		const id = account.id;
		await run(() => adminApi.enable(id), `${name} can sign in again`, "Couldn't turn it on").catch(
			() => false
		);
		busy = null;
	}

	async function disable() {
		if (!account) return;
		const id = account.id;
		await run(() => adminApi.disable(id), `${name} is turned off`, "Couldn't turn it off");
	}

	async function endSessions() {
		if (!account) return;
		const id = account.id;
		await run(
			() => adminApi.endSessions(id),
			`${name} is signed out everywhere`,
			"Couldn't sign them out"
		);
	}

	async function setAdmin(makeAdmin: boolean) {
		if (!account || !adminRole) return;
		const { id } = account;
		const roleId = adminRole.id;
		busy = 'role';
		try {
			await run(
				() =>
					makeAdmin ? adminApi.addServerRole(id, roleId) : adminApi.removeServerRole(id, roleId),
				makeAdmin ? `${name} is now an admin` : `${name} is no longer an admin`,
				"Couldn't change the role"
			);
		} finally {
			busy = null;
		}
	}

	function onRoleChange(next: 'member' | 'admin') {
		if (next === 'admin') confirmAdmin = true;
		else void setAdmin(false).catch(() => false);
	}
</script>

<Sheet.Root
	open={account !== null}
	onOpenChange={open => {
		if (!open) onClose();
	}}
>
	<Sheet.Content
		side={wide.current ? 'right' : 'bottom'}
		class={wide.current ? 'overflow-y-auto sm:max-w-md' : 'max-h-[85vh] overflow-y-auto'}
		data-testid="manage-account"
	>
		{#if account}
			<Sheet.Header>
				<Sheet.Title class="font-(family-name:--font-fig) text-2xl wrap-anywhere uppercase">
					{name}
				</Sheet.Title>
				<Sheet.Description class="wrap-anywhere">
					{account.email} · {admin ? adminLabel : roleLabel}
					{account.status === 'disabled' ? ' · turned off' : ''}
				</Sheet.Description>
			</Sheet.Header>

			<div class="divide-y divide-border px-4">
				{#if canManage}
					<section
						class="flex items-center justify-between gap-4 py-4"
						aria-labelledby="manage-account-title"
					>
						<div class="min-w-0">
							<h3 id="manage-account-title" class="text-sm font-medium">Account</h3>
							<p class="text-sm text-muted-foreground">
								{account.status === 'disabled'
									? "Turned-off accounts can't sign in. Their data is kept."
									: 'Turning it off signs it out everywhere until you turn it back on.'}
							</p>
						</div>
						{#if account.status === 'disabled'}
							<Button variant="outline" size="lg" disabled={busy === 'enable'} onclick={enable}>
								{#if busy === 'enable'}<LoaderCircle class="animate-spin" aria-hidden="true" />{/if}
								Turn on
							</Button>
						{:else}
							<Button variant="outline" size="lg" onclick={() => (confirmDisable = true)}>
								Turn off
							</Button>
						{/if}
					</section>
				{/if}

				<section
					class="flex items-center justify-between gap-4 py-4"
					aria-labelledby="manage-role-title"
				>
					<h3 id="manage-role-title" class="text-sm font-medium">Role on this server</h3>
					{#if adminRole && canManageRoles}
						<Segmented
							value={admin ? 'admin' : 'member'}
							options={[
								{ value: 'member', label: roleLabel },
								{ value: 'admin', label: adminRole.name }
							]}
							label="Role on this server"
							readonly={busy === 'role'}
							onValueChange={onRoleChange}
						/>
					{:else}
						<p class="text-sm text-muted-foreground">{admin ? adminLabel : roleLabel}</p>
					{/if}
				</section>

				{#if canManage}
					<section
						class="flex items-center justify-between gap-4 py-4"
						aria-labelledby="manage-sessions-title"
					>
						<div class="min-w-0">
							<h3 id="manage-sessions-title" class="text-sm font-medium">Sessions</h3>
							<p class="text-sm text-muted-foreground">{account.sessionCount} active</p>
						</div>
						<Button
							variant="outline"
							size="lg"
							disabled={account.sessionCount === 0}
							onclick={() => (confirmSessions = true)}
						>
							Sign out everywhere
						</Button>
					</section>
				{/if}

				<section class="py-4" aria-labelledby="manage-owns-title">
					<h3 id="manage-owns-title" class="text-sm font-medium">Owns</h3>
					<p class="text-sm text-muted-foreground">
						{account.vehicleCount}
						{account.vehicleCount === 1 ? 'vehicle' : 'vehicles'} · {account.sharedVehicleCount}
						shared with them · {account.expenseCount}
						{account.expenseCount === 1 ? 'expense' : 'expenses'}
					</p>
				</section>

				{#if canDelete}
					<section
						class="flex flex-wrap items-center justify-between gap-4 py-4"
						aria-labelledby="manage-delete-title"
					>
						<div class="min-w-0 flex-1 basis-48">
							<h3 id="manage-delete-title" class="text-sm font-medium">Delete account</h3>
							<p class="text-sm text-muted-foreground">
								Signs them out now and deletes the account and everything it owns after 7 days.
							</p>
						</div>
						<Button variant="outline" size="lg" class="text-destructive" onclick={askToDelete}>
							Delete account
						</Button>
					</section>
				{/if}
			</div>

			<Sheet.Footer class="pb-[max(1rem,env(safe-area-inset-bottom))]">
				<Button variant="outline" size="lg" onclick={onClose}>Close</Button>
			</Sheet.Footer>
		{/if}
	</Sheet.Content>
</Sheet.Root>

<ConfirmDialog
	bind:open={confirmDisable}
	title="Turn off {name}?"
	description="They're signed out on every device and can't sign in until you turn the account back on. Their data is kept, and people their vehicles are shared with can still see them."
	confirmLabel="Turn off"
	onConfirm={disable}
/>
<ConfirmDialog
	bind:open={confirmSessions}
	title="Sign {name} out everywhere?"
	description="Every device they're signed in on is signed out. They can sign in again straight away."
	confirmLabel="Sign out everywhere"
	destructive={false}
	onConfirm={endSessions}
/>
<ConfirmDialog
	bind:open={confirmAdmin}
	title="Make {name} an admin?"
	description="Admins can see every account, change who can join and change what each role can do."
	confirmLabel="Make admin"
	destructive={false}
	onConfirm={() => setAdmin(true)}
/>
{#if deleteLoaded}
	{#await deleteDialog.promise then { default: AdminDeleteAccountDialog }}
		<AdminDeleteAccountDialog
			bind:open={deleteOpen}
			target={deleting}
			onScheduled={afterScheduled}
		/>
	{:catch}{/await}
{/if}
