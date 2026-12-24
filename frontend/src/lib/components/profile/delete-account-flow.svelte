<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { resolve } from '$app/paths';
	import { ChevronRight, LoaderCircle } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { FormFieldDescription, FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import {
		authApi,
		type DeletionPreview,
		type DeletionSharedVehicle,
		type ScheduledDeletion
	} from '#lib/services/auth-api.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { paramRoutes, routes } from '#lib/routes.ts';
	import { ApiError, logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import {
		DELETION_CONFIRMATION,
		deletionCountRows,
		otherSharedCars,
		peopleLabel
	} from '#lib/utils/account-deletion.ts';

	interface Props {
		accountId?: string;
		accountName?: string;
		onScheduled: (_scheduled: ScheduledDeletion) => void | Promise<void>;
		onCancel: () => void;
	}

	let { accountId, accountName, onScheduled, onCancel }: Props = $props();

	const ownAccount = $derived(accountId === undefined);
	const ids = $props.id();
	let preview = $state<DeletionPreview | null>(null);
	let loadError = $state<string | null>(null);
	let step = $state<1 | 2 | 3>(1);
	let checking = $state(false);
	let typed = $state('');
	let submitting = $state(false);
	let submitError = $state<string | null>(null);
	let deleting = $state<DeletionSharedVehicle | null>(null);
	let deleteOpen = $state(false);
	let heading = $state<HTMLHeadingElement | null>(null);

	const confirmed = $derived(typed.trim() === DELETION_CONFIRMATION);
	const whose = $derived(ownAccount ? 'your account' : (accountName ?? 'this account'));
	const graceSentence = $derived(
		ownAccount
			? `Your account is deleted in ${preview?.graceDays} days. Signing in again before then cancels it.`
			: `${accountName ?? 'The account'} is deleted in ${preview?.graceDays} days. If they sign in before then, that cancels it.`
	);

	async function load(): Promise<void> {
		try {
			preview = await authApi.getDeletionPreview(accountId);
			loadError = null;
		} catch (error) {
			logLoadFailure(error, 'load what deleting the account removes');
			loadError = userFacingErrorMessage(error);
		}
	}

	onMount(load);

	async function goTo(next: 1 | 2 | 3): Promise<void> {
		step = next;
		submitError = null;
		await tick();
		heading?.focus();
	}

	async function checkAgain(): Promise<void> {
		checking = true;
		await load();
		checking = false;
	}

	function askDelete(car: DeletionSharedVehicle): void {
		deleting = car;
		deleteOpen = true;
	}

	async function deleteCar(): Promise<void> {
		if (!deleting) return;
		const car = deleting;
		try {
			await vehicleApi.deleteVehicle(car.id);
			appStore.removeVehicle(car.id);
			appStore.showSuccess(`${car.name} is deleted`);
			await load();
		} catch (error) {
			appStore.showError(`Couldn't delete ${car.name}. ${userFacingErrorMessage(error)}`);
			throw error;
		}
	}

	async function schedule(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (!confirmed || submitting) return;
		submitting = true;
		submitError = null;
		try {
			await onScheduled(await authApi.scheduleDeletion(accountId));
		} catch (error) {
			submitError = userFacingErrorMessage(error);
			if (error instanceof ApiError && error.code === 'SHARED_VEHICLES') {
				await load();
				await goTo(2);
				submitError = userFacingErrorMessage(error);
			}
		} finally {
			submitting = false;
		}
	}
</script>

<section class="space-y-4" aria-labelledby="{ids}-heading" data-testid="delete-account-flow">
	{#if loadError}
		<LoadErrorCard
			compact
			title="Couldn't load what deleting {whose} removes"
			message={loadError}
			onRetry={load}
		/>
	{:else if !preview}
		<div class="space-y-2" aria-busy="true">
			<Skeleton class="h-5 w-48" />
			<Skeleton class="h-24 w-full" />
		</div>
	{:else}
		<p class="text-sm text-muted-foreground" id="{ids}-step">Step {step} of 3</p>
		{#if step === 1}
			<h3 id="{ids}-heading" tabindex="-1" bind:this={heading} class="text-base font-medium">
				What happens
			</h3>
			{#if ownAccount}
				<a
					href="{resolve(routes.settingsData)}#export"
					class="group flex min-h-14 items-center justify-between gap-3 rounded-md border px-3 py-2 outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
					data-testid="delete-account-export"
				>
					<span class="min-w-0">
						<span class="block text-sm font-medium group-hover:underline">
							Export everything first
						</span>
						<span class="block text-sm text-muted-foreground">
							Keep a copy. Backups already in your own storage stay where they are.
						</span>
					</span>
					<ChevronRight class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
				</a>
			{:else}
				<p class="text-sm text-muted-foreground">
					They can still export their data from their own account. Backups in their own storage stay
					where they are.
				</p>
			{/if}
			<p class="text-sm">After {preview.graceDays} days, this is removed for good:</p>
			<dl class="divide-y rounded-md border" data-testid="delete-account-counts">
				{#each deletionCountRows(preview.removes) as row (row.label)}
					<div class="flex items-center justify-between gap-3 px-3 py-2 text-sm">
						<dt>{row.label}</dt>
						<dd class="font-medium tabular-nums">{row.count}</dd>
					</div>
				{/each}
			</dl>
			<p class="text-sm text-muted-foreground">
				Expenses logged on other people's cars stay with them, shown as from a former member.
			</p>
			<div class="flex flex-wrap justify-end gap-2">
				<Button variant="outline" size="lg" onclick={onCancel}>Cancel</Button>
				<Button size="lg" onclick={() => goTo(2)}>Next</Button>
			</div>
		{:else if step === 2}
			<h3 id="{ids}-heading" tabindex="-1" bind:this={heading} class="text-base font-medium">
				Who keeps each shared car
			</h3>
			{#if preview.sharedVehicleCount === 0}
				<p class="text-sm text-muted-foreground" data-testid="delete-account-no-shared">
					No cars are shared, so there's nothing to hand over.
				</p>
			{:else}
				<p class="text-sm text-muted-foreground">
					{#if ownAccount}
						Hand each car over to someone it's shared with, or delete it. A hand-over counts once
						they accept it.
					{:else}
						Only the owner can hand a car over or delete it. Ask them to, then check again.
					{/if}
				</p>
				<ul class="divide-y rounded-md border" data-testid="delete-account-shared">
					{#each preview.sharedVehicles as car (car.id)}
						<li class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
							<span class="min-w-0">
								<span class="block text-sm font-medium">{car.name}</span>
								<span class="block text-sm text-muted-foreground">
									{peopleLabel(car.people)}
								</span>
							</span>
							{#if ownAccount}
								<span class="flex flex-wrap gap-2">
									<Button
										variant="outline"
										href="{resolve(paramRoutes.vehicle, { id: car.id })}?tab=people"
									>
										Hand over
									</Button>
									<Button variant="destructive" onclick={() => askDelete(car)}>Delete car</Button>
								</span>
							{/if}
						</li>
					{/each}
				</ul>
				{#if otherSharedCars(preview) > 0}
					<p class="text-sm text-muted-foreground">
						And {otherSharedCars(preview)} more. They show here once these are done.
					</p>
				{/if}
			{/if}
			{#if submitError}
				<p class="text-sm text-destructive" role="alert">{submitError}</p>
			{/if}
			<div class="flex flex-wrap justify-end gap-2">
				<Button variant="outline" size="lg" onclick={() => goTo(1)}>Back</Button>
				{#if preview.sharedVehicleCount > 0}
					<Button variant="outline" size="lg" disabled={checking} onclick={checkAgain}>
						{#if checking}
							<LoaderCircle class="h-4 w-4 animate-spin" aria-hidden="true" />
						{/if}
						Check again
					</Button>
				{/if}
				<Button size="lg" disabled={preview.sharedVehicleCount > 0} onclick={() => goTo(3)}>
					Next
				</Button>
			</div>
		{:else}
			<h3 id="{ids}-heading" tabindex="-1" bind:this={heading} class="text-base font-medium">
				Confirm
			</h3>
			<form class="space-y-3" onsubmit={schedule}>
				<p class="text-sm text-muted-foreground" id="{ids}-grace">{graceSentence}</p>
				<div class="space-y-1.5">
					<Label for="{ids}-confirm">Type {DELETION_CONFIRMATION} to confirm</Label>
					<Input
						id="{ids}-confirm"
						bind:value={typed}
						autocomplete="off"
						autocapitalize="characters"
						spellcheck={false}
						aria-describedby="{ids}-grace {ids}-hint{submitError ? ` ${ids}-error` : ''}"
						aria-invalid={submitError ? true : undefined}
					/>
					<FormFieldDescription id="{ids}-hint">Capital letters, as shown.</FormFieldDescription>
					{#if submitError}
						<FormFieldError id="{ids}-error">{submitError}</FormFieldError>
					{/if}
				</div>
				<div class="flex flex-wrap justify-end gap-2">
					<Button variant="outline" size="lg" type="button" onclick={() => goTo(2)}>Back</Button>
					<Button
						variant="destructive"
						size="lg"
						type="submit"
						disabled={!confirmed || submitting}
						data-testid="delete-account-submit"
					>
						{#if submitting}
							<LoaderCircle class="h-4 w-4 animate-spin" aria-hidden="true" />
						{/if}
						Delete {ownAccount ? 'my account' : 'account'}
					</Button>
				</div>
			</form>
		{/if}
	{/if}
</section>

<ConfirmDialog
	bind:open={deleteOpen}
	title="Delete {deleting?.name ?? 'this car'}?"
	description="This deletes the car and everything recorded on it: expenses, fuel and charging, readings, financing and photos. The people it's shared with lose it too. This can't be undone."
	confirmLabel="Delete car"
	onConfirm={deleteCar}
/>
