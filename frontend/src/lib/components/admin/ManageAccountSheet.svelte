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
	import { formatDate } from '#lib/utils/formatters.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import type { ScheduledDeletion } from '#lib/services/auth-api.ts';

	interface Props {
		account: ServerAccount | null;
		adminRole: { id: string; name: string } | null;
		canManageRoles: boolean;
		canDeleteAccounts: boolean;
		onClose: () => void;
		onChanged: () => Promise<void>;
	}

	let { account, adminRole, canManageRoles, canDeleteAccounts, onClose, onChanged }: Props =
		$props();

	const wide = new MediaQuery('min-width: 64rem');
	let confirmDisable = $state(false);
	let confirmSessions = $state(false);
	let confirmAdmin = $state(false);
	let busy = $state<'enable' | 'role' | null>(null);
	let deletingId = $state<string | null>(null);
	const deletionFlow = lazyChunk(
		() => import('#lib/components/profile/delete-account-flow.svelte'),
		"Couldn't open account deletion"
	);
	let offersDeletion = $derived(
		canDeleteAccounts && account !== null && account.id !== authStore.user?.id
	);

	async function deletionScheduled(scheduled: ScheduledDeletion) {
		const when = formatDate(new Date(scheduled.purgeAt * 1000));
		appStore.showSuccess(
			`${name} is deleted on ${when}. If they sign in before then, that cancels it.`
		);
		deletingId = null;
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
				<Sheet.Title class="font-(family-name:--font-fig) text-2xl uppercase">{name}</Sheet.Title>
				<Sheet.Description>
					{account.email} · {admin ? adminLabel : roleLabel}
					{account.status === 'disabled' ? ' · turned off' : ''}
				</Sheet.Description>
			</Sheet.Header>

			<div class="divide-y divide-border px-4">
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

				{#if offersDeletion && account}
					<section class="space-y-3 py-4" aria-labelledby="manage-delete-title">
						<div class="flex items-center justify-between gap-4">
							<div class="min-w-0">
								<h3 id="manage-delete-title" class="text-sm font-medium">Delete account</h3>
								<p class="text-sm text-muted-foreground">Scheduled for a week later.</p>
							</div>
							{#if deletingId !== account.id}
								<Button
									variant="outline"
									size="lg"
									onclick={() => (deletingId = account?.id ?? null)}
									data-testid="manage-delete-start"
								>
									Delete account
								</Button>
							{/if}
						</div>
						{#if deletingId === account.id}
							{#await deletionFlow.promise}
								<Skeleton class="h-24 w-full" />
							{:then { default: DeleteAccountFlow }}
								<DeleteAccountFlow
									accountId={account.id}
									accountName={name}
									onScheduled={deletionScheduled}
									onCancel={() => (deletingId = null)}
								/>
							{:catch}
								<LoadErrorCard
									compact
									title="Couldn't open account deletion"
									message={deletionFlow.message}
									onRetry={deletionFlow.retry}
								/>
							{/await}
						{/if}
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
