<script lang="ts">
	import { Calculator } from '@lucide/svelte';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import { formatCurrency } from '#lib/utils/formatters.ts';
	import type { PremiumRecalculationView } from '#lib/types/index.ts';

	interface Props {
		recalculation: PremiumRecalculationView;
		onConfirm: () => Promise<void>;
	}

	let { recalculation, onConfirm }: Props = $props();

	let open = $state(false);
	let stored = $derived(formatCurrency(recalculation.storedPremium));
	let recalculated = $derived(formatCurrency(recalculation.recalculatedPremium));
	let summary = $derived(
		`It was saved before a time zone fix and books ${stored}. Recalculated, it comes to ${recalculated}.`
	);
</script>

<Alert role="note" data-testid="premium-recalculation">
	<Calculator class="h-4 w-4" aria-hidden="true" />
	<AlertTitle>This premium may be one month too high</AlertTitle>
	<AlertDescription class="space-y-3">
		<p>{summary}</p>
		<Button variant="outline" size="sm" class="h-10" onclick={() => (open = true)}>
			Recalculate premium
		</Button>
	</AlertDescription>
</Alert>

<ConfirmDialog
	bind:open
	title="Recalculate premium?"
	description="The premium expenses keep their receipts, notes and tags. Only the amounts change, and only when you save."
	confirmLabel="Save recalculated premium"
	destructive={false}
	{onConfirm}
>
	<table class="w-full text-sm">
		<thead>
			<tr class="text-xs text-muted-foreground">
				<th scope="col" class="py-1 text-left font-normal"><span class="sr-only">Amount</span></th>
				<th scope="col" class="py-1 text-right font-normal">Stored</th>
				<th scope="col" class="py-1 text-right font-normal">Recalculated</th>
			</tr>
		</thead>
		<tbody>
			<tr>
				<th scope="row" class="py-1 text-left font-medium text-foreground">Premium</th>
				<td class="py-1 text-right tabular-nums text-foreground">{stored}</td>
				<td class="py-1 text-right font-semibold tabular-nums text-foreground">{recalculated}</td>
			</tr>
			{#if recalculation.shares.length > 1}
				{#each recalculation.shares as share, i (i)}
					<tr>
						<th scope="row" class="py-1 text-left font-normal break-words text-muted-foreground">
							{share.name}
						</th>
						<td class="py-1 text-right tabular-nums text-muted-foreground">
							{formatCurrency(share.storedPremium)}
						</td>
						<td class="py-1 text-right tabular-nums text-foreground">
							{formatCurrency(share.recalculatedPremium)}
						</td>
					</tr>
				{/each}
			{/if}
		</tbody>
	</table>
</ConfirmDialog>
