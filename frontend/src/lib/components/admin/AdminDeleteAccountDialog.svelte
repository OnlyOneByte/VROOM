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
		type SharedCarToResolve
	} from '#lib/services/admin-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { ApiError, logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { formatDateWith, formatNumber } from '#lib/utils/formatters.ts';
	import {
		carHeading,
		emailMatches,
		peopleLabel,
		type AccountToDelete
	} from './admin-delete-account.ts';

	type Step = 1 | 2 | 3;

	interface Props {
		open: boolean;
		target: AccountToDelete | null;
		onScheduled: () => Promise<void>;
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
	let busyCar = $state<string | null>(null);
	let carToDelete = $state<{ car: SharedCarToResolve; label: string } | null>(null);
	let deleteCarOpen = $state(false);
	let heading = $state<HTMLHeadingElement | null>(null);

	const sharedLeft = $derived(preview?.sharedVehicleCount ?? 0);
	const graceNote = $derived(
		`${target?.name ?? 'They'} is signed out everywhere now, and the account is deleted in ${preview?.graceDays ?? 7} days. Signing in before then cancels it, unless you turn the account off first.`
	);
	const unlisted = $derived(preview ? sharedLeft - preview.sharedCars.length : 0);
	const unlistedNote = $derived(
		`${unlisted} more shared ${unlisted === 1 ? 'car shows' : 'cars show'} once these are dealt with.`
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

	let latestLoad = 0;
	async function load() {
		const id = target?.id;
		if (!id) return;
		const request = ++latestLoad;
		isLoading = true;
		try {
			const next = await adminApi.deletionPreview(id);
			if (request !== latestLoad || target?.id !== id) return;
			preview = next;
			loadError = null;
			if (next.sharedVehicleCount === 0) stillShared = false;
		} catch (err) {
			if (request !== latestLoad) return;
			logLoadFailure(err, 'load what deleting the account removes');
			preview = null;
			loadError = userFacingErrorMessage(err);
		} finally {
			if (request === latestLoad) isLoading = false;
		}
	}

	$effect(() => {
		if (!open || !target) return;
		void target.id;
		untrack(() => {
			step = 1;
			preview = null;
			loadError = null;
			typed = '';
			scheduleError = null;
			stillShared = false;
			busyCar = null;
			void load();
		});
	});

	async function goTo(next: Step) {
		step = next;
		scheduleError = null;
		await tick();
		heading?.focus();
	}

	async function handOver(car: SharedCarToResolve, toUserId: string, name: string) {
		const id = target?.id;
		if (!id || busyCar) return;
		busyCar = car.id;
		try {
			await adminApi.handOverCar(id, car.id, toUserId);
			appStore.showSuccess(`Offered to ${name}. It leaves the list once they accept.`);
			await load();
		} catch (err) {
			appStore.showError(`Couldn't hand it over. ${userFacingErrorMessage(err)}`);
		} finally {
			busyCar = null;
		}
	}

	function askToDeleteCar(car: SharedCarToResolve, label: string) {
		carToDelete = { car, label };
		deleteCarOpen = true;
	}

	async function deleteCar() {
		const id = target?.id;
		const chosen = carToDelete;
		if (!id || !chosen) return;
		try {
			await adminApi.deleteCar(id, chosen.car.id);
		} catch (err) {
			appStore.showError(`Couldn't delete the car. ${userFacingErrorMessage(err)}`);
			throw err;
		}
		appStore.showSuccess('Car deleted');
		await load();
	}

	async function scheduleDeletion() {
		const confirmedTarget = target;
		if (!confirmedTarget || !confirmed || isScheduling) return;
		isScheduling = true;
		scheduleError = null;
		try {
			const { dueAt } = await adminApi.scheduleDeletion(confirmedTarget.id, typed.trim());
			const when = formatDateWith(new Date(dueAt * 1000), { dateStyle: 'long' });
			appStore.showSuccess(`${confirmedTarget.name} will be deleted on ${when}`);
			open = false;
			await onScheduled();
		} catch (err) {
			if (err instanceof ApiError && err.code === 'SHARED_VEHICLES') {
				stillShared = true;
				await goTo(2);
				void load();
				return;
			}
			scheduleError = userFacingErrorMessage(err);
		} finally {
			isScheduling = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-lg" data-testid="admin-delete-account">
		{#if target}
			<Dialog.Header class="min-w-0">
				<Dialog.Title class="break-words">Delete {target.name}?</Dialog.Title>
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
							{#each preview.sharedCars as car, position (car.id)}
								{@const title = carHeading(car, position)}
								<li class="min-w-0 space-y-2 py-3" data-testid="admin-delete-shared-car">
									<p class="text-sm font-medium break-words">{title}</p>
									<p class="text-sm text-muted-foreground">Shared with {peopleLabel(car.people)}</p>
									{#if car.offeredTo}
										<p class="text-sm" data-testid="admin-delete-car-note">
											Offered to {car.offeredTo}. It leaves this list once they accept.
										</p>
									{:else if car.archived}
										<p class="text-sm" data-testid="admin-delete-car-note">
											Archived cars can't be handed over. Delete it, or ask them to unarchive it.
										</p>
									{:else if car.sharedWith.length === 0}
										<p class="text-sm" data-testid="admin-delete-car-note">
											Nobody has accepted it yet, so there's nobody to hand it over to.
										</p>
									{/if}
									<div class="flex flex-wrap gap-2">
										{#if !car.offeredTo && !car.archived}
											{#each car.sharedWith as person (person.id)}
												<Button
													variant="outline"
													class="max-w-full"
													disabled={busyCar !== null}
													onclick={() => handOver(car, person.id, person.name)}
												>
													{#if busyCar === car.id}
														<LoaderCircle class="animate-spin" aria-hidden="true" />
													{/if}
													<span class="truncate">Hand over to {person.name}</span>
												</Button>
											{/each}
										{/if}
										<Button
											variant="outline"
											class="text-destructive"
											disabled={busyCar !== null}
											aria-label="Delete {title}"
											onclick={() => askToDeleteCar(car, title)}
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
					<p class="text-sm text-muted-foreground">{graceNote}</p>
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
						<p id="admin-delete-error" class="text-sm text-destructive" role="alert">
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
	bind:open={deleteCarOpen}
	title="Delete {carToDelete?.label ?? 'this car'}?"
	description="It's deleted now, for the owner and everyone it's shared with: its expenses, photos, reminders, insurance terms, odometer and trip records."
	confirmLabel="Delete car"
	onConfirm={deleteCar}
/>
