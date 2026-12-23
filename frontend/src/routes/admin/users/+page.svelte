<script lang="ts">
	import { untrack } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { replaceQuery } from '#lib/utils/url-state.ts';
	import { Plus, Search } from '@lucide/svelte';
	import AdminShell from '#lib/components/admin/AdminShell.svelte';
	import ManageAccountSheet from '#lib/components/admin/ManageAccountSheet.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import InitialsAvatar from '#lib/components/common/InitialsAvatar.svelte';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import * as Table from '#lib/components/ui/table/index.ts';
	import { adminApi, type ServerAccount } from '#lib/services/admin-api.ts';
	import { permissionApi } from '#lib/services/permission-api.ts';
	import { signupApi } from '#lib/services/signup-api.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { routes } from '#lib/routes.ts';
	import { can, type PackedRules } from '#lib/utils/permissions.ts';
	import { formatRelativeTime } from '#lib/utils/formatters.ts';
	import {
		handleErrorWithNotification,
		userFacingErrorMessage
	} from '#lib/utils/error-handling.ts';
	import {
		accountName,
		filterCounts,
		matchesFilter,
		matchesSearch,
		signInLabel,
		vehiclesLabel,
		type AccountFilter
	} from '#lib/utils/admin-accounts.ts';

	const wide = new MediaQuery('min-width: 64rem');
	const FILTERS: { value: AccountFilter; label: string }[] = [
		{ value: 'all', label: 'All' },
		{ value: 'admins', label: 'Admins' },
		{ value: 'waiting', label: 'Waiting' },
		{ value: 'disabled', label: 'Turned off' }
	];

	let accounts = $state<ServerAccount[] | null>(null);
	let loadError = $state<string | null>(null);
	let adminRole = $state<{ id: string; name: string } | null>(null);
	let canManage = $state(false);
	let canApprove = $state(false);
	let canManageRoles = $state(false);
	const opened = page.url.searchParams;
	let query = $state(opened.get('q')?.trim() ?? '');
	let filter = $state<AccountFilter>(
		FILTERS.find(option => option.value === opened.get('show'))?.value ?? 'all'
	);
	const URL_WRITE_DELAY_MS = 300;
	const listParams = () => ({ q: query.trim() || null, show: filter === 'all' ? null : filter });
	let paramsWritten = JSON.stringify(untrack(listParams));
	$effect(() => {
		const params = listParams();
		const key = JSON.stringify(params);
		if (key === paramsWritten) return;
		const timer = setTimeout(() => {
			paramsWritten = key;
			void replaceQuery(params);
		}, URL_WRITE_DELAY_MS);
		return () => clearTimeout(timer);
	});
	let managingId = $state<string | null>(null);
	let rejecting = $state<ServerAccount | null>(null);
	let rejectOpen = $state(false);
	let approvingId = $state<string | null>(null);

	let adminName = $derived(adminRole?.name ?? 'Admin');
	let counts = $derived(accounts ? filterCounts(accounts) : null);
	let shown = $derived(
		(accounts ?? []).filter(
			account => matchesFilter(account, filter) && matchesSearch(account, query)
		)
	);
	let managing = $derived(accounts?.find(account => account.id === managingId) ?? null);
	let managingLastAdmin = $derived(
		managing !== null &&
			managing.admin &&
			managing.status === 'active' &&
			(accounts ?? []).filter(account => account.admin && account.status === 'active').length <= 1
	);

	async function loadAccounts() {
		loadError = null;
		try {
			accounts = await adminApi.listAccounts();
		} catch (e) {
			loadError = userFacingErrorMessage(e);
		}
	}

	async function loadAdminRole() {
		try {
			const admin = (await permissionApi.roles('server')).find(role => role.key === 'admin');
			adminRole = admin ? { id: admin.id, name: admin.name } : null;
		} catch {
			adminRole = null;
		}
	}

	function start(rules: PackedRules) {
		canManage = can(rules, 'server.users.manage');
		canApprove = can(rules, 'server.signup.manage');
		canManageRoles = can(rules, 'server.roles.manage');
		void loadAccounts();
		if (canManageRoles) void loadAdminRole();
	}

	async function approve(account: ServerAccount) {
		if (approvingId) return;
		approvingId = account.id;
		try {
			await signupApi.approve(account.id);
			appStore.showSuccess(`${accountName(account)} can now use VROOM`);
			await loadAccounts();
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't approve the account");
		} finally {
			approvingId = null;
		}
	}

	function askReject(account: ServerAccount) {
		rejecting = account;
		rejectOpen = true;
	}

	async function reject() {
		const account = rejecting;
		if (!account) return;
		try {
			await signupApi.reject(account.id);
		} catch (e) {
			appStore.showError(`Couldn't remove ${account.email}. ${userFacingErrorMessage(e)}`);
			throw e;
		}
		appStore.showSuccess(`Removed ${account.email}`);
		await loadAccounts();
	}

	function you(account: ServerAccount) {
		return account.id === authStore.user?.id;
	}

	function lastActive(account: ServerAccount) {
		if (account.status === 'waiting')
			return `Signed up ${formatRelativeTime(account.createdAt).toLowerCase()}`;
		return formatRelativeTime(account.lastSeenAt);
	}
</script>

<svelte:head>
	<title>Users - VROOM Car Tracker</title>
	<meta name="description" content="Accounts on this VROOM server" />
</svelte:head>

{#snippet description()}
	{#if accounts}
		{accounts.length}
		{accounts.length === 1 ? 'account' : 'accounts'} on this server
	{:else}
		Accounts on this server
	{/if}
{/snippet}

{#snippet invite(rules: PackedRules)}
	{#if can(rules, 'server.signup.manage')}
		<Button size="lg" href="{resolve(routes.adminSettings)}#server-invites">
			<Plus aria-hidden="true" />
			Invite people
		</Button>
	{/if}
{/snippet}

{#snippet roleBadge(account: ServerAccount)}
	{#if account.status === 'waiting'}
		<Badge variant="soon">Waiting for approval</Badge>
	{:else if account.status === 'disabled'}
		<Badge variant="outline">Turned off</Badge>
	{:else if account.admin}
		<Badge variant="info">{adminName}</Badge>
	{:else}
		<span class="text-sm">{account.roles[0] ?? 'Member'}</span>
	{/if}
{/snippet}

{#snippet rowAction(account: ServerAccount)}
	{#if you(account)}{:else if account.status === 'waiting' && canApprove}
		<span class="inline-flex items-center gap-1">
			<Button
				variant="link"
				class="min-h-10 px-1"
				aria-label="Approve {account.email}"
				aria-disabled={approvingId === account.id}
				onclick={() => approve(account)}
			>
				Approve
			</Button>
			<span aria-hidden="true" class="text-muted-foreground">·</span>
			<Button
				variant="link"
				class="min-h-10 px-1"
				aria-label="Reject {account.email}"
				onclick={() => askReject(account)}
			>
				Reject
			</Button>
		</span>
	{:else if account.status !== 'waiting' && canManage}
		<Button
			variant="link"
			class="min-h-10 px-1"
			aria-label="Manage {account.email}"
			onclick={() => (managingId = account.id)}
		>
			Manage
		</Button>
	{/if}
{/snippet}

<AdminShell {description} permission="server.users.read" headerAction={invite} onAllowed={start}>
	{#if loadError}
		<LoadErrorCard title="Couldn't load the accounts" message={loadError} onRetry={loadAccounts} />
	{:else if !accounts || !counts}
		<div class="space-y-3" data-testid="users-loading">
			<Skeleton class="h-12 w-full rounded-lg" />
			{#each [0, 1, 2, 3] as row (row)}
				<Skeleton class="h-16 w-full rounded-lg" />
			{/each}
		</div>
	{:else}
		<div class="space-y-4">
			<div class="flex flex-col gap-3 lg:flex-row lg:items-center">
				<div class="relative lg:w-96">
					<Search
						class="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground"
						aria-hidden="true"
					/>
					<Input
						type="search"
						bind:value={query}
						class="pl-9"
						placeholder="Search name or email"
						aria-label="Search name or email"
					/>
				</div>
				<div class="flex flex-wrap gap-2" role="group" aria-label="Show">
					{#each FILTERS as option (option.value)}
						<Button
							variant={filter === option.value ? 'default' : 'outline'}
							size="lg"
							class="rounded-full"
							aria-pressed={filter === option.value}
							onclick={() => (filter = option.value)}
						>
							{option.label}
							<span class="tabular-nums">{counts[option.value]}</span>
						</Button>
					{/each}
				</div>
			</div>

			{#if shown.length === 0}
				<p class="py-6 text-sm text-muted-foreground" data-testid="users-none">
					{query.trim() ? 'No account matches that search.' : 'No accounts here.'}
				</p>
			{:else if wide.current}
				<Table.Root data-testid="users-table">
					<Table.Header>
						<Table.Row>
							<Table.Head scope="col" class="text-muted-foreground">Person</Table.Head>
							<Table.Head scope="col" class="text-muted-foreground">Role</Table.Head>
							<Table.Head scope="col" class="text-muted-foreground">Sign-in</Table.Head>
							<Table.Head scope="col" class="text-right text-muted-foreground">Vehicles</Table.Head>
							<Table.Head scope="col" class="text-right text-muted-foreground">
								Last active
							</Table.Head>
							<Table.Head scope="col"><span class="sr-only">Actions</span></Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each shown as account (account.id)}
							<Table.Row>
								<Table.Cell class="py-3">
									<span class="block font-medium">
										{accountName(account)}
										{#if you(account)}<span class="font-normal">(you)</span>{/if}
									</span>
									<span class="block text-xs text-muted-foreground">{account.email}</span>
								</Table.Cell>
								<Table.Cell class="py-3">{@render roleBadge(account)}</Table.Cell>
								<Table.Cell class="py-3">{signInLabel(account)}</Table.Cell>
								<Table.Cell class="py-3 text-right tabular-nums">
									{vehiclesLabel(account)}
								</Table.Cell>
								<Table.Cell class="py-3 text-right">{lastActive(account)}</Table.Cell>
								<Table.Cell class="py-3 text-right">{@render rowAction(account)}</Table.Cell>
							</Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			{:else}
				<ul class="divide-y divide-border" data-testid="users-list">
					{#each shown as account (account.id)}
						<li class="flex gap-3 py-3">
							<InitialsAvatar name={accountName(account)} />
							<div class="min-w-0 flex-1 space-y-1">
								<p class="font-medium break-words">
									{accountName(account)}
									{#if you(account)}<span class="font-normal">(you)</span>{/if}
								</p>
								<p class="text-sm break-words text-muted-foreground">
									{[
										signInLabel(account),
										account.status === 'waiting' ? null : vehiclesLabel(account),
										lastActive(account)
									]
										.filter(Boolean)
										.join(' · ')}
								</p>
								<div class="flex flex-wrap items-center gap-2">
									{@render roleBadge(account)}
									{@render rowAction(account)}
								</div>
							</div>
						</li>
					{/each}
				</ul>
			{/if}

			<p class="text-xs text-muted-foreground">
				Admins can't see anyone's vehicles or expenses from here: only counts.
			</p>
		</div>
	{/if}
</AdminShell>

<ManageAccountSheet
	account={managing}
	{adminRole}
	{canManageRoles}
	lastAdmin={managingLastAdmin}
	onClose={() => (managingId = null)}
	onChanged={loadAccounts}
/>

<ConfirmDialog
	bind:open={rejectOpen}
	title="Reject this sign-up?"
	description="{rejecting?.email ??
		'This account'} is deleted. They can try again later if sign-up allows it."
	confirmLabel="Reject"
	onConfirm={reject}
/>
