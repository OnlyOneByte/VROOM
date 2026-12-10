<script lang="ts">
	import { tick } from 'svelte';
	import { focusLeftOn } from '#lib/utils/focus.ts';
	import { syncState, onlineStatus, offlineExpenseQueue } from '#lib/stores/offline.svelte.ts';
	import {
		syncManager,
		lastBackupTime,
		lastSheetsSync,
		lastDataChangeTime,
		backupEnabled,
		sheetsSyncEnabled,
		syncConflicts,
		providerNeedsAttention
	} from '#lib/utils/sync/sync-manager.ts';
	import { RefreshCw, CircleAlert, Clock, Wifi, WifiOff, TriangleAlert } from '@lucide/svelte';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { formatCompactRelativeTime } from '#lib/utils/formatters.ts';
	import { getSyncStatusInfo } from '#lib/utils/sync/sync-status.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { countParked, countPendingSync } from '#lib/utils/sync/pending-expenses.ts';
	import { routes } from '#lib/routes.ts';
	import { resolve } from '$app/paths';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';

	let { isExpanded = true } = $props();

	let pendingCount = $derived(countPendingSync(offlineExpenseQueue.current));
	let parkedCount = $derived(countParked(offlineExpenseQueue.current));
	let parkedLinkLabel = $derived(
		parkedCount === 1
			? '1 expense needs attention — open expenses'
			: `${parkedCount} expenses need attention — open expenses`
	);

	let statusInfo = $derived(
		getSyncStatusInfo({
			isOnline: onlineStatus.current,
			syncStatus: syncState.current,
			pendingCount,
			conflictsCount: syncConflicts.current.length,
			serverReachable: !authStore.sessionUnverified,
			providerNeedsAttention: providerNeedsAttention.current
		})
	);

	let announcedStatus = $derived(
		getSyncStatusInfo({
			isOnline: onlineStatus.current,
			syncStatus: 'idle',
			pendingCount: 0,
			conflictsCount: syncConflicts.current.length,
			serverReachable: !authStore.sessionUnverified,
			providerNeedsAttention: providerNeedsAttention.current
		}).text
	);

	let statusPanel = $state<HTMLElement | null>(null);

	async function retrySession() {
		if (authStore.recheckingSession) return;
		const origin = document.activeElement;
		await authStore.recheckSession();
		if (authStore.sessionUnverified || !authStore.isAuthenticated) return;
		await tick();
		if (focusLeftOn(origin)) statusPanel?.focus({ preventScroll: true });
	}

	let isRetryingParked = $state(false);

	async function handleRetryParked() {
		if (
			!onlineStatus.current ||
			parkedCount === 0 ||
			isRetryingParked ||
			syncState.current === 'syncing'
		)
			return;
		isRetryingParked = true;
		try {
			const result = await syncManager.retryParked();
			if (result.needsAttention > 0) {
				appStore.showWarning(
					result.needsAttention === 1
						? '1 expense still needs attention — open expenses to fix it'
						: `${result.needsAttention} expenses still need attention — open expenses to fix them`
				);
			} else if (result.synced > 0) {
				appStore.showSuccess(
					result.synced === 1 ? '1 expense synced' : `${result.synced} expenses synced`
				);
			}
		} catch (error) {
			handleErrorWithNotification(error, 'Retry failed');
		} finally {
			isRetryingParked = false;
		}
	}

	function plural(count: number, noun: string): string {
		return `${count} ${noun}${count === 1 ? '' : 's'}`;
	}

	async function handleManualSync() {
		if (!onlineStatus.current || pendingCount === 0) return;
		try {
			const result = await syncManager.syncAll();
			if (result.failed > 0) {
				appStore.showError(`${plural(result.failed, 'expense')} couldn't sync. VROOM will retry.`);
			}
			if (result.readingsUnsent) {
				appStore.showError("Odometer changes couldn't sync. VROOM will retry.");
			}
			if (result.remindersUnsent) {
				appStore.showError("Reminder changes couldn't sync. VROOM will retry.");
			}
			if (result.vehiclesUnsent) {
				appStore.showError("Vehicle changes couldn't sync. VROOM will retry.");
			}
			if (result.needsAttention > 0) {
				appStore.showWarning(
					`${plural(result.needsAttention, 'expense')} need${result.needsAttention === 1 ? 's' : ''} attention — open expenses to fix ${result.needsAttention === 1 ? 'it' : 'them'}`
				);
			}
			if (result.conflicts.length > 0) {
				appStore.showWarning(`${plural(result.conflicts.length, 'sync conflict')} to resolve`);
			}
			if (
				result.synced > 0 &&
				result.failed + result.needsAttention + result.conflicts.length === 0
			) {
				appStore.showSuccess(`${plural(result.synced, 'expense')} synced`);
			}
		} catch (error) {
			handleErrorWithNotification(error, 'Sync failed');
		}
	}
</script>

<div
	bind:this={statusPanel}
	tabindex="-1"
	role="group"
	aria-label="Sync status"
	class="py-1 space-y-2 rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50"
>
	<span class="sr-only" role="status" aria-live="off">{statusInfo.text}</span>
	<span class="sr-only" aria-live="polite" data-testid="sync-status-announcement">
		{announcedStatus}
	</span>
	{#if isExpanded}
		<div class="px-3 space-y-2">
			<div class="flex items-center justify-between">
				{#snippet statusHeader()}
					{@const StatusIcon = statusInfo.icon}
					<div class="flex items-center gap-2 {statusInfo.color}" aria-hidden="true">
						<StatusIcon class="h-4 w-4 {syncState.current === 'syncing' ? 'animate-spin' : ''}" />
						<span class="text-xs font-medium">{statusInfo.text}</span>
					</div>
				{/snippet}
				{@render statusHeader()}
			</div>

			<div class="flex items-center justify-between text-xs">
				<span class="text-muted-foreground">Connection</span>
				{#snippet connectionStatusSnippet()}
					{@const ConnectionIcon = onlineStatus.current ? Wifi : WifiOff}
					<Badge
						variant={onlineStatus.current ? 'default' : 'destructive'}
						class="text-xs px-2 py-0.5 gap-1"
					>
						<ConnectionIcon class="h-3 w-3" />
						<span>{onlineStatus.current ? 'Online' : 'Offline'}</span>
					</Badge>
				{/snippet}
				{@render connectionStatusSnippet()}
			</div>

			{#if pendingCount > 0}
				<div class="flex items-center justify-between text-xs">
					<span class="text-muted-foreground">Pending</span>
					<Badge variant="secondary" class="text-xs px-2 py-0.5 gap-1">
						<Clock class="h-3 w-3" />
						<span>{pendingCount}</span>
					</Badge>
				</div>
			{/if}

			{#if parkedCount > 0}
				<div class="flex items-center justify-between text-xs">
					<span class="text-muted-foreground">Needs attention</span>
					<a
						href={resolve(routes.expenses)}
						aria-label={parkedLinkLabel}
						class="rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						<Badge variant="destructive" class="text-xs px-2 py-0.5 gap-1">
							<TriangleAlert class="h-3 w-3" />
							<span>{parkedCount}</span>
						</Badge>
					</a>
				</div>
			{/if}

			{#if syncConflicts.current.length > 0}
				<div class="flex items-center justify-between text-xs">
					<span class="text-muted-foreground">Conflicts</span>
					<Badge variant="destructive" class="text-xs px-2 py-0.5 gap-1">
						<CircleAlert class="h-3 w-3" />
						<span>{syncConflicts.current.length}</span>
					</Badge>
				</div>
			{/if}

			{#if backupEnabled.current || sheetsSyncEnabled.current}
				<div class="flex items-center justify-between text-xs">
					<span class="text-muted-foreground">Last backup</span>
					<span class="text-foreground">
						{formatCompactRelativeTime(lastBackupTime.current ?? lastSheetsSync.current)}
					</span>
				</div>
			{/if}

			{#if providerNeedsAttention.current}
				<a
					href={resolve(routes.settingsStorage)}
					class="block rounded-sm text-xs font-medium text-accent-ink underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					Fix it in Settings → Backups and storage
				</a>
			{/if}

			{#if lastDataChangeTime.current}
				<div class="flex items-center justify-between text-xs">
					<span class="text-muted-foreground">Last change</span>
					<span class="text-foreground">
						{formatCompactRelativeTime(lastDataChangeTime.current)}
					</span>
				</div>
			{/if}

			{#if onlineStatus.current && parkedCount > 0}
				<Button
					size="sm"
					variant="outline"
					onclick={handleRetryParked}
					aria-disabled={isRetryingParked || syncState.current === 'syncing'}
					aria-busy={isRetryingParked}
					class="w-full h-7 text-xs max-lg:h-10"
				>
					<RefreshCw class="h-3 w-3 mr-1.5 {isRetryingParked ? 'animate-spin' : ''}" />
					{isRetryingParked ? 'Retrying...' : `Retry ${parkedCount} needing attention`}
				</Button>
			{/if}
		</div>
	{:else}
		{#snippet collapsedIcon()}
			{@const StatusIcon = statusInfo.icon}
			<div class="flex justify-center px-3">
				<div class="{statusInfo.color} relative" title={statusInfo.text} aria-hidden="true">
					<StatusIcon class="h-5 w-5 {syncState.current === 'syncing' ? 'animate-spin' : ''}" />
					{#if pendingCount > 0}
						<Badge
							variant="secondary"
							class="absolute -top-2 -right-2.5 text-xs font-bold h-4 min-w-4 px-1 py-0 flex items-center justify-center"
						>
							{pendingCount > 9 ? '9+' : pendingCount}
						</Badge>
					{/if}
				</div>
			</div>
		{/snippet}
		{@render collapsedIcon()}
	{/if}

	{#if onlineStatus.current && (authStore.sessionUnverified || pendingCount > 0)}
		<div class={isExpanded ? 'px-3 space-y-2' : 'flex flex-col items-center gap-2'}>
			{#if authStore.sessionUnverified}
				<Button
					size={isExpanded ? 'sm' : 'icon-lg'}
					variant={isExpanded ? 'outline' : 'ghost'}
					onclick={retrySession}
					aria-disabled={authStore.recheckingSession}
					aria-busy={authStore.recheckingSession}
					aria-label={isExpanded ? undefined : 'Retry connection'}
					title={isExpanded ? undefined : "Can't reach VROOM. Retry connection"}
					class={isExpanded ? 'w-full h-7 text-xs max-lg:h-10' : ''}
				>
					<RefreshCw
						class="{isExpanded ? 'h-3 w-3 mr-1.5' : 'h-4 w-4'} {authStore.recheckingSession
							? 'animate-spin'
							: ''}"
					/>
					{#if isExpanded}
						{authStore.recheckingSession ? 'Checking...' : 'Retry connection'}
					{/if}
				</Button>
			{/if}

			{#if pendingCount > 0}
				<Button
					size={isExpanded ? 'sm' : 'icon-lg'}
					variant={isExpanded ? 'default' : 'ghost'}
					onclick={handleManualSync}
					disabled={syncState.current === 'syncing'}
					aria-label={isExpanded ? undefined : 'Sync now'}
					aria-busy={syncState.current === 'syncing'}
					title={isExpanded
						? undefined
						: `Sync ${pendingCount} pending ${pendingCount === 1 ? 'expense' : 'expenses'}`}
					class={isExpanded ? 'w-full h-7 text-xs max-lg:h-10' : ''}
				>
					<RefreshCw
						class="{isExpanded ? 'h-3 w-3 mr-1.5' : 'h-4 w-4'} {syncState.current === 'syncing'
							? 'animate-spin'
							: ''}"
					/>
					{#if isExpanded}
						{syncState.current === 'syncing' ? 'Syncing...' : 'Sync now'}
					{/if}
				</Button>
			{/if}
		</div>
	{/if}
</div>
