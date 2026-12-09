<script lang="ts">
	import { focusFirstProblem } from '#lib/utils/focus.ts';
	import DatePicker from '#lib/components/common/date-picker.svelte';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { page } from '$app/state';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { gotoDynamic } from '#lib/utils/navigation.ts';
	import { keepDraftOnBack } from '#lib/utils/back-draft.svelte.ts';
	import { onMount } from 'svelte';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import {
		validateOdometerForm,
		type OdometerFormErrors
	} from '#lib/utils/odometer-form-validation.ts';
	import { ArrowLeft, Info, LoaderCircle } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import { Textarea } from '#lib/components/ui/textarea/index.ts';
	import PendingPhotoPreview from '#lib/components/expenses/form/PendingPhotoPreview.svelte';
	import { isOdometerOrderError, odometerApi } from '#lib/services/odometer-api.ts';
	import { dateOnlyToISO, formatNumber, toDateInputValue } from '#lib/utils/formatters.ts';
	import FormLayout from '#lib/components/common/form-layout.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import type { LocationFix } from '#lib/location/position.ts';
	import { clearedSinceFormOpened } from '#lib/location/location-cleared.ts';
	import { onlineStatus } from '#lib/stores/offline.svelte.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { classifySyncFailure } from '#lib/utils/sync/classify-failure.ts';
	import { withSyncManager } from '#lib/utils/sync/sync-loader.ts';
	import type { QueuedReading } from '#lib/utils/sync/odometer-outbox.ts';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const driverChip = lazyChunk(
		() => import('#lib/components/drivers/DriverChip.svelte'),
		"Couldn't load the driver picker"
	);
	const locationChip = lazyChunk(
		() => import('#lib/location/LocationChip.svelte'),
		"Couldn't load the location picker"
	);
	let point = $state<LocationFix | null>(null);
	let place = $state('');
	const openedAt = Date.now();
	let vehicleId = $derived(data.vehicleId);
	let returnTo = $derived(
		page.url.searchParams.get('returnTo') || `/vehicles/${vehicleId}?tab=odometer`
	);

	let odometer = $state<string | number | null>('');
	let date = $state(toDateInputValue(new Date()));
	let note = $state('');
	let driverId = $state<string | null | undefined>(undefined);
	let pendingFiles = $state<File[]>([]);

	let isSubmitting = $state(false);

	keepDraftOnBack({
		id: 'odometer-form',
		capture: () => ({ odometer, date, note }),
		restore: draft => ({ odometer, date, note } = draft),
		saving: () => isSubmitting
	});

	onMount(() => trackPendingSave(() => isSubmitting));
	const clientId = crypto.randomUUID();
	const loadOutbox = () => import('#lib/utils/sync/odometer-outbox.ts');
	let outbox: ReturnType<typeof loadOutbox> | undefined;
	onMount(() => {
		outbox = loadOutbox();
		outbox.catch(() => (outbox = undefined));
	});
	let latest = $state<{ odometer: number; date: string } | null>(null);
	let fieldErrors = $state<OdometerFormErrors>({});
	let submitError = $state<string | null>(null);
	let formElement = $state<HTMLFormElement | null>(null);

	let showLatest = $derived.by(() => {
		if (latest === null || fieldErrors.odometer) return false;
		const val = enteredOdometer();
		if (val === undefined || Number.isNaN(val)) return false;
		return val <= latest.odometer && date >= latest.date;
	});

	function clearFieldError(field: 'odometer' | 'date' | 'note') {
		if (fieldErrors[field]) fieldErrors = { ...fieldErrors, [field]: undefined };
	}

	function enteredOdometer(): number | undefined {
		return odometer === '' || odometer === null ? undefined : Number(odometer);
	}

	onMount(async () => {
		try {
			const response = await odometerApi.getEntries(vehicleId, { limit: 1, offset: 0 });
			const first = response.data[0];
			if (first) {
				latest = { odometer: first.odometer, date: toDateInputValue(first.recordedAt) };
			}
		} catch {
			// Without the latest reading, the "Your latest reading is" hint stays hidden.
		}
	});

	function validate(): boolean {
		fieldErrors = validateOdometerForm({ odometer: enteredOdometer(), date, note });
		return Object.keys(fieldErrors).length === 0;
	}

	async function handleSubmit() {
		submitError = null;
		if (!validate()) {
			await focusFirstProblem(formElement);
			return;
		}

		isSubmitting = true;
		const cleared = clearedSinceFormOpened(authStore.user?.id, openedAt);
		const reading = {
			clientId,
			odometer: Number(odometer),
			recordedAt: dateOnlyToISO(date),
			note: note || undefined,
			...(driverId !== undefined && { driverId }),
			...(point && !cleared && { latE6: point.latE6, lngE6: point.lngE6 }),
			...(place && !cleared?.labels && { location: place })
		};
		try {
			if (await save(reading)) await gotoDynamic(returnTo);
		} finally {
			isSubmitting = false;
		}
	}

	async function save(reading: Omit<QueuedReading, 'vehicleId'>): Promise<boolean> {
		if (!onlineStatus.current) return saveOnDevice(reading, true);
		try {
			const entry = await odometerApi.create(vehicleId, reading);
			if (pendingFiles.length > 0) {
				let failCount = 0;
				for (const file of pendingFiles) {
					try {
						await odometerApi.uploadPhoto(entry.id, file);
					} catch {
						failCount++;
					}
				}
				if (failCount > 0 && import.meta.env.DEV) {
					console.error(`${failCount} photo(s) failed to upload`);
				}
				pendingFiles = [];
			}
			return true;
		} catch (e) {
			if (classifySyncFailure(e) === 'transient') return saveOnDevice(reading, false);
			if (isOdometerOrderError(e)) fieldErrors = { odometer: userFacingErrorMessage(e) };
			else submitError = `Couldn't save the reading. ${userFacingErrorMessage(e)}`;
			await focusFirstProblem(formElement);
			return false;
		}
	}

	async function saveOnDevice(
		reading: Omit<QueuedReading, 'vehicleId'>,
		shrink: boolean
	): Promise<boolean> {
		const owner = authStore.user?.id;
		const queued =
			!!owner &&
			(await (outbox ?? loadOutbox())
				.then(module =>
					module.queueReading(owner, { ...reading, vehicleId }, pendingFiles, { shrink })
				)
				.catch(() => false));
		if (queued !== true) {
			submitError =
				queued || "Couldn't save the reading on this device. Try again when you're online.";
			await focusFirstProblem(formElement);
			return false;
		}
		pendingFiles = [];
		appStore.addNotification({
			type: 'info',
			message: "Reading saved on this device. It syncs when you're back online."
		});
		void withSyncManager(manager => manager.requestAutoSync());
		return true;
	}
</script>

<svelte:head>
	<title>Add odometer reading - VROOM Car Tracker</title>
	<meta name="description" content="Add a new odometer reading" />
</svelte:head>

<FormLayout>
	<div class="mb-6">
		<PageHeader title="Add odometer reading">
			{#snippet back()}
				<Button
					variant="outline"
					size="icon-lg"
					class="shrink-0 rounded-full"
					aria-label="Back"
					onclick={() => gotoDynamic(returnTo)}
				>
					<ArrowLeft class="size-5" />
				</Button>
			{/snippet}
		</PageHeader>
	</div>

	<form
		bind:this={formElement}
		class="space-y-6"
		onsubmit={e => {
			e.preventDefault();
			handleSubmit();
		}}
	>
		<div class="space-y-2">
			<Label for="odometer">Odometer reading</Label>
			<Input
				id="odometer"
				type="number"
				inputmode="numeric"
				placeholder="e.g. 45000"
				bind:value={odometer}
				class={fieldErrors.odometer ? 'border-destructive' : ''}
				aria-invalid={!!fieldErrors.odometer}
				oninput={() => clearFieldError('odometer')}
				aria-describedby={fieldErrors.odometer ? 'odometer-error' : undefined}
			/>
			{#if fieldErrors.odometer}
				<FormFieldError id="odometer-error">{fieldErrors.odometer}</FormFieldError>
			{/if}
			<div role="status">
				{#if showLatest}
					<p class="flex items-center gap-2 text-sm text-muted-foreground">
						<Info class="h-4 w-4 shrink-0" aria-hidden="true" />
						Your latest reading is {latest ? formatNumber(latest.odometer, 0) : ''}.
					</p>
				{/if}
			</div>
		</div>

		<div class="space-y-2">
			<Label for="date">Date</Label>
			<DatePicker
				id="date"
				bind:value={
					() => date,
					v => {
						date = v ?? '';
						clearFieldError('date');
					}
				}
				placeholder="Pick a date"
				class={fieldErrors.date ? 'border-destructive' : ''}
				aria-invalid={!!fieldErrors.date}
				aria-describedby={fieldErrors.date ? 'date-error' : undefined}
			/>
			{#if fieldErrors.date}
				<FormFieldError id="date-error">{fieldErrors.date}</FormFieldError>
			{/if}
		</div>

		{#await driverChip.promise then { default: DriverChip }}
			<DriverChip id="odometer-driver" {vehicleId} bind:value={driverId} />
		{:catch}{/await}

		{#if settingsStore.settings?.locationEnabled}
			{#await locationChip.promise then { default: LocationChip }}
				<LocationChip
					id="odometer-location"
					value={point}
					precision={settingsStore.settings.locationPrecision ?? 'exact'}
					demo={authStore.user?.demo === true}
					auto={settingsStore.settings.locationAutoTag === true}
					label={place}
					onChange={next => {
						point = next;
						place = '';
					}}
					onLabel={picked => (place = picked)}
				/>
			{:catch}
				<LoadErrorCard
					compact
					title="Couldn't load the location picker"
					message={locationChip.message}
					onRetry={locationChip.retry}
				/>
			{/await}
		{/if}

		<div class="space-y-2">
			<Label for="note">
				Note <span class="font-normal text-muted-foreground">(optional)</span>
			</Label>
			<Textarea
				id="note"
				placeholder="e.g. Oil change visit"
				bind:value={note}
				rows={3}
				class={fieldErrors.note ? 'border-destructive' : ''}
				aria-invalid={!!fieldErrors.note}
				oninput={() => clearFieldError('note')}
				aria-describedby={fieldErrors.note ? 'note-error' : undefined}
			/>
			{#if fieldErrors.note}
				<FormFieldError id="note-error">{fieldErrors.note}</FormFieldError>
			{/if}
			<p class="text-xs text-muted-foreground">{note.length}/500</p>
		</div>

		<PendingPhotoPreview
			entityNoun="reading"
			category="odometer_readings"
			files={pendingFiles}
			onAdd={file => (pendingFiles = [...pendingFiles, file])}
			onRemove={i => (pendingFiles = pendingFiles.filter((_, idx) => idx !== i))}
		/>

		{#if submitError}
			<FormFieldError id="submit-error" tabindex={-1} class="rounded-md bg-destructive/10 p-3">
				{submitError}
			</FormFieldError>
		{/if}

		<div class="flex flex-wrap gap-3 border-t border-border pt-6">
			<Button
				type="button"
				variant="outline"
				size="lg"
				onclick={() => gotoDynamic(returnTo)}
				class="ml-auto rounded-full"
			>
				Cancel
			</Button>
			<Button type="submit" size="lg" disabled={isSubmitting} class="rounded-full">
				{#if isSubmitting}
					<LoaderCircle class="mr-2 h-4 w-4 animate-spin" />
				{/if}
				Save reading
			</Button>
		</div>
	</form>
</FormLayout>
