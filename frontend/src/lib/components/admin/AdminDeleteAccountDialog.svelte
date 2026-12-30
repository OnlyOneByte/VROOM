<script lang="ts">
	import { untrack } from 'svelte';
	import { LoaderCircle, TriangleAlert } from '@lucide/svelte';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import Input from '#lib/components/ui/input/input.svelte';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { adminApi, type AdminDeletionPreview } from '#lib/services/admin-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { ApiError, logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { formatDateWith, formatNumber } from '#lib/utils/formatters.ts';
	import {
		emailMatches,
		HAS_SHARED_CARS,
		sharedCarsIn,
		stillSharesMessage,
		type AccountToDelete
	} from './admin-delete-account.ts';

	interface Props {
		open: boolean;
		target: AccountToDelete | null;
		onScheduled: (_accountId: string) => Promise<void>;
	}

	let { open = $bindable(false), target, onScheduled }: Props = $props();

	let preview = $state<AdminDeletionPreview | null>(null);
	let loadError = $state<string | null>(null);
	let isLoading = $state(false);
	let typed = $state('');
	let scheduleError = $state<string | null>(null);
	let refusedShared = $state<number | null>(null);
	let isScheduling = $state(false);
	let session = 0;

	const sharedCars = $derived(refusedShared ?? preview?.sharedVehicleCount ?? 0);
	const confirmed = $derived(target !== null && emailMatches(typed, target.email));
	const graceNote = $derived(
		`${target?.name ?? 'They'} is signed out everywhere now, and the account is deleted in ${preview?.graceDays ?? 7} days. Signing in before then cancels it, unless you turn the account off first.`
	);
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
			refusedShared = null;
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
			if (!id) return;
			preview = null;
			loadError = null;
			isLoading = false;
			typed = '';
			scheduleError = null;
			refusedShared = null;
			isScheduling = false;
			void load();
		});
	});

	async function scheduleDeletion() {
		const confirmedTarget = target;
		if (!confirmedTarget || !confirmed || sharedCars > 0 || isScheduling) return;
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
			if (err instanceof ApiError && err.code === HAS_SHARED_CARS) {
				refusedShared = sharedCarsIn(err.details) ?? Math.max(1, sharedCars);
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

				{#if preview && sharedCars > 0}
					<Alert variant="destructive" data-testid="admin-delete-still-shared">
						<TriangleAlert class="size-4" aria-hidden="true" />
						<AlertDescription class="wrap-anywhere">
							{stillSharesMessage(sharedCars)}
						</AlertDescription>
					</Alert>
				{:else if preview}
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
				{/if}
				{#if scheduleError}
					<p id="admin-delete-error" class="text-sm text-destructive wrap-anywhere" role="alert">
						{scheduleError}
					</p>
				{/if}

				<div class="flex flex-wrap justify-end gap-2">
					<Button variant="outline" onclick={() => (open = false)}>Cancel</Button>
					<Button
						variant="destructive"
						disabled={!preview || sharedCars > 0 || !confirmed || isScheduling || isLoading}
						onclick={scheduleDeletion}
					>
						{#if isScheduling}<LoaderCircle class="animate-spin" aria-hidden="true" />{/if}
						Delete account
					</Button>
				</div>
			</div>
		{/if}
	</Dialog.Content>
</Dialog.Root>
