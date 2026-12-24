<script lang="ts">
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { focusFirstProblem } from '#lib/utils/focus.ts';
	import DatePicker from '#lib/components/common/date-picker.svelte';
	import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { page } from '$app/state';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { gotoDynamic } from '#lib/utils/navigation.ts';
	import { onDestroy, onMount, untrack } from 'svelte';
	import { cachedReads, onlineStatus } from '#lib/stores/offline.svelte.ts';
	import { CHART_READING_LIMIT, odometerHistoryApi } from '#lib/services/odometer-history-api.ts';
	import { classifySyncFailure } from '#lib/utils/sync/classify-failure.ts';
	import type { QueuedReadingChange, ReadingBase } from '#lib/utils/sync/odometer-outbox.ts';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import { keepEditDraftOnBack } from '#lib/utils/back-draft.svelte.ts';
	import {
		validateOdometerForm,
		type OdometerFormErrors
	} from '#lib/utils/odometer-form-validation.ts';
	import { ArrowLeft, Info, LoaderCircle, Trash2, WifiOff } from '@lucide/svelte';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import { Textarea } from '#lib/components/ui/textarea/index.ts';
	import { isOdometerOrderError, odometerApi } from '#lib/services/odometer-api.ts';
	import { dateOnlyToISO, formatNumber, toDateInputValue } from '#lib/utils/formatters.ts';
	import FormLayout from '#lib/components/common/form-layout.svelte';
	import ExpensePhotoSection from '#lib/components/expenses/form/ExpensePhotoSection.svelte';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import type { LocationFix } from '#lib/location/position.ts';
	import { clearedSinceFormOpened } from '#lib/location/location-cleared.ts';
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
	let pointEdited = $state(false);
	let openedAt = Date.now();
	let editsLocation = $state(false);
	let vehicleId = $derived(data.vehicleId);
	let entryId = $derived(data.entryId);
	let returnTo = $derived(
		page.url.searchParams.get('returnTo') || `/vehicles/${vehicleId}?tab=odometer`
	);
	let saved = $state<{ odometer: number; recordedAt: string } | null>(null);

	let odometer = $state<string | number | null>('');
	let date = $state('');
	let note = $state('');
	let driverId = $state<string | null | undefined>(undefined);
	let entryDriverId = $state<string | null | undefined>(undefined);

	let isLoadingEntry = $state(true);
	let isSubmitting = $state(false);

	onMount(() => trackPendingSave(() => isSubmitting));
	let isDeleting = $state(false);
	let loadError = $state<string | null>(null);
	let offlineLoad = $state(false);
	let fieldErrors = $state<OdometerFormErrors>({});
	let submitError = $state<string | null>(null);
	const deleteDialog = lazyChunk(
		() => import('#lib/components/vehicles/OdometerDeleteDialog.svelte'),
		"Couldn't open the delete confirmation"
	);
	let deleteLoaded = $state(false);
	let deleteDialogOpen = $state(false);
	let deletable = $state(true);
	let deleteError = $state<string | null>(null);
	let latest = $state<{ odometer: number; date: string } | null>(null);
	let formElement = $state<HTMLFormElement | null>(null);
	let fromDevice = $state(false);
	let expectedUpdatedAt: string | undefined;
	let done = false;

	onDestroy(cachedReads.show());
	const loadOutbox = () => import('#lib/utils/sync/odometer-outbox.ts');
	let outbox: ReturnType<typeof loadOutbox> | undefined;
	onMount(() => {
		outbox = loadOutbox();
		outbox.catch(() => (outbox = undefined));
	});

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

	let entryVersion: string | null = null;
	const entryLoaded = keepEditDraftOnBack({
		id: 'odometer-edit-form',
		version: () => entryVersion,
		capture: () => ({
			odometer,
			date,
			note,
			driverId,
			point: $state.snapshot(point),
			pointEdited,
			openedAt
		}),
		compare: ({ openedAt: _openedAt, ...fields }) => ({
			...fields,
			odometer: String(fields.odometer)
		}),
		apply: draft => ({ odometer, date, note, driverId, point, pointEdited, openedAt } = draft),
		saving: () => isSubmitting
	});

	onMount(loadEntry);

	let deviceCopy = '';
	const formValues = () => JSON.stringify([String(odometer), date, note]);

	$effect(() => {
		const stale = offlineLoad || (fromDevice && formValues() === deviceCopy);
		if (stale && onlineStatus.current) untrack(loadEntry);
	});

	async function loadEntry() {
		isLoadingEntry = true;
		shownEdit = undefined;
		queuedExtras = {};
		loadError = null;
		offlineLoad = false;
		try {
			const [entry, latestResponse] = await Promise.all([
				odometerApi.getEntry(entryId),
				odometerApi.getEntries(vehicleId, { limit: 1, offset: 0 })
			]);

			if (!entry) {
				loadError = 'Odometer entry not found';
				return;
			}
			const queued = await queuedChange(entry.updatedAt);
			if (typeof queued === 'string') {
				loadError = queued;
				return;
			}

			deletable = entry.canDelete === true;

			saved = { odometer: entry.odometer, recordedAt: entry.recordedAt };
			odometer = String(entry.odometer);
			date = toDateInputValue(entry.recordedAt);
			note = entry.note ?? '';
			clearsStoredNote = !!entry.note;
			entryDriverId = driverId = entry.driverId ?? null;
			editsLocation = entry.canEditLocation === true;
			point =
				typeof entry.latE6 === 'number' && typeof entry.lngE6 === 'number'
					? { latE6: entry.latE6, lngE6: entry.lngE6, accuracyM: null }
					: null;
			pointEdited = false;
			fromDevice = false;
			expectedUpdatedAt = entry.updatedAt;
			seen = {
				odometer: entry.odometer,
				recordedAt: entry.recordedAt,
				note: entry.note ?? null,
				driverId: entry.driverId ?? null,
				latE6: entry.latE6 ?? null,
				lngE6: entry.lngE6 ?? null
			};
			if (queued) applyQueued(queued);
			entryVersion = `${entry.id}@${entry.updatedAt}`;
			entryLoaded();

			const newest = latestResponse.data[0];
			if (newest && newest.id !== entryId) {
				latest = { odometer: newest.odometer, date: toDateInputValue(newest.recordedAt) };
			}
		} catch (e) {
			if (fromDevice) return;
			if (onlineStatus.current)
				loadError = `Couldn't load the reading. ${userFacingErrorMessage(e)}`;
			else if (!(await loadSavedCopy())) offlineLoad = true;
		} finally {
			isLoadingEntry = false;
		}
	}

	async function queuedChange(version: string): Promise<QueuedReadingChange | string | undefined> {
		const owner = authStore.user?.id;
		if (!owner) return undefined;
		const module = await (outbox ?? loadOutbox()).catch(() => null);
		if (!module) return undefined;
		const rows = await module.loadQueuedChanges(owner).catch(() => []);
		const queued = rows.find(row => row.entryId === entryId);
		if (queued?.kind === 'delete') return module.DELETE_QUEUED;
		return queued?.expectedUpdatedAt === version ? queued : undefined;
	}

	let shownEdit: { owner: string; row: QueuedReadingChange } | undefined;
	let queuedExtras: Partial<QueuedReadingChange> = {};
	let seen: ReadingBase = {};
	let clearsStoredNote = false;

	function forgetShownEdit(): void {
		const edit = shownEdit;
		if (!edit) return;
		shownEdit = undefined;
		void (outbox ?? loadOutbox())
			.then(module =>
				module.forgetQueuedReadingUpdates(edit.owner, entryId, edit.row.expectedUpdatedAt)
			)
			.catch(() => undefined);
	}

	async function versionSentFromHere(): Promise<string | undefined> {
		const edit = shownEdit;
		if (!edit) return undefined;
		const module = await (outbox ?? loadOutbox()).catch(() => null);
		const rows = await module?.loadQueuedChanges(edit.owner).catch(() => null);
		if (!module || !rows || rows.some(row => row.entryId === entryId)) return undefined;
		const entry = await odometerApi.getEntry(entryId).catch(() => null);
		return entry && module.matchesEntry(edit.row, entry) ? entry.updatedAt : undefined;
	}

	function applyQueued(queued: QueuedReadingChange): void {
		const owner = authStore.user?.id;
		if (owner) shownEdit = { owner, row: queued };
		seen = {
			...seen,
			...Object.fromEntries(
				(['odometer', 'recordedAt', 'note', 'driverId', 'latE6', 'lngE6'] as const)
					.filter(key => queued[key] !== undefined)
					.map(key => [key, queued[key]])
			)
		};
		queuedExtras = Object.fromEntries(
			(['driverId', 'latE6', 'lngE6'] as const)
				.filter(key => queued[key] !== undefined)
				.map(key => [key, queued[key]])
		);
		odometer = String(queued.odometer);
		date = toDateInputValue(queued.recordedAt);
		note = queued.note ?? '';
		if (queued.note === undefined) clearsStoredNote = false;
		if (queued.driverId !== undefined) driverId = queued.driverId;
		if (queued.latE6 !== undefined)
			point =
				typeof queued.latE6 === 'number' && typeof queued.lngE6 === 'number'
					? { latE6: queued.latE6, lngE6: queued.lngE6, accuracyM: null }
					: null;
	}

	async function loadSavedCopy(): Promise<boolean> {
		const rows = await odometerHistoryApi
			.getHistory(vehicleId, { limit: CHART_READING_LIMIT, offset: 0 })
			.then(response => response.data)
			.catch(() => []);
		const row = rows.find(r => r.source === 'manual' && r.sourceId === entryId);
		if (!row?.updatedAt) return false;
		const queued = await queuedChange(row.updatedAt);
		if (typeof queued === 'string') {
			loadError = queued;
			return true;
		}
		saved = { odometer: row.odometer, recordedAt: row.recordedAt };
		odometer = String(row.odometer);
		date = toDateInputValue(row.recordedAt);
		note = row.note ?? '';
		clearsStoredNote = !!row.note;
		entryDriverId = driverId = undefined;
		editsLocation = false;
		fromDevice = true;
		expectedUpdatedAt = row.updatedAt;
		seen = { odometer: row.odometer, recordedAt: row.recordedAt, note: row.note ?? null };
		if (queued) applyQueued(queued);
		entryVersion = `${entryId}@${row.updatedAt}`;
		deviceCopy = formValues();
		entryLoaded();
		return true;
	}

	const leave = (message = "It's saved. Use Back to return to the car.") =>
		gotoDynamic(returnTo).catch(() => (submitError = message));

	async function saveOnDevice(
		kind: QueuedReadingChange['kind'],
		changes: Partial<QueuedReadingChange> = {}
	): Promise<boolean | string> {
		const owner = authStore.user?.id;
		const base = saved;
		const { latE6: _latE6, lngE6: _lngE6, ...seenOthers } = seen;
		const started = clearedSinceFormOpened(owner, openedAt) ? seenOthers : seen;
		return (
			!!owner &&
			!!base &&
			(await (outbox ?? loadOutbox())
				.then(module =>
					module.queueReadingChange(owner, {
						kind,
						entryId,
						vehicleId,
						expectedUpdatedAt,
						base: started,
						...base,
						...changes
					})
				)
				.catch(() => false))
		);
	}

	const DEVICE_FULL = "Couldn't save this on the device. Try again when you're online.";

	function validate(): boolean {
		fieldErrors = validateOdometerForm({ odometer: enteredOdometer(), date, note });
		return Object.keys(fieldErrors).length === 0;
	}

	async function handleSubmit() {
		submitError = null;
		if (done) return leave();
		if (!validate()) {
			await focusFirstProblem(formElement);
			return;
		}

		isSubmitting = true;
		const cleared = clearedSinceFormOpened(authStore.user?.id, openedAt);
		const { latE6: _latE6, lngE6: _lngE6, ...queuedDriver } = queuedExtras;
		const changes = {
			odometer: Number(odometer),
			recordedAt: dateOnlyToISO(date),
			note: note || (clearsStoredNote ? '' : undefined),
			...(cleared ? queuedDriver : queuedExtras),
			...((driverId !== entryDriverId || 'driverId' in queuedExtras) && { driverId }),
			...(pointEdited &&
				!cleared && {
					latE6: point?.latE6 ?? null,
					lngE6: point?.lngE6 ?? null
				})
		};
		try {
			done = await saveChanges(changes);
		} finally {
			isSubmitting = false;
		}
		if (done) await leave();
	}

	async function saveChanges(changes: Partial<QueuedReadingChange>): Promise<boolean> {
		if (!onlineStatus.current) return refuseUnlessQueued(await saveOnDevice('update', changes));
		try {
			await odometerApi.update(entryId, { ...changes, expectedUpdatedAt });
			forgetShownEdit();
			return true;
		} catch (e) {
			if (classifySyncFailure(e) === 'transient') {
				return refuseUnlessQueued(await saveOnDevice('update', changes));
			}
			const sent =
				e instanceof ApiError && e.code === 'ODOMETER_CHANGED'
					? await versionSentFromHere()
					: undefined;
			if (sent) {
				shownEdit = undefined;
				expectedUpdatedAt = sent;
				return saveChanges(changes);
			}
			if (isOdometerOrderError(e)) fieldErrors = { odometer: userFacingErrorMessage(e) };
			else submitError = `Couldn't update the reading. ${userFacingErrorMessage(e)}`;
			await focusFirstProblem(formElement);
			return false;
		}
	}

	async function refuseUnlessQueued(queued: boolean | string): Promise<boolean> {
		if (queued === true) return true;
		submitError = queued || DEVICE_FULL;
		await focusFirstProblem(formElement);
		return false;
	}

	const deleteOnDevice = async () => (await saveOnDevice('delete')) === true;

	async function deleteReading(): Promise<boolean> {
		if (!onlineStatus.current) return deleteOnDevice();
		try {
			await odometerApi.delete(entryId, expectedUpdatedAt);
			forgetShownEdit();
			return true;
		} catch (e) {
			if (classifySyncFailure(e) === 'transient') return deleteOnDevice();
			deleteError = `Couldn't delete the reading. ${userFacingErrorMessage(e)}`;
			return false;
		}
	}

	async function handleDelete() {
		isDeleting = true;
		deleteError = null;
		const deleted = await deleteReading();
		isDeleting = false;
		if (!deleted) {
			deleteError ??= DEVICE_FULL;
			return;
		}
		done = true;
		deleteDialogOpen = false;
		await leave('Use Back to return to the car.');
	}
</script>

<svelte:head>
	<title>Edit odometer reading - VROOM Car Tracker</title>
	<meta name="description" content="Edit an odometer reading" />
</svelte:head>

<FormLayout>
	<div class="mb-6">
		<PageHeader title="Edit odometer reading">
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

	{#if isLoadingEntry}
		<div class="flex justify-center p-8">
			<LoaderCircle class="h-8 w-8 animate-spin text-muted-foreground" />
		</div>
	{:else if offlineLoad}
		<Alert variant="warning" role="status" data-testid="odometer-edit-offline-notice">
			<WifiOff class="h-4 w-4" />
			<AlertTitle>You're offline</AlertTitle>
			<AlertDescription>
				This reading isn't saved on this device. It loads when you reconnect.
			</AlertDescription>
		</Alert>
	{:else if loadError}
		<div class="rounded-md bg-destructive/10 p-4 text-sm text-destructive">
			{loadError}
		</div>
	{:else}
		{#if fromDevice && !onlineStatus.current}
			<Alert variant="warning" role="status" class="mb-6" data-testid="odometer-edit-saved-copy">
				<WifiOff class="h-4 w-4" />
				<AlertTitle>You're offline</AlertTitle>
				<AlertDescription>
					This is the copy saved on this device. Changes sync when you're back online.
				</AlertDescription>
			</Alert>
		{/if}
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

			{#if entryDriverId !== undefined}
				{#await driverChip.promise then { default: DriverChip }}
					<DriverChip
						id="odometer-driver"
						{vehicleId}
						bind:value={driverId}
						entry={{ vehicleId, driverId: entryDriverId ?? null }}
					/>
				{:catch}{/await}
			{/if}

			{#if settingsStore.settings?.locationEnabled && editsLocation}
				{#await locationChip.promise then { default: LocationChip }}
					<LocationChip
						id="odometer-location"
						value={point}
						precision={settingsStore.settings.locationPrecision ?? 'exact'}
						demo={authStore.user?.demo === true}
						onChange={next => {
							point = next;
							pointEdited = true;
						}}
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

			{#if !fromDevice}
				<ExpensePhotoSection entityType="odometer_entry" entityId={entryId} />
			{/if}

			{#if submitError}
				<FormFieldError id="submit-error" tabindex={-1} class="rounded-md bg-destructive/10 p-3">
					{submitError}
				</FormFieldError>
			{/if}

			<div class="flex flex-wrap gap-3 border-t border-border pt-6">
				{#if authStore.user?.demo !== true && deletable}
					<Button
						type="button"
						variant="outline"
						size="lg"
						onclick={() =>
							deleteDialog.open(() => {
								deleteLoaded = true;
								deleteDialogOpen = true;
							})}
						class="rounded-full text-destructive"
					>
						<Trash2 class="size-4" />
						Delete
					</Button>
				{/if}
				<div class="ml-auto flex gap-3">
					<Button
						type="button"
						variant="outline"
						size="lg"
						onclick={() => gotoDynamic(returnTo)}
						class="rounded-full"
					>
						Cancel
					</Button>
					<Button type="submit" size="lg" disabled={isSubmitting} class="rounded-full">
						{#if isSubmitting}
							<LoaderCircle class="mr-2 h-4 w-4 animate-spin" />
						{/if}
						<span>Save <span class="max-[359px]:sr-only">reading</span></span>
					</Button>
				</div>
			</div>
		</form>
	{/if}
</FormLayout>

{#if deleteLoaded}
	{#await deleteDialog.promise then { default: OdometerDeleteDialog }}
		<OdometerDeleteDialog
			bind:open={deleteDialogOpen}
			{saved}
			error={deleteError}
			deleting={isDeleting}
			onDelete={handleDelete}
		/>
	{:catch}{/await}
{/if}
