<script lang="ts">
	import { Info, TriangleAlert } from '@lucide/svelte';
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
			<p class="font-medium">This entry couldn't sync.</p>
			{#if form.queuedExpense.attentionReason}
				<p>{form.queuedExpense.attentionReason}</p>
			{/if}
			<p class="text-muted-foreground">
				Fix it here and save, and it goes back in the queue to sync.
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
			You can change the vehicles and amounts of a split here. To change its date, category,
			mileage, description, location or tags, delete the split and add it again.
		</p>
	</div>
{/if}
