<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { ArrowLeft, LoaderCircle } from '@lucide/svelte';
	import { keepDraftOnBack, keepEditDraftOnBack } from '#lib/utils/back-draft.svelte.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Textarea } from '#lib/components/ui/textarea/index.ts';
	import FormActionBar from '#lib/components/common/form-action-bar.svelte';
	import FormLayout from '#lib/components/common/form-layout.svelte';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { reminderApi } from '#lib/services/reminder-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import DemoSaveNote, { DEMO_SAVE_NOTE_ID } from '#lib/components/common/demo-save-note.svelte';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import { focusFirstProblem } from '#lib/utils/focus.ts';
	import { gotoDynamic } from '#lib/utils/navigation.ts';
	import type { ReminderWithVehicles, Vehicle } from '#lib/types/index.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { saveOrQueue } from '#lib/utils/sync/may-queue.ts';
	import type { ReminderPayload } from '#lib/utils/reminder-form-payload.ts';
	import { ReminderFormState } from './reminder-form/reminder-form-state.svelte';
	import { draftPresetFromQuery } from '#lib/utils/reminder-form-model.ts';
	import {
		SERVER_FIELD_ERRORS_TOAST,
		serverFieldErrors
	} from './reminder-form/reminder-form-validation';
	import ReminderBasicsFields from './reminder-form/ReminderBasicsFields.svelte';
	import ReminderExpenseFields from './reminder-form/ReminderExpenseFields.svelte';
	import ReminderMileageFields from './reminder-form/ReminderMileageFields.svelte';
	import ReminderScheduleFields from './reminder-form/ReminderScheduleFields.svelte';
	import ReminderVehicleFields from './reminder-form/ReminderVehicleFields.svelte';

	interface Props {
		reminder?: ReminderWithVehicles | null;
		vehicles: Vehicle[];
		returnTo: string;
		presetQuery?: string;
		shownEdit?: { owner: string };
	}

	let { reminder = null, vehicles, returnTo, presetQuery = '', shownEdit }: Props = $props();

	const form = new ReminderFormState();
	let formEl = $state<HTMLFormElement | null>(null);
	let isEdit = $derived(!!reminder);
	const demo = $derived(authStore.user?.demo === true);

	onMount(() => trackPendingSave(() => form.isSubmitting));

	const capture = () => $state.snapshot(form.values);
	let lastKey = $state<string | null>(null);
	let restored: ReturnType<typeof capture> | null = null;
	function apply(draft: ReturnType<typeof capture>) {
		const known = new Set(vehicles.map(v => v.id));
		form.values = {
			...draft,
			selectedVehicleIds: draft.selectedVehicleIds.filter(id => known.has(id)),
			splitAllocations: draft.splitAllocations.filter(split => known.has(split.vehicleId))
		};
	}
	if (untrack(() => !reminder)) {
		keepDraftOnBack({
			id: 'reminder-form',
			capture,
			saving: () => form.isSubmitting,
			restore: draft => {
				if (untrack(() => lastKey) === null) restored = draft;
				apply(draft);
			}
		});
	}
	const reminderLoaded = untrack(() => !!reminder)
		? keepEditDraftOnBack({
				id: 'reminder-edit-form',
				version: () => (reminder ? `${reminder.reminder.id}@${reminder.reminder.updatedAt}` : null),
				capture,
				apply,
				saving: () => form.isSubmitting
			})
		: () => {};

	let loaded = '';
	const typed = () => untrack(() => JSON.stringify(capture()) !== loaded);
	$effect(() => {
		const key = reminder?.reminder.id ?? presetQuery;
		if (key === lastKey) return;
		const keep = lastKey !== null && !reminder && typed();
		lastKey = key;
		if (keep) {
			untrack(() =>
				appStore.addNotification({
					type: 'info',
					message: 'Kept what you typed. Clear the form, then choose Start again.'
				})
			);
			return;
		}
		form.load(
			reminder,
			vehicles,
			reminder ? {} : draftPresetFromQuery(new URLSearchParams(presetQuery), vehicles)
		);
		loaded = untrack(() => JSON.stringify(capture()));
		const draft = restored;
		restored = null;
		if (draft) untrack(() => apply(draft));
		untrack(reminderLoaded);
	});

	function leave() {
		void gotoDynamic(returnTo);
	}

	const clientId = crypto.randomUUID();
	const DEVICE_FULL = "Couldn't save this on the device. Try again when you're online.";
	const loadOutbox = () => import('#lib/utils/sync/reminder-outbox.ts');
	let outbox: ReturnType<typeof loadOutbox> | undefined;
	onMount(() => {
		outbox = loadOutbox();
		outbox.catch(() => (outbox = undefined));
	});

	async function saveOnDevice(payload: ReminderPayload): Promise<boolean> {
		const name = payload.name ?? reminder?.reminder.name ?? '';
		const queued = await (outbox ?? loadOutbox())
			.then(outbox =>
				outbox.queueReminder(
					authStore.user?.id,
					reminder
						? {
								kind: 'update',
								reminderId: reminder.reminder.id,
								name,
								expectedUpdatedAt: reminder.reminder.updatedAt,
								seen: reminder,
								payload
							}
						: { kind: 'create', clientId, name, payload }
				)
			)
			.catch(() => false);
		if (queued === true) return true;
		appStore.addNotification({ type: 'error', message: queued || DEVICE_FULL });
		return false;
	}

	function forgetShownEdit(): void {
		const edit = shownEdit;
		const shown = reminder?.reminder;
		if (!edit || !shown) return;
		void (outbox ?? loadOutbox())
			.then(module => module.forgetQueuedReminderUpdates(edit.owner, shown.id, shown.updatedAt))
			.catch(() => undefined);
	}

	async function saveOnline(payload: ReminderPayload): Promise<void> {
		if (reminder) {
			await reminderApi.update(reminder.reminder.id, {
				...payload,
				expectedUpdatedAt: reminder.reminder.updatedAt
			});
			forgetShownEdit();
			appStore.addNotification({ type: 'success', message: 'Reminder updated' });
		} else {
			await reminderApi.create({ ...payload, clientId });
			appStore.addNotification({ type: 'success', message: 'Reminder created' });
		}
	}

	function save(payload: ReminderPayload): Promise<boolean> {
		return saveOrQueue(
			() => saveOnline(payload).then(() => true),
			() => saveOnDevice(payload)
		);
	}

	async function handleSubmit() {
		if (demo) return;
		if (!form.validate()) {
			await focusFirstProblem(formEl);
			return;
		}
		form.isSubmitting = true;
		let saved = false;
		try {
			saved = await save(form.toPayload());
		} catch (error) {
			if (import.meta.env.DEV) console.error('Failed to save reminder:', error);
			const fieldErrors = serverFieldErrors(error);
			const hasFieldErrors = Object.keys(fieldErrors).length > 0;
			if (hasFieldErrors) {
				form.errors = fieldErrors;
				void focusFirstProblem(formEl);
			}
			appStore.addNotification({
				type: 'error',
				message: hasFieldErrors
					? SERVER_FIELD_ERRORS_TOAST
					: `Couldn't ${isEdit ? 'update' : 'create'} the reminder. ${userFacingErrorMessage(error)}`
			});
		} finally {
			form.isSubmitting = false;
		}
		if (saved) await gotoDynamic(returnTo);
	}
</script>

<FormLayout>
	<div class="mb-6">
		<PageHeader
			title={isEdit ? 'Edit reminder' : 'New reminder'}
			description={isEdit
				? 'Change what this reminder does and when it’s due.'
				: 'Remind yourself about maintenance and renewals, or have a recurring cost added for you.'}
		>
			{#snippet back()}
				<Button
					variant="outline"
					size="icon-lg"
					class="shrink-0 rounded-full"
					aria-label="Back to Reminders"
					onclick={leave}
				>
					<ArrowLeft class="size-5" />
				</Button>
			{/snippet}
		</PageHeader>
	</div>

	<form
		bind:this={formEl}
		onsubmit={e => {
			e.preventDefault();
			handleSubmit();
		}}
		class="space-y-4"
	>
		<ReminderBasicsFields {form} />

		{#if form.values.kind === 'expense'}
			<ReminderExpenseFields {form} />
		{/if}

		{#if form.hasMileageAxis}
			<ReminderMileageFields {form} {vehicles} />
		{/if}

		{#if form.hasTimeAxis}
			<ReminderScheduleFields {form} />
		{/if}

		<ReminderVehicleFields {form} {vehicles} />

		<div class="space-y-2">
			<Label for="reminder-description">Notes (optional)</Label>
			<Textarea
				id="reminder-description"
				bind:value={form.values.description}
				rows={2}
				placeholder="Any extra details…"
			/>
		</div>

		<FormActionBar>
			{#if demo}
				<DemoSaveNote />
			{/if}
			<div class="ml-auto flex items-center gap-3">
				<Button
					type="button"
					variant="outline"
					size="lg"
					class="rounded-full"
					onclick={leave}
					disabled={form.isSubmitting}
				>
					Cancel
				</Button>
				<Button
					type="submit"
					size="lg"
					class="rounded-full"
					disabled={form.isSubmitting || vehicles.length === 0}
					aria-disabled={demo || undefined}
					aria-describedby={demo ? DEMO_SAVE_NOTE_ID : undefined}
				>
					{#if form.isSubmitting}
						<LoaderCircle class="mr-2 h-4 w-4 animate-spin" />
						{isEdit ? 'Saving…' : 'Creating…'}
					{:else}
						{isEdit ? 'Save changes' : 'Create reminder'}
					{/if}
				</Button>
			</div>
		</FormActionBar>
	</form>
</FormLayout>
