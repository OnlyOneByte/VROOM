<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { CircleAlert } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { type ExpenseFormState, fuelNeedsVehicleMessage } from './expense-form-state.svelte';

	interface Props {
		form: ExpenseFormState;
		showsOdometerCheckDeferred: boolean;
		isRetrying: boolean;
		retryButton: HTMLButtonElement | null;
		onRetry: () => void;
	}

	let {
		form,
		showsOdometerCheckDeferred,
		isRetrying,
		retryButton = $bindable(),
		onRetry
	}: Props = $props();
</script>

{#if form.showFuelSplitHint}
	<p id="fuel-split-hint" class="text-xs text-muted-foreground" data-testid="fuel-split-hint">
		{m.expf_fuel_split_hint()}
	</p>
{/if}
{#if showsOdometerCheckDeferred}
	<p
		id="odometer-check-deferred"
		class="text-xs text-muted-foreground"
		data-testid="odometer-check-deferred"
	>
		{m.expf_odometer_deferred()}
	</p>
{/if}
{#if form.vehicleError}
	<div class="space-y-2 text-sm" role="alert" data-testid="vehicle-load-error">
		<p id="vehicle-load-message" class="flex items-start gap-2 text-destructive">
			<CircleAlert class="mt-0.5 h-4 w-4 shrink-0" />
			<span>
				{form.showFuelFields ? fuelNeedsVehicleMessage() : m.expf_vehicle_details_failed()}
				{form.vehicleError}
			</span>
		</p>
		<Button
			bind:ref={retryButton}
			variant="outline"
			size="lg"
			aria-describedby="vehicle-load-message"
			aria-disabled={isRetrying}
			onclick={onRetry}
		>
			{m.common_retry()}
		</Button>
	</div>
{/if}
