<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { LoaderCircle, TriangleAlert } from '@lucide/svelte';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import Input from '#lib/components/ui/input/input.svelte';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import {
		adminApi,
		type AdminDeletionPreview,
		type PersonOnCar,
		type SharedCarToResolve
	} from '#lib/services/admin-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { ApiError, logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { formatDateWith, formatNumber } from '#lib/utils/formatters.ts';
	import {
		carAddedOn,
		carLabel,
		carNote,
		carSharing,
		choiceSummary,
		DELETE_CAR_CONSEQUENCES,
		emailMatches,
		HAND_OVER_CONSEQUENCES,
		lookalikeCars,
		type AccountToDelete,
		type CarChoice
	} from './admin-delete-account.ts';

	type Step = 1 | 2 | 3;

	interface Props {
		open: boolean;
		target: AccountToDelete | null;
		onScheduled: (_accountId: string) => Promise<void>;
	}

	let { open = $bindable(false), target, onScheduled }: Props = $props();

	let step = $state<Step>(1);
	let preview = $state<AdminDeletionPreview | null>(null);
	let loadError = $state<string | null>(null);
	let isLoading = $state(false);
	let typed = $state('');
	let scheduleError = $state<string | null>(null);
	let stillShared = $state(false);
	let isScheduling = $state(false);
	let choice = $state<CarChoice | null>(null);
	let choiceOpen = $state(false);
	let heading = $state<HTMLHeadingElement | null>(null);
	let session = 0;

	const sharedLeft = $derived(preview?.sharedVehicleCount ?? 0);
	const lookalikes = $derived(lookalikeCars(preview?.sharedCars ?? []));
	const graceNote = $derived(
		`${target?.name ?? 'They'} is signed out everywhere now, and the account is deleted in ${preview?.graceDays ?? 7} days. Signing in before then cancels it, unless you turn the account off first.`
	);
	const unlisted = $derived(preview ? sharedLeft - preview.sharedCars.length : 0);
	const unlistedNote = $derived(
		`${unlisted} more linked ${unlisted === 1 ? 'car shows' : 'cars show'} once these are dealt with.`
	);
	const confirmed = $derived(target !== null && emailMatches(typed, target.email));
	const counts = $derived(
		preview
			? [
					{ label: 'Vehicles', value: preview.removes.vehicles },
					{ label: 'Expenses', value: preview.removes.expenses },
					{ label: 'Photos', value: preview.removes.photos },
					{ label: 'Trips', value: preview.removes.trips },
					{ label: 'Insurance policies', value: preview.removes.insurancePolicies }
				]
			: []
	);
	const choiceTitle = $derived(
		choice?.kind === 'hand-over' ? 'Hand this car over?' : 'Delete this car?'
	);

	async function load() {
		const id = target?.id;
		if (!id) return;
		const opened = session;
		isLoading = true;
		try {
			const next = await adminApi.deletionPreview(id);
			if (opened !== session) return;
			preview = next;
			loadError = null;
			if (next.sharedVehicleCount === 0) stillShared = false;
		} catch (err) {
			if (opened !== session) return;
			logLoadFailure(err, 'load what deleting the account removes');
			preview = null;
			loadError = userFacingErrorMessage(err);
		} finally {
			if (opened === session) isLoading = false;
		}
	}

	$effect(() => {
		const id = open ? target?.id : undefined;
		untrack(() => {
			session++;
			choiceOpen = false;
			choice = null;
			if (!id) return;
			step = 1;
			preview = null;
			loadError = null;
			isLoading = false;
			typed = '';
			scheduleError = null;
			stillShared = false;
			isScheduling = false;
			void load();
		});
	});

	async function goTo(next: Step) {
		step = next;
		scheduleError = null;
		await tick();
		heading?.focus();
	}

	function choose(kind: CarChoice['kind'], car: SharedCarToResolve, person: PersonOnCar | null) {
		if (!target) return;
		choice = { kind, accountId: target.id, accountName: target.name, session, car, person };
		choiceOpen = true;
	}

	async function act(chosen: CarChoice) {
		if (chosen.kind === 'hand-over' && chosen.person) {
			await adminApi.handOverCar(chosen.accountId, chosen.car.id, chosen.person.id);
			return `Offered to ${chosen.person.name}. It leaves the list once they accept.`;
		}
		await adminApi.deleteCar(chosen.accountId, chosen.car.id);
		return 'Car deleted';
	}

	async function confirmChoice() {
		const chosen = choice;
		if (!chosen || chosen.session !== session || target?.id !== chosen.accountId) {
			choiceOpen = false;
			return;
		}
		let done: string;
		try {
			done = await act(chosen);
		} catch (err) {
			const failed =
				chosen.kind === 'hand-over' ? "Couldn't hand it over" : "Couldn't delete the car";
			appStore.showError(`${failed}. ${userFacingErrorMessage(err)}`);
			throw err;
		}
		appStore.showSuccess(done);
		if (chosen.session === session) await load();
	}

	async function scheduleDeletion() {
		const confirmedTarget = target;
		if (!confirmedTarget || !confirmed || isScheduling) return;
		const opened = session;
		isScheduling = true;
		scheduleError = null;
		try {
			const { dueAt } = await adminApi.scheduleDeletion(confirmedTarget.id, typed.trim());
			const when = formatDateWith(new Date(dueAt * 1000), { dateStyle: 'long' });
			appStore.showSuccess(`${confirmedTarget.name} will be deleted on ${when}`);
			if (opened === session) open = false;
			await onScheduled(confirmedTarget.id);
		} catch (err) {
			if (opened !== session) return;
			if (err instanceof ApiError && err.code === 'SHARED_VEHICLES') {
				stillShared = true;
				await goTo(2);
				void load();
				return;
			}
			scheduleError = userFacingErrorMessage(err);
		} finally {
			if (opened === session) isScheduling = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-lg" data-testid="admin-delete-account">
		{#if target}
			<Dialog.Header class="min-w-0">
				<Dialog.Title class="wrap-anywhere">Delete {target.name}?</Dialog.Title>
				<Dialog.Description class="break-all">{target.email}</Dialog.Description>
			</Dialog.Header>

			<div class="min-w-0 space-y-4">
				<p class="text-sm text-muted-foreground" data-testid="admin-delete-step">
					Step {step} of 3
				</p>

				{#if step === 1}
					<h3 bind:this={heading} tabindex="-1" class="text-base font-semibold outline-none">
						What gets deleted
					</h3>
					<p class="text-sm text-muted-foreground">
						Everything this account owns is deleted. You only see how much, not what.
					</p>
					{#if loadError}
						<LoadErrorCard
							compact
							title="Couldn't load what gets deleted"
							message={loadError}
							onRetry={load}
						/>
					{:else if !preview}
						<div class="space-y-2" aria-hidden="true" data-testid="admin-delete-counts-loading">
							{#each Array.from({ length: 5 }, (_, i) => i) as i (i)}
								<Skeleton class="h-6 w-full" />
							{/each}
						</div>
					{:else}
						<dl class="divide-y" data-testid="admin-delete-counts">
							{#each counts as count (count.label)}
								<div class="flex min-h-11 items-center justify-between gap-3 py-2">
									<dt class="text-sm">{count.label}</dt>
									<dd class="text-sm font-semibold tabular-nums">{formatNumber(count.value, 0)}</dd>
								</div>
							{/each}
						</dl>
					{/if}
					<div class="flex flex-wrap justify-end gap-2">
						<Button variant="outline" onclick={() => (open = false)}>Cancel</Button>
						<Button disabled={!preview || isLoading} onclick={() => goTo(2)}>Continue</Button>
					</div>
				{:else if step === 2}
					<h3 bind:this={heading} tabindex="-1" class="text-base font-semibold outline-none">
						Shared cars
					</h3>
					<p class="text-sm text-muted-foreground">
						People lose a shared car when the account goes. Hand each one over to someone it's
						shared with, or delete it.
					</p>
					{#if stillShared && sharedLeft > 0}
						<Alert variant="destructive" data-testid="admin-delete-still-shared">
							<TriangleAlert class="size-4" aria-hidden="true" />
							<AlertDescription>
								Some cars are still shared. Hand them over or delete them, then continue.
							</AlertDescription>
						</Alert>
					{/if}
					{#if loadError}
						<LoadErrorCard
							compact
							title="Couldn't load the shared cars"
							message={loadError}
							onRetry={load}
						/>
					{:else if !preview}
						<div class="space-y-2" aria-hidden="true">
							<Skeleton class="h-12 w-full" />
						</div>
					{:else if sharedLeft === 0}
						<p class="text-sm text-muted-foreground" data-testid="admin-delete-no-shared">
							None of their cars are shared.
						</p>
					{:else}
						<ul class="divide-y" data-testid="admin-delete-shared-cars">
							{#each preview.sharedCars as car (car.id)}
								{@const added = carAddedOn(car)}
								{@const note = carNote(car)}
								{@const lookalike = lookalikes.has(car.id)}
								<li class="min-w-0 space-y-2 py-3" data-testid="admin-delete-shared-car">
									<p class="text-sm font-medium wrap-anywhere">{car.name}</p>
									{#if added}
										<p class="text-sm text-muted-foreground">Added {added}</p>
									{/if}
									<p class="text-sm text-muted-foreground wrap-anywhere">{carSharing(car)}</p>
									{#if note}
										<p class="text-sm wrap-anywhere" data-testid="admin-delete-car-note">{note}</p>
									{/if}
									{#if lookalike}
										<p class="text-sm" data-testid="admin-delete-car-lookalike">
											Another car here looks the same, so it can't be deleted from here. Hand one
											over first.
										</p>
									{/if}
									<div class="flex flex-wrap gap-2">
										{#if !car.offeredTo && !car.archived}
											{#each car.sharedWith as person (person.id)}
												<Button
													variant="outline"
													class="max-w-full"
													onclick={() => choose('hand-over', car, person)}
												>
													<span class="truncate">Hand over to {person.name}</span>
												</Button>
											{/each}
										{/if}
										<Button
											variant="outline"
											class="max-w-full text-destructive"
											disabled={lookalike}
											aria-label="Delete {carLabel(car)}"
											onclick={() => choose('delete', car, null)}
										>
											Delete car
										</Button>
									</div>
								</li>
							{/each}
						</ul>
						{#if unlisted > 0}
							<p class="text-sm text-muted-foreground">{unlistedNote}</p>
						{/if}
					{/if}
					<div class="flex flex-wrap justify-end gap-2">
						<Button variant="outline" onclick={() => goTo(1)}>Back</Button>
						<Button variant="outline" disabled={isLoading} onclick={load}>Check again</Button>
						<Button disabled={!preview || sharedLeft > 0 || isLoading} onclick={() => goTo(3)}>
							Continue
						</Button>
					</div>
				{:else}
					<h3 bind:this={heading} tabindex="-1" class="text-base font-semibold outline-none">
						Confirm
					</h3>
					<p class="text-sm text-muted-foreground wrap-anywhere">{graceNote}</p>
					<div class="space-y-1">
						<Label for="admin-delete-confirm" class="break-all">
							Type {target.email} to confirm
						</Label>
						<Input
							id="admin-delete-confirm"
							bind:value={typed}
							autocomplete="off"
							autocapitalize="none"
							spellcheck={false}
							aria-describedby={scheduleError ? 'admin-delete-error' : undefined}
						/>
					</div>
					{#if scheduleError}
						<p id="admin-delete-error" class="text-sm text-destructive wrap-anywhere" role="alert">
							{scheduleError}
						</p>
					{/if}
					<div class="flex flex-wrap justify-end gap-2">
						<Button variant="outline" onclick={() => goTo(2)}>Back</Button>
						<Button
							variant="destructive"
							disabled={!confirmed || isScheduling}
							onclick={scheduleDeletion}
						>
							{#if isScheduling}<LoaderCircle class="animate-spin" aria-hidden="true" />{/if}
							Delete account
						</Button>
					</div>
				{/if}
			</div>
		{/if}
	</Dialog.Content>
</Dialog.Root>

<ConfirmDialog
	bind:open={choiceOpen}
	title={choiceTitle}
	description={choice?.kind === 'hand-over' ? HAND_OVER_CONSEQUENCES : DELETE_CAR_CONSEQUENCES}
	confirmLabel={choice?.kind === 'hand-over' ? 'Send offer' : 'Delete car'}
	destructive={choice?.kind !== 'hand-over'}
	onConfirm={confirmChoice}
>
	{#if choice}
		<p class="text-sm font-medium wrap-anywhere" data-testid="admin-delete-car-choice">
			{choiceSummary(choice)}
		</p>
	{/if}
</ConfirmDialog>
