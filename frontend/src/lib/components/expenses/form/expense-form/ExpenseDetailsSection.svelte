<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { tick, type Snippet } from 'svelte';
	import { ChevronDown } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import {
		Collapsible,
		CollapsibleContent,
		CollapsibleTrigger
	} from '#lib/components/ui/collapsible/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { focusFirstButton, focusLeftOn } from '#lib/utils/focus.ts';
	import type { LazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import type { EnergyMode } from '../FuelFieldsSection.svelte';
	import type { ExpenseFormState } from './expense-form-state.svelte';
	import { queuedPhotoKey } from '#lib/utils/sync/queued-photo-key.ts';
	import { loadQueuedPhotos } from './expense-form-loaders';
	import { GROUP_LOCKED } from './quick-classes';

	interface Props {
		form: ExpenseFormState;
		editGrid: boolean;
		quickAdd: boolean;
		energyMode: EnergyMode;
		open: boolean;
		mounted: boolean;
		isRetrying: boolean;
		photosRetryFailed: boolean;
		retry: (_load: () => Promise<void>) => Promise<void>;
		mileageField: Snippet;
		notesFields: LazyChunk<typeof import('./ExpenseNotesFields.svelte')>;
		fuelTypeFields: LazyChunk<typeof import('../FuelTypeFields.svelte')>;
		photoPreview: LazyChunk<typeof import('../PendingPhotoPreview.svelte')>;
	}

	let {
		form,
		editGrid,
		quickAdd,
		energyMode,
		open = $bindable(),
		mounted,
		isRetrying,
		photosRetryFailed = $bindable(),
		retry,
		mileageField,
		notesFields,
		fuelTypeFields,
		photoPreview
	}: Props = $props();

	let photoPicker = $state<HTMLDivElement | null>(null);

	const queuedPhotos = $derived(
		form.queuedExpense ? queuedPhotoKey(form.queuedExpense) : undefined
	);

	const detailsSummary = $derived.by(() => {
		const lead = form.showFuelFields
			? energyMode === 'charging'
				? m.expf_sum_charging_type()
				: m.expf_sum_fuel_type()
			: form.asksForMileage
				? m.expf_sum_odometer()
				: m.expf_sum_where();
		const rest = form.showFuelFields || form.asksForMileage ? [m.expf_sum_where_lower()] : [];
		const photos = form.isEditMode ? [] : [m.expf_sum_receipt()];
		return [lead, ...rest, m.expf_sum_note(), m.expf_sum_tags(), ...photos].join(', ');
	});

	async function retryQueuedPhotos(photoKey: string) {
		if (isRetrying) return;
		const origin = document.activeElement;
		photosRetryFailed = false;
		await tick();
		await retry(() => loadQueuedPhotos(form, photoKey));
		photosRetryFailed = form.queuedPhotosUnreadable;
		if (photosRetryFailed) return;
		await tick();
		if (focusLeftOn(origin)) focusFirstButton(photoPicker);
	}
</script>

{#snippet detailsBody()}
	<fieldset
		disabled={form.isGroupEditMode}
		class="min-w-0 space-y-5 {form.isGroupEditMode ? GROUP_LOCKED : ''}"
	>
		{#if !form.showFuelFields && form.asksForMileage}
			{@render mileageField()}
		{/if}

		{#if form.showFuelFields && form.vehicle}
			{#await fuelTypeFields.promise then { default: FuelTypeFields }}
				{#key energyMode}
					<FuelTypeFields
						{energyMode}
						bind:fuelType={form.formData.fuelType}
						bind:chargerType={form.formData.chargerType}
						bind:missedFillup={form.formData.missedFillup}
						onBlur={form.handleBlur}
					/>
				{/key}
			{:catch}
				<LoadErrorCard
					compact
					data-testid="fuel-type-fields-load-error"
					title={m.expf_fuel_type_failed()}
					message={fuelTypeFields.message}
					onRetry={fuelTypeFields.retry}
				/>
			{/await}
		{/if}

		{#await notesFields.promise then { default: ExpenseNotesFields }}
			<ExpenseNotesFields
				bind:description={form.formData.description}
				bind:location={form.formData.location}
				bind:tags={form.formData.tags}
				tagError={form.errors['tags']}
				tagTouched={form.touched['tags']}
				tagSuggestions={form.tagSuggestions}
			/>
		{:catch}
			<LoadErrorCard
				compact
				data-testid="notes-fields-load-error"
				title={m.expf_notes_failed()}
				message={notesFields.message}
				onRetry={notesFields.retry}
				onRecovered={() => document.getElementById('description')?.focus()}
			/>
		{/await}
	</fieldset>

	{#if !form.isEditMode && form.queuedPhotosUnreadable && queuedPhotos}
		{@const photoKey = queuedPhotos}
		<div class="space-y-2" data-testid="queued-photos-unreadable">
			<h2 class="text-sm font-medium text-foreground">{m.expf_photos_receipts()}</h2>
			<p id="queued-photos-message" class="text-sm text-muted-foreground">
				{m.expf_queued_photos_unreadable()}
			</p>
			<Button
				variant="outline"
				size="lg"
				aria-describedby="queued-photos-message"
				aria-disabled={isRetrying}
				onclick={() => retryQueuedPhotos(photoKey)}
			>
				{m.common_retry()}
			</Button>
			<p role="status" class="min-h-5 text-sm text-muted-foreground">
				{#if photosRetryFailed}{m.expf_queued_photos_still()}{/if}
			</p>
		</div>
	{:else if !form.isEditMode}
		<div
			bind:this={photoPicker}
			role="group"
			aria-label={m.expf_photos_receipts()}
			tabindex="-1"
			class="rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
		>
			{#await photoPreview.promise then { default: PendingPhotoPreview }}
				<PendingPhotoPreview
					files={form.pendingFiles}
					onAdd={file => (form.pendingFiles = [...form.pendingFiles, file])}
					onRemove={i => (form.pendingFiles = form.pendingFiles.filter((_, idx) => idx !== i))}
				/>
			{:catch}
				<LoadErrorCard
					compact
					data-testid="photo-preview-load-error"
					title={m.expf_photos_failed()}
					message={photoPreview.message}
					onRetry={photoPreview.retry}
					onRecovered={() => focusFirstButton(photoPicker)}
				/>
			{/await}
		</div>
	{/if}
{/snippet}

{#if editGrid}
	{@render detailsBody()}
{:else}
	<Collapsible bind:open>
		<CollapsibleTrigger
			class="flex min-h-12 w-full items-center justify-between gap-3 text-left font-medium outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring {quickAdd
				? 'border-y px-0 hover:underline'
				: 'rounded-md border bg-background px-3 text-sm hover:bg-muted'}"
		>
			<span class="shrink-0">{m.expf_more_details()}</span>
			<span class="flex min-w-0 items-center gap-1 text-xs font-normal text-muted-foreground">
				<span class="truncate">{detailsSummary}</span>
				<ChevronDown
					class="size-4 shrink-0 transition-transform {open ? 'rotate-180' : ''}"
					aria-hidden="true"
				/>
			</span>
		</CollapsibleTrigger>
		<CollapsibleContent class="space-y-5 pt-5">
			{#if open || mounted}
				{@render detailsBody()}
			{/if}
		</CollapsibleContent>
	</Collapsible>
{/if}
