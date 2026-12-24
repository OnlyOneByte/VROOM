<script lang="ts">
	import { Calculator } from '@lucide/svelte';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { insuranceApi } from '#lib/services/insurance-api.ts';
	import { formatCurrency } from '#lib/utils/formatters.ts';
	import type { InsuranceTerm, TermPremiumCheck } from '#lib/types/index.ts';

	interface Props {
		policyId: string;
		term: InsuranceTerm;
		onReview: (_recalculated: number) => void;
	}

	let { policyId, term, onReview }: Props = $props();

	let check = $state<TermPremiumCheck | null>(null);
	let latestRequest = 0;

	async function loadCheck(request: number, forPolicy: string, forTerm: InsuranceTerm) {
		try {
			const found = await insuranceApi.checkTermPremium(forPolicy, forTerm);
			if (request === latestRequest) check = found;
		} catch {
			if (request === latestRequest) check = null;
		}
	}

	$effect(() => {
		check = null;
		void loadCheck(++latestRequest, policyId, term);
	});
</script>

{#if check?.offer}
	{@const offer = check}
	<Alert role="note" data-testid="premium-check">
		<Calculator class="h-4 w-4" aria-hidden="true" />
		<AlertDescription class="space-y-3">
			<p>
				This premium is higher than VROOM calculates from the term's dates and rate (stored {formatCurrency(
					offer.stored
				)}, calculated {formatCurrency(offer.recalculated)}). Premiums saved from UTC+13 or UTC+14
				before the first VROOM release after 0.2.0 could be one month too high. Review and save the
				term to correct it.
			</p>
			<Button variant="outline" size="sm" class="h-10" onclick={() => onReview(offer.recalculated)}>
				Review term
			</Button>
		</AlertDescription>
	</Alert>
{/if}
