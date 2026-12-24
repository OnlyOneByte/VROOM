<script lang="ts">
	import { Calculator, Pencil } from '@lucide/svelte';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { insuranceApi } from '#lib/services/insurance-api.ts';
	import { formatCurrency } from '#lib/utils/formatters.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import type { TermPremiumCheck } from '#lib/types/index.ts';

	interface Props {
		policyId: string;
		termId: string;
		onEdit: () => void;
	}

	let { policyId, termId, onEdit }: Props = $props();

	let check = $state<TermPremiumCheck | null>(null);
	let checkError = $state<string | null>(null);
	let latestRequest = 0;

	async function loadCheck(request: number, forPolicy: string, forTerm: string) {
		try {
			const found = await insuranceApi.checkTermPremium(forPolicy, forTerm);
			if (request === latestRequest) check = found;
		} catch (err) {
			if (request === latestRequest) checkError = userFacingErrorMessage(err);
		}
	}

	function startCheck(forPolicy: string, forTerm: string) {
		check = null;
		checkError = null;
		return loadCheck(++latestRequest, forPolicy, forTerm);
	}

	$effect(() => {
		void startCheck(policyId, termId);
	});
</script>

{#if checkError}
	<LoadErrorCard
		compact
		title="Couldn't check this term's premium"
		message={checkError}
		onRetry={() => startCheck(policyId, termId)}
		data-testid="premium-check-error"
	/>
{:else if check?.offer}
	{@const stored = formatCurrency(check.stored)}
	{@const calculated = formatCurrency(check.recalculated)}
	<Alert role="note" data-testid="premium-check">
		<Calculator class="h-4 w-4" aria-hidden="true" />
		<AlertDescription class="space-y-3">
			<p>
				This premium is higher than VROOM calculates from the term's dates and rate (stored {stored},
				calculated {calculated}). Premiums saved from UTC+13 or UTC+14 before the first VROOM
				release after 0.2.0 could be one month too high. If yours is, edit the term and enter {calculated}.
				Saving a new premium replaces this term's premium expenses, including their receipts and
				payer assignments.
			</p>
			<Button variant="outline" size="sm" class="h-10" onclick={onEdit}>
				<Pencil />
				Edit term
			</Button>
		</AlertDescription>
	</Alert>
{/if}
