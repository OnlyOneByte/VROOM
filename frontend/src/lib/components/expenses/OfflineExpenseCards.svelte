<script lang="ts">
	import { Clock, CircleCheck, X, TriangleAlert } from '@lucide/svelte';
	import { m } from '#lib/paraglide/messages.js';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import * as CardNs from '#lib/components/ui/card/index.ts';
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';
	import { INCOMPLETE_FUEL_REASON, type OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';
	import { DISPLAY_LIMITS } from '#lib/constants/limits.ts';
	import { formatCurrency, formatDate } from '#lib/utils/formatters.ts';
	import { getCategoryLabel } from '#lib/utils/chart-colors.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';

	interface Props {
		pendingExpenses: OfflineExpense[];
		needsAttentionExpenses?: OfflineExpense[];
		syncedExpenses: OfflineExpense[];
		onRemovePending: (_id: string) => void;
		onRemoveNeedsAttention?: (_id: string) => void;
	}

	let {
		pendingExpenses,
		needsAttentionExpenses = [],
		syncedExpenses,
		onRemovePending,
		onRemoveNeedsAttention
	}: Props = $props();

	const removeNeedsAttention = $derived(onRemoveNeedsAttention ?? onRemovePending);

	let discardTarget = $state<{ expense: OfflineExpense; remove: (_id: string) => void } | null>(
		null
	);
	let confirmOpen = $state(false);

	function askToDiscard(expense: OfflineExpense, remove: (_id: string) => void) {
		discardTarget = { expense, remove };
		confirmOpen = true;
	}

	function discardDescription(expense: OfflineExpense): string {
		return expense.serverId
			? m.exp_discard_photos_body({ label: describeEntry(expense) })
			: m.exp_discard_unsynced_body({ label: describeEntry(expense) });
	}

	function describeEntry(expense: OfflineExpense): string {
		return m.exp_entry_describe({
			amount: formatCurrency(expense.amount),
			category: getCategoryLabel(expense.category),
			date: formatDate(expense.date)
		});
	}
</script>

{#if pendingExpenses.length > 0}
	<CardNs.Root>
		<CardNs.Header>
			<div class="flex items-center justify-between">
				<div>
					<CardNs.Title>
						{m.exp_pending_sync({ count: pendingExpenses.length })}
					</CardNs.Title>
					<CardNs.Description>{m.exp_pending_sync_body()}</CardNs.Description>
				</div>
				<div class="p-2 rounded-lg bg-warning/10">
					<Clock class="h-5 w-5 text-warning" />
				</div>
			</div>
		</CardNs.Header>
		<CardNs.Content>
			<div class="space-y-3">
				{#each pendingExpenses as expense (expense.id)}
					<div
						class="flex items-center gap-3 p-3 bg-warning/10 border border-warning/20 rounded-lg"
					>
						<Button
							variant="ghost"
							size="icon-lg"
							onclick={() => askToDiscard(expense, onRemovePending)}
							class="-m-3 flex-shrink-0 text-muted-foreground hover:text-destructive"
							aria-label={m.exp_discard_pending()}
							title={m.exp_discard_pending()}
						>
							<X class="h-4 w-4" />
						</Button>
						<div class="flex-1">
							<div class="flex items-center gap-2 mb-1">
								<Badge variant="secondary">
									{getCategoryLabel(expense.category)}
								</Badge>
								{#if expense.tags && expense.tags.length > 0}
									<span class="text-sm text-muted-foreground">
										{expense.tags.join(', ')}
									</span>
								{/if}
								<span class="text-sm text-muted-foreground">
									{formatDate(expense.date)}
								</span>
							</div>
							<div class="text-sm text-muted-foreground">
								{formatCurrency(expense.amount)}
								{#if expense.description}
									• {expense.description}
								{/if}
							</div>
						</div>
						<Clock class="h-4 w-4 text-warning flex-shrink-0" />
					</div>
				{/each}
			</div>
		</CardNs.Content>
	</CardNs.Root>
{/if}

{#if needsAttentionExpenses.length > 0}
	<CardNs.Root>
		<CardNs.Header>
			<div class="flex items-center justify-between">
				<div>
					<CardNs.Title>
						{m.exp_needs_attention_count({ count: needsAttentionExpenses.length })}
					</CardNs.Title>
					<CardNs.Description>
						{m.exp_needs_attention_body()}
					</CardNs.Description>
				</div>
				<div class="p-2 rounded-lg bg-warning/10">
					<TriangleAlert class="h-5 w-5 text-warning" />
				</div>
			</div>
		</CardNs.Header>
		<CardNs.Content>
			<div class="space-y-3">
				{#each needsAttentionExpenses as expense (expense.id)}
					<div
						class="flex items-center gap-3 p-3 bg-warning/10 border border-warning/20 rounded-lg"
					>
						<Button
							variant="ghost"
							size="icon-lg"
							onclick={() => askToDiscard(expense, removeNeedsAttention)}
							class="-m-3 flex-shrink-0 text-muted-foreground hover:text-destructive"
							aria-label={m.exp_discard_entry()}
							title={m.exp_discard_entry()}
						>
							<X class="h-4 w-4" />
						</Button>
						<div class="flex-1">
							<div class="flex items-center gap-2 mb-1">
								<Badge variant="secondary">{getCategoryLabel(expense.category)}</Badge>
								{#if expense.tags && expense.tags.length > 0}
									<span class="text-sm text-muted-foreground">{expense.tags.join(', ')}</span>
								{/if}
								<span class="text-sm text-muted-foreground">{formatDate(expense.date)}</span>
							</div>
							<div class="text-sm text-muted-foreground">
								{formatCurrency(expense.amount)}
								{#if expense.description}
									• {expense.description}
								{/if}
							</div>
							{#if expense.serverId}
								<div class="text-sm text-foreground mt-1">
									{m.exp_reached_server()}
									{expense.attentionReason ?? m.exp_photo_upload_failed()}
								</div>
							{:else if expense.attentionReason}
								<div class="text-sm text-foreground mt-1">
									{expense.attentionReason === INCOMPLETE_FUEL_REASON
										? m.exp_incomplete_fuel()
										: m.exp_server_rejected({ reason: expense.attentionReason })}
								</div>
							{/if}
							{#if !expense.serverId}
								<Button
									variant="outline"
									size="lg"
									href={`${resolve(routes.expenseNew)}?queued=${encodeURIComponent(expense.id)}`}
									class="mt-2"
									aria-label={m.exp_edit_label({ label: describeEntry(expense) })}
								>
									{m.exp_edit()}
								</Button>
							{/if}
						</div>
						<TriangleAlert class="h-4 w-4 text-warning flex-shrink-0" />
					</div>
				{/each}
			</div>
		</CardNs.Content>
	</CardNs.Root>
{/if}

{#if syncedExpenses.length > 0}
	<CardNs.Root>
		<CardNs.Header>
			<div class="flex items-center justify-between">
				<div>
					<CardNs.Title>
						{m.exp_recently_synced({ count: syncedExpenses.length })}
					</CardNs.Title>
					<CardNs.Description>{m.exp_recently_synced_body()}</CardNs.Description>
				</div>
				<div class="p-2 rounded-lg bg-chart-2/10">
					<CircleCheck class="h-5 w-5 text-chart-2" />
				</div>
			</div>
		</CardNs.Header>
		<CardNs.Content>
			<div class="space-y-3">
				{#each syncedExpenses.slice(0, DISPLAY_LIMITS.RECENT_SYNCED_EXPENSES) as expense (expense.id)}
					<div
						class="flex items-center justify-between p-3 bg-chart-2/10 border border-chart-2/20 rounded-lg"
					>
						<div class="flex-1">
							<div class="flex items-center gap-2 mb-1">
								<Badge variant="secondary">
									{getCategoryLabel(expense.category)}
								</Badge>
								{#if expense.tags && expense.tags.length > 0}
									<span class="text-sm text-muted-foreground">
										{expense.tags.join(', ')}
									</span>
								{/if}
								<span class="text-sm text-muted-foreground">
									{formatDate(expense.date)}
								</span>
							</div>
							<div class="text-sm text-muted-foreground">
								{formatCurrency(expense.amount)}
								{#if expense.description}
									• {expense.description}
								{/if}
							</div>
						</div>
						<CircleCheck class="h-4 w-4 text-chart-2" />
					</div>
				{/each}
			</div>
		</CardNs.Content>
	</CardNs.Root>
{/if}

<ConfirmDialog
	bind:open={confirmOpen}
	title={discardTarget?.expense.serverId
		? m.exp_discard_photos_title()
		: m.exp_discard_unsynced_title()}
	description={discardTarget ? discardDescription(discardTarget.expense) : ''}
	confirmLabel={discardTarget?.expense.serverId ? m.exp_discard_photos() : m.exp_discard()}
	onConfirm={() => {
		if (discardTarget) discardTarget.remove(discardTarget.expense.id);
	}}
/>
