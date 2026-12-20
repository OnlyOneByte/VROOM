<script lang="ts">
	import { CircleAlert } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { type ExpenseFormState, FUEL_NEEDS_VEHICLE_MESSAGE } from './expense-form-state.svelte';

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
		Fill-ups can't be split across vehicles. Log each one on the vehicle you filled.
	</p>
{/if}
{#if showsOdometerCheckDeferred}
	<p
		id="odometer-check-deferred"
		class="text-xs text-muted-foreground"
		data-testid="odometer-check-deferred"
	>
		This vehicle's past entries aren't on this device, so the odometer reading is checked when this
		entry syncs. If it doesn't fit, the entry waits under Needs attention for you to fix.
	</p>
{/if}
{#if form.vehicleError}
	<div class="space-y-2 text-sm" role="alert" data-testid="vehicle-load-error">
		<p id="vehicle-load-message" class="flex items-start gap-2 text-destructive">
			<CircleAlert class="mt-0.5 h-4 w-4 shrink-0" />
			<span>
				{form.showFuelFields ? FUEL_NEEDS_VEHICLE_MESSAGE : "Couldn't load this vehicle's details."}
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
			Retry
		</Button>
	</div>
{/if}
