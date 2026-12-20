<script lang="ts">
	import { ShieldCheck } from '@lucide/svelte';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { insuranceApi } from '#lib/services/insurance-api.ts';
	import { coverageValue } from '#lib/utils/insurance-coverage.ts';
	import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';
	import type { InsurancePolicy, InsuranceCoverage } from '#lib/types/index.ts';

	interface Props {
		policyId: string;
		carriedOver: InsuranceCoverage[];
		onConfirmed: (_policy: InsurancePolicy) => void;
		onEditTerm: () => void;
	}

	let { policyId, carriedOver, onConfirmed, onEditTerm }: Props = $props();

	let confirming = $state(false);

	async function confirmCarriedOver() {
		const id = policyId;
		confirming = true;
		try {
			onConfirmed(await insuranceApi.confirmCarriedOverCoverages(id));
		} catch (err) {
			handleErrorWithNotification(err, "Couldn't confirm the coverage");
		} finally {
			confirming = false;
		}
	}
</script>

<Alert role="note">
	<ShieldCheck aria-hidden="true" />
	<AlertTitle class="line-clamp-none">Check the coverage we carried over</AlertTitle>
	<AlertDescription class="text-foreground!">
		<p>
			Your earlier entry came across as {carriedOver.map(c => coverageValue(c)).join(' · ')}.
			Confirm it if it's right, or edit the term to change it.
		</p>
		<div class="mt-2 flex flex-wrap gap-2">
			<Button class="h-10" disabled={confirming} onclick={confirmCarriedOver}>
				{confirming ? 'Confirming…' : 'Looks right'}
			</Button>
			<Button class="h-10" variant="outline" onclick={onEditTerm}>Edit term</Button>
		</div>
	</AlertDescription>
</Alert>
