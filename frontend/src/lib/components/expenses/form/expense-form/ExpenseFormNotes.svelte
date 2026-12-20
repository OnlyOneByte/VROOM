<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { Info, TriangleAlert } from '@lucide/svelte';
	import { INCOMPLETE_FUEL_REASON } from '#lib/utils/sync/incomplete-fuel.ts';
	import type { ExpenseFormState } from './expense-form-state.svelte';

	interface Props {
		form: ExpenseFormState;
		mayEdit: boolean;
	}

	let { form, mayEdit }: Props = $props();
</script>

{#if form.queuedExpense}
	<div
		class="flex items-start gap-3 rounded-lg border bg-muted/50 p-4"
		data-testid="queued-edit-note"
	>
		<TriangleAlert class="mt-0.5 h-4 w-4 shrink-0 text-warning" />
		<div class="space-y-1 text-sm text-foreground">
			<p class="font-medium">{m.expf_queued_failed()}</p>
			{#if form.queuedExpense.attentionReason}
				<p>
					{form.queuedExpense.attentionReason === INCOMPLETE_FUEL_REASON
						? m.exp_incomplete_fuel()
						: form.queuedExpense.attentionReason}
				</p>
			{/if}
			<p class="text-muted-foreground">
				{m.expf_queued_fix()}
			</p>
		</div>
	</div>
{/if}

{#if form.isGroupEditMode && mayEdit}
	<div
		class="flex items-start gap-3 rounded-lg border bg-muted/50 p-4"
		data-testid="split-edit-note"
	>
		<Info class="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
		<p class="text-sm text-foreground">
			{m.expf_split_edit_note()}
		</p>
	</div>
{/if}
