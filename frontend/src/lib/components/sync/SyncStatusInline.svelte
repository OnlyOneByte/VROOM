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
	import { OUTBOX_KINDS, type OutboxKind } from '#lib/utils/sync/outboxes.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { countParked, countPendingSync } from '#lib/utils/sync/pending-expenses.ts';
	import { routes } from '#lib/routes.ts';
	import { resolve } from '$app/paths';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';
	import { m } from '#lib/paraglide/messages.js';

	let { isExpanded = true } = $props();

	let pendingCount = $derived(countPendingSync(offlineExpenseQueue.current));
	let parkedCount = $derived(countParked(offlineExpenseQueue.current));
	let parkedLinkLabel = $derived(
		parkedCount === 1
			? m.sync_panel_parked_link_one()
			: m.sync_panel_parked_link({ count: parkedCount })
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
						? m.sync_still_attention_one()
						: m.sync_still_attention({ count: result.needsAttention })
				);
			} else if (result.synced > 0) {
				appStore.showSuccess(
					result.synced === 1
						? m.sync_expenses_synced_one()
						: m.sync_expenses_synced({ count: result.synced })
				);
			}
		} catch (error) {
			handleErrorWithNotification(error, m.sync_retry_failed());
		} finally {
			isRetryingParked = false;
		}
	}

	const UNSENT: Record<OutboxKind, () => string> = {
		expenses: m.sync_unsent_expenses,
		readings: m.sync_unsent_readings,
		reminders: m.sync_unsent_reminders,
		vehicles: m.sync_unsent_vehicles
	};

	function counted(count: number, one: () => string, many: (_inputs: { count: number }) => string) {
		return count === 1 ? one() : many({ count });
	}

	async function handleManualSync() {
		if (!onlineStatus.current || pendingCount === 0) return;
		try {
			const result = await syncManager.syncAll();
			if (result.failed > 0) {
				appStore.showError(
					counted(result.failed, m.sync_expenses_failed_one, m.sync_expenses_failed)
				);
			}
			for (const kind of OUTBOX_KINDS) {
				if (result[`${kind}Unsent`]) {
					appStore.showError(UNSENT[kind]());
				}
			}
			if (result.needsAttention > 0) {
				appStore.showWarning(
					counted(result.needsAttention, m.sync_needs_attention_one, m.sync_needs_attention)
				);
			}
			if (result.conflicts.length > 0) {
				appStore.showWarning(
					counted(
						result.conflicts.length,
						m.sync_conflicts_to_resolve_one,
						m.sync_conflicts_to_resolve
					)
				);
			}
			if (
				result.synced > 0 &&
				result.failed + result.needsAttention + result.conflicts.length === 0
			) {
				appStore.showSuccess(
					counted(result.synced, m.sync_expenses_synced_one, m.sync_expenses_synced)
				);
			}
		} catch (error) {
			handleErrorWithNotification(error, m.sync_failed());
		}
	}
</script>

<div
	bind:this={statusPanel}
	tabindex="-1"
	role="group"
	aria-label={m.nav_sync_status()}
	class="py-1 space-y-2 rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring"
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
				<span class="text-muted-foreground">{m.sync_connection()}</span>
				{#snippet connectionStatusSnippet()}
					{@const ConnectionIcon = onlineStatus.current ? Wifi : WifiOff}
					<Badge
						variant={onlineStatus.current ? 'default' : 'destructive'}
						class="text-xs px-2 py-0.5 gap-1"
					>
						<ConnectionIcon class="h-3 w-3" />
						<span>{onlineStatus.current ? m.sync_online() : m.sync_offline()}</span>
					</Badge>
				{/snippet}
				{@render connectionStatusSnippet()}
			</div>

			{#if pendingCount > 0}
				<div class="flex items-center justify-between text-xs">
					<span class="text-muted-foreground">{m.sync_panel_pending()}</span>
					<Badge variant="secondary" class="text-xs px-2 py-0.5 gap-1">
						<Clock class="h-3 w-3" />
						<span>{pendingCount}</span>
					</Badge>
				</div>
			{/if}

			{#if parkedCount > 0}
				<div class="flex items-center justify-between text-xs">
					<span class="text-muted-foreground">{m.sync_panel_needs_attention()}</span>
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
					<span class="text-muted-foreground">{m.sync_panel_conflicts()}</span>
					<Badge variant="destructive" class="text-xs px-2 py-0.5 gap-1">
						<CircleAlert class="h-3 w-3" />
						<span>{syncConflicts.current.length}</span>
					</Badge>
				</div>
			{/if}

			{#if backupEnabled.current || sheetsSyncEnabled.current}
				<div class="flex items-center justify-between text-xs">
					<span class="text-muted-foreground">{m.sync_last_backup()}</span>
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
					{m.sync_fix_storage()}
				</a>
			{/if}

			{#if lastDataChangeTime.current}
				<div class="flex items-center justify-between text-xs">
					<span class="text-muted-foreground">{m.sync_last_change()}</span>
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
					{isRetryingParked ? m.sync_retrying() : m.sync_retry_parked({ count: parkedCount })}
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
					aria-label={isExpanded ? undefined : m.sync_retry_connection()}
					title={isExpanded ? undefined : m.sync_retry_connection_title()}
					class={isExpanded ? 'w-full h-7 text-xs max-lg:h-10' : ''}
				>
					<RefreshCw
						class="{isExpanded ? 'h-3 w-3 mr-1.5' : 'h-4 w-4'} {authStore.recheckingSession
							? 'animate-spin'
							: ''}"
					/>
					{#if isExpanded}
						{authStore.recheckingSession ? m.sync_checking() : m.sync_retry_connection()}
					{/if}
				</Button>
			{/if}

			{#if pendingCount > 0}
				<Button
					size={isExpanded ? 'sm' : 'icon-lg'}
					variant={isExpanded ? 'default' : 'ghost'}
					onclick={handleManualSync}
					disabled={syncState.current === 'syncing'}
					aria-label={isExpanded ? undefined : m.sync_now_label()}
					aria-busy={syncState.current === 'syncing'}
					title={isExpanded
						? undefined
						: counted(pendingCount, m.sync_pending_expenses_one, m.sync_pending_expenses)}
					class={isExpanded ? 'w-full h-7 text-xs max-lg:h-10' : ''}
				>
					<RefreshCw
						class="{isExpanded ? 'h-3 w-3 mr-1.5' : 'h-4 w-4'} {syncState.current === 'syncing'
							? 'animate-spin'
							: ''}"
					/>
					{#if isExpanded}
						{syncState.current === 'syncing' ? m.sync_syncing() : m.sync_now_label()}
					{/if}
				</Button>
			{/if}
		</div>
	{/if}
</div>
