<script lang="ts">
	import { syncConflicts, syncManager, type SyncConflict } from '#lib/utils/sync/sync-manager.ts';
	import { TriangleAlert, Check, X, LoaderCircle } from '@lucide/svelte';
	import {
		Dialog,
		DialogContent,
		DialogDescription,
		DialogHeader,
		DialogTitle
	} from '#lib/components/ui/dialog/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.ts';
	import { formatCurrency, formatDate } from '#lib/utils/formatters.ts';
	import { getCategoryLabel } from '#lib/utils/chart-colors.ts';

	let showModal = $state(false);
	let currentConflict = $state<SyncConflict | null>(null);
	let resolving = $state(false);
	let failed = $state(false);
	let opening = 0;

	let dismissedBatch = $state<SyncConflict[] | null>(null);

	$effect(() => {
		const conflicts = syncConflicts.current;
		if (conflicts.length > 0 && !showModal && conflicts !== dismissedBatch) {
			currentConflict = conflicts[0] ?? null;
			opening++;
			failed = false;
			showModal = true;
		}
	});

	async function resolveConflict(resolution: 'keep_local' | 'keep_server') {
		const conflict = currentConflict;
		if (!conflict) return;

		resolving = true;
		failed = false;
		const attempt = opening;

		try {
			const success = await syncManager.resolveConflict(conflict, resolution);

			if (success) {
				const remaining = syncConflicts.current.filter(c => c.id !== conflict.id);
				syncConflicts.current = remaining;

				if (currentConflict?.id !== conflict.id) return;
				if (remaining.length > 0) {
					currentConflict = remaining[0] ?? null;
				} else {
					closeModal();
				}
			} else if (attempt === opening) {
				failed = true;
			}
		} catch (error) {
			if (attempt === opening) failed = true;
			if (import.meta.env.DEV) console.error('Failed to resolve conflict:', error);
		} finally {
			resolving = false;
		}
	}

	function closeModal() {
		failed = false;
		dismissedBatch = syncConflicts.current;
		showModal = false;
		currentConflict = null;
	}

	function formatAmount(amount: number): string {
		return formatCurrency(amount);
	}

	const CONFLICT_COPY = {
		create: {
			title: 'Changed on the server',
			description:
				"It was edited on the server after it synced. Pick the version to keep. Your other expenses aren't affected.",
			local: 'Your version (local)',
			keepLocal: 'Keep my version',
			keepServer: 'Keep server version'
		},
		update: {
			title: 'Changed on the server too',
			description:
				'You edited this expense offline, and it was also changed on the server. Pick the version to keep.',
			local: 'Your offline edit',
			keepLocal: 'Keep my edit',
			keepServer: 'Keep server version'
		},
		delete: {
			title: 'Changed after you deleted it',
			description:
				'You deleted this expense offline, but it was changed on the server since. Delete it anyway, or keep it.',
			local: 'Deleted on this device',
			keepLocal: 'Delete it anyway',
			keepServer: 'Keep the expense'
		}
	};

	let copy = $derived(CONFLICT_COPY[currentConflict?.change?.kind ?? 'create']);
</script>

<Dialog
	bind:open={showModal}
	onOpenChange={open => {
		if (!open) dismissedBatch = syncConflicts.current;
	}}
>
	<DialogContent class="flex max-w-2xl flex-col gap-3 p-4 sm:gap-4 sm:p-6">
		{#if currentConflict}
			<DialogHeader>
				<div class="flex items-center gap-3">
					<TriangleAlert class="h-6 w-6 text-warning" />
					<div>
						<DialogTitle>Sync conflict detected</DialogTitle>
						<DialogDescription>
							{syncConflicts.current.length} conflict{syncConflicts.current.length !== 1 ? 's' : ''}
							need{syncConflicts.current.length === 1 ? 's' : ''} resolution
						</DialogDescription>
					</div>
				</div>
			</DialogHeader>

			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div
				class="min-h-0 overflow-y-auto rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
				role="region"
				aria-label="Both versions"
				tabindex="0"
			>
				<div class="space-y-3 pr-4 sm:space-y-6">
					<Alert role="note">
						<TriangleAlert class="h-4 w-4" />
						<AlertTitle>{copy.title}</AlertTitle>
						<AlertDescription>{copy.description}</AlertDescription>
					</Alert>

					<div class="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-4">
						<div class="border border-primary/30 rounded-lg p-3 sm:p-4">
							<div class="mb-2 flex items-center gap-2 sm:mb-3">
								<div class="w-3 h-3 bg-primary rounded-full"></div>
								<h4 class="font-medium">{copy.local}</h4>
							</div>

							{#if currentConflict.change?.kind === 'delete'}
								<p class="text-sm text-muted-foreground">
									You deleted this expense while offline. Delete it anyway to remove the server
									version too.
								</p>
							{:else}
								<div class="space-y-1 text-sm sm:space-y-2">
									<div class="flex justify-between">
										<span class="text-muted-foreground">Category:</span>
										<span class="font-medium">
											{getCategoryLabel(currentConflict.localExpense.category)}
										</span>
									</div>
									{#if currentConflict.localExpense.tags && currentConflict.localExpense.tags.length > 0}
										<div class="flex justify-between">
											<span class="text-muted-foreground">Tags:</span>
											<span class="font-medium">
												{currentConflict.localExpense.tags.join(', ')}
											</span>
										</div>
									{/if}
									<div class="flex justify-between">
										<span class="text-muted-foreground">Amount:</span>
										<span class="font-medium">
											{formatAmount(currentConflict.localExpense.amount)}
										</span>
									</div>
									<div class="flex justify-between">
										<span class="text-muted-foreground">Date:</span>
										<span class="font-medium">{formatDate(currentConflict.localExpense.date)}</span>
									</div>
									{#if currentConflict.localExpense.description}
										<div>
											<span class="text-muted-foreground">Description:</span>
											<p class="font-medium mt-1">{currentConflict.localExpense.description}</p>
										</div>
									{/if}
									{#if currentConflict.localExpense.volume}
										<div class="flex justify-between">
											<span class="text-muted-foreground">Volume:</span>
											<span class="font-medium">{currentConflict.localExpense.volume}</span>
										</div>
									{/if}
									{#if currentConflict.localExpense.charge}
										<div class="flex justify-between">
											<span class="text-muted-foreground">Charge:</span>
											<span class="font-medium">{currentConflict.localExpense.charge}</span>
										</div>
									{/if}
								</div>
							{/if}
						</div>

						<div class="border border-chart-2/30 rounded-lg p-3 sm:p-4">
							<div class="mb-2 flex items-center gap-2 sm:mb-3">
								<div class="w-3 h-3 bg-chart-2 rounded-full"></div>
								<h4 class="font-medium">Server version</h4>
							</div>

							<div class="space-y-1 text-sm sm:space-y-2">
								<div class="flex justify-between">
									<span class="text-muted-foreground">Category:</span>
									<span class="font-medium">
										{getCategoryLabel(currentConflict.serverExpense.category ?? '')}
									</span>
								</div>
								<div class="flex justify-between">
									<span class="text-muted-foreground">Tags:</span>
									<span class="font-medium">{currentConflict.serverExpense.tags.join(', ')}</span>
								</div>
								<div class="flex justify-between">
									<span class="text-muted-foreground">Amount:</span>
									<span class="font-medium">
										{formatAmount(currentConflict.serverExpense.amount)}
									</span>
								</div>
								<div class="flex justify-between">
									<span class="text-muted-foreground">Date:</span>
									<span class="font-medium">{formatDate(currentConflict.serverExpense.date)}</span>
								</div>
								{#if currentConflict.serverExpense.description}
									<div>
										<span class="text-muted-foreground">Description:</span>
										<p class="font-medium mt-1">{currentConflict.serverExpense.description}</p>
									</div>
								{/if}
								{#if currentConflict.serverExpense.volume}
									<div class="flex justify-between">
										<span class="text-muted-foreground">Volume:</span>
										<span class="font-medium">{currentConflict.serverExpense.volume}</span>
									</div>
								{/if}
								{#if currentConflict.serverExpense.charge}
									<div class="flex justify-between">
										<span class="text-muted-foreground">Charge:</span>
										<span class="font-medium">{currentConflict.serverExpense.charge}</span>
									</div>
								{/if}
							</div>
						</div>
					</div>
				</div>
			</div>

			{#if failed}
				<Alert variant="destructive" role="alert">
					<TriangleAlert class="h-4 w-4" />
					<AlertTitle>Couldn't save your choice</AlertTitle>
					<AlertDescription>
						It may not have reached the server. Check your connection, then choose again.
					</AlertDescription>
				</Alert>
			{/if}

			<div
				class="flex shrink-0 flex-col gap-2 border-t border-border pt-3 sm:flex-row sm:gap-3 sm:pt-4"
			>
				<Button
					onclick={() => resolveConflict('keep_local')}
					disabled={resolving}
					class="sm:flex-1"
				>
					<Check class="h-4 w-4 mr-2" />
					{copy.keepLocal}
				</Button>

				<Button
					variant="secondary"
					onclick={() => resolveConflict('keep_server')}
					disabled={resolving}
					class="sm:flex-1"
				>
					<Check class="h-4 w-4 mr-2" />
					{copy.keepServer}
				</Button>

				<Button variant="ghost" onclick={closeModal} disabled={resolving}>
					<X class="h-4 w-4 mr-1" />
					Skip
				</Button>
			</div>

			{#if resolving}
				<div class="absolute inset-0 bg-background/75 flex items-center justify-center rounded-lg">
					<div class="flex items-center gap-2">
						<LoaderCircle class="w-5 h-5 animate-spin text-primary" />
						<span class="text-muted-foreground">Resolving conflict...</span>
					</div>
				</div>
			{/if}
		{/if}
	</DialogContent>
</Dialog>
