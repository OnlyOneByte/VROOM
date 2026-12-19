<script lang="ts">
	import { Button } from '#lib/components/ui/button/index.ts';
	import { m } from '#lib/paraglide/messages.js';
	import { withSyncManager } from '#lib/utils/sync/sync-loader.ts';
	import {
		clearSaveFailure,
		photoFailureCause,
		queuedEditHref
	} from '#lib/utils/sync/announce-failure.ts';
	import { removeOfflineExpense } from '#lib/utils/sync/expense-outbox.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import type { PendingRowState } from '#lib/utils/sync/pending-rows.ts';
	import { retryDelete } from '#lib/utils/pending-deletes.svelte.ts';
	import { applyMyChanges, reloadLatest, retryEdit } from '#lib/utils/pending-edits.svelte.ts';
	import { expenseEditHref } from './expense-table-actions';

	interface Props {
		pending: PendingRowState;
		entryId: string;
		returnTo: string;
		label: string;
		deleteKey?: string;
		canWrite?: boolean;
	}

	let { pending, entryId, returnTo, label, deleteKey = entryId, canWrite = true }: Props = $props();
	let confirmDiscard = $state(false);
	let confirmKeep = $state(false);
	let writable = $derived(canWrite && pending.editable !== false);
</script>

{#if pending.status === 'saving'}
	<span
		class="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
		data-testid="pending-sync-note"
	>
		{m.exp_sync_unsynced()}
	</span>
{:else if pending.kind === 'delete'}
	<div class="flex flex-wrap items-center gap-2 whitespace-normal" data-testid="delete-failed-note">
		<span class="text-xs text-destructive">
			{m.exp_not_deleted({ error: pending.error ?? '' })}
		</span>
		{#if writable}
			<Button
				variant="outline"
				size="sm"
				class="h-7"
				aria-label={m.exp_retry_deleting_label({ label })}
				onclick={event => {
					event.stopPropagation();
					const { changeId } = pending;
					if (changeId) withSyncManager(manager => manager.retryEntry(changeId));
					else retryDelete(deleteKey);
				}}
			>
				{m.common_retry()}
			</Button>
			{#if pending.changeId}
				<Button
					variant="ghost"
					size="sm"
					class="h-7"
					aria-label={m.exp_keep_label({ label })}
					onclick={event => {
						event.stopPropagation();
						confirmKeep = true;
					}}
				>
					{m.exp_keep()}
				</Button>
			{/if}
		{/if}
	</div>
	{#if pending.changeId}
		<ConfirmDialog
			bind:open={confirmKeep}
			title={m.exp_keep_title()}
			description={m.exp_keep_body({ label })}
			confirmLabel={m.exp_keep()}
			destructive={false}
			onConfirm={() => {
				const changeId = pending.changeId;
				if (!changeId) return;
				removeOfflineExpense(changeId);
				clearSaveFailure(changeId);
			}}
		/>
	{/if}
{:else if pending.kind === 'edit' && pending.conflict}
	<div class="flex flex-wrap items-center gap-2 whitespace-normal" data-testid="edit-conflict-note">
		<span class="text-xs text-destructive">{pending.error}</span>
		{#if writable}
			<Button
				variant="outline"
				size="sm"
				class="h-7"
				aria-label={m.exp_apply_label({ label })}
				onclick={event => {
					event.stopPropagation();
					applyMyChanges(entryId);
				}}
			>
				{m.exp_apply()}
			</Button>
		{/if}
		<Button
			variant="ghost"
			size="sm"
			class="h-7"
			aria-label={m.exp_reload_label({ label })}
			onclick={event => {
				event.stopPropagation();
				void reloadLatest(entryId);
			}}
		>
			{m.exp_reload()}
		</Button>
	</div>
{:else if pending.kind === 'edit'}
	<div class="flex flex-wrap items-center gap-2 whitespace-normal" data-testid="edit-failed-note">
		<span class="text-xs text-destructive">
			{m.exp_changes_not_saved({ error: pending.error ?? '' })}
		</span>
		{#if writable}
			<Button
				variant="outline"
				size="sm"
				class="h-7"
				aria-label={m.exp_retry_changes_label({ label })}
				onclick={event => {
					event.stopPropagation();
					const { changeId } = pending;
					if (changeId) withSyncManager(manager => manager.retryEntry(changeId));
					else retryEdit(entryId);
				}}
			>
				{m.common_retry()}
			</Button>
			<Button
				variant="ghost"
				size="sm"
				class="h-7"
				aria-label={m.exp_edit_label({ label })}
				href={expenseEditHref(entryId, returnTo)}
			>
				{m.exp_edit()}
			</Button>
		{/if}
	</div>
{:else}
	<div class="flex flex-wrap items-center gap-2 whitespace-normal" data-testid="pending-sync-error">
		<span class="text-xs text-destructive">
			{pending.reachedServer
				? m.exp_receipt_not_uploaded({ cause: photoFailureCause(pending.error ?? '') })
				: m.exp_not_saved_error({ error: pending.error ?? '' })}
		</span>
		<Button
			variant="outline"
			size="sm"
			class="h-7"
			aria-label={pending.reachedServer
				? m.exp_retry_receipt_label({ label })
				: m.exp_retry_saving_label({ label })}
			onclick={() => withSyncManager(manager => manager.retryEntry(entryId))}
		>
			{m.common_retry()}
		</Button>
		{#if pending.editable}
			<Button
				variant="ghost"
				size="sm"
				class="h-7"
				aria-label={m.exp_edit_label({ label })}
				href={queuedEditHref(entryId, returnTo)}
			>
				{m.exp_edit()}
			</Button>
		{/if}
		<Button
			variant="ghost"
			size="sm"
			class="h-7 text-destructive hover:text-destructive"
			aria-label={m.exp_discard_label({ label })}
			onclick={() => (confirmDiscard = true)}
		>
			{m.exp_discard()}
		</Button>
	</div>
	<ConfirmDialog
		bind:open={confirmDiscard}
		title={pending.reachedServer ? m.exp_discard_photos_title() : m.exp_discard_unsynced_title()}
		description={pending.reachedServer
			? m.exp_discard_photos_body({ label })
			: m.exp_discard_unsynced_body({ label })}
		confirmLabel={pending.reachedServer ? m.exp_discard_photos() : m.exp_discard()}
		onConfirm={() => {
			removeOfflineExpense(entryId);
			clearSaveFailure(entryId);
		}}
	/>
{/if}
