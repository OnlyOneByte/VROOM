<script lang="ts">
	import { untrack } from 'svelte';
	import { focusFirstProblem } from '#lib/utils/focus.ts';
	import { LoaderCircle } from '@lucide/svelte';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Textarea } from '#lib/components/ui/textarea/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import DatePicker from '#lib/components/common/date-picker.svelte';
	import MoneyInput from '#lib/components/common/MoneyInput.svelte';
	import Segmented from '#lib/components/common/Segmented.svelte';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { dateOnlyToISO, toDateInputValue } from '#lib/utils/formatters.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import type { Vehicle } from '#lib/types/index.ts';

	type Outcome = 'sold' | 'other';

	interface Props {
		open: boolean;
		vehicleId: string;
		vehicleName: string;
		currency?: string;
		onArchived: (_vehicle: Vehicle) => void;
	}

	let { open = $bindable(false), vehicleId, vehicleName, currency, onArchived }: Props = $props();

	const OUTCOMES = [
		{ value: 'sold', label: 'Sold it' },
		{ value: 'other', label: 'Scrapped or gave it away' }
	] as const;

	let outcome = $state<Outcome>('sold');
	let soldOn = $state(toDateInputValue(new Date()));
	let salePrice = $state<number | string | null>(null);
	let note = $state('');
	let dateError = $state<string | null>(null);
	let isSaving = $state(false);
	let form = $state<HTMLFormElement | null>(null);

	$effect(() => {
		if (!open) return;
		untrack(() => {
			outcome = 'sold';
			soldOn = toDateInputValue(new Date());
			salePrice = null;
			note = '';
			dateError = null;
		});
	});

	let sold = $derived(outcome === 'sold');
	let price = $derived(
		salePrice === null || salePrice === '' || Number.isNaN(Number(salePrice))
			? null
			: Number(salePrice)
	);

	async function handleSubmit() {
		if (isSaving) return;
		dateError = sold && !soldOn ? 'Pick the date you sold it' : null;
		if (dateError) {
			await focusFirstProblem(form);
			return;
		}
		isSaving = true;
		try {
			const archived = await vehicleApi.archiveVehicle(vehicleId, {
				soldAt: sold ? dateOnlyToISO(soldOn) : null,
				salePrice: sold ? price : null,
				note: note.trim() || null
			});
			appStore.addNotification({
				type: 'success',
				message: `${vehicleName} is archived. Its history stays here.`
			});
			open = false;
			onArchived(archived);
		} catch (error) {
			appStore.addNotification({
				type: 'error',
				message: `Couldn't archive ${vehicleName}. ${userFacingErrorMessage(error)}`
			});
		} finally {
			isSaving = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title>Archive {vehicleName}?</Dialog.Title>
			<Dialog.Description>
				It leaves your garage, dashboard and reminders. Its history stays, and you can unarchive it
				at any time.
			</Dialog.Description>
		</Dialog.Header>
		<form
			bind:this={form}
			class="space-y-4"
			onsubmit={e => {
				e.preventDefault();
				void handleSubmit();
			}}
		>
			<Segmented
				label="What happened to it?"
				value={outcome}
				options={OUTCOMES}
				onValueChange={value => (outcome = value)}
			/>
			{#if sold}
				<div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
					<div class="space-y-1">
						<Label for="archive-sold-on">Sale date *</Label>
						<DatePicker
							id="archive-sold-on"
							bind:value={soldOn}
							placeholder="Sale date"
							aria-invalid={dateError ? true : undefined}
							aria-describedby={dateError ? 'archive-sold-on-error' : undefined}
						/>
						{#if dateError}
							<FormFieldError id="archive-sold-on-error">{dateError}</FormFieldError>
						{/if}
					</div>
					<div class="space-y-1">
						<Label for="archive-sale-price">Sale price (optional)</Label>
						<MoneyInput id="archive-sale-price" bind:value={salePrice} {currency} />
					</div>
				</div>
			{/if}
			<div class="space-y-1">
				<Label for="archive-note">Note (optional)</Label>
				<Textarea
					id="archive-note"
					bind:value={note}
					rows={2}
					maxlength={500}
					placeholder={sold ? 'Who bought it, or anything to remember' : 'What happened'}
				/>
			</div>
			<Dialog.Footer>
				<Button type="button" variant="outline" onclick={() => (open = false)} disabled={isSaving}>
					Cancel
				</Button>
				<Button type="submit" disabled={isSaving}>
					{#if isSaving}
						<LoaderCircle class="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
					{/if}
					Archive vehicle
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
