<script lang="ts">
	import { untrack } from 'svelte';
	import { toast } from 'svelte-sonner';
	import { Images, KeyRound, LoaderCircle } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { transferApi } from '#lib/services/transfer-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { formatDate } from '#lib/utils/formatters.ts';
	import { copyStatusLine, incomingInvitesLine } from '#lib/utils/hand-over-wording.ts';
	import type { TransferOffer, TransferOverview } from '#lib/types/index.ts';

	interface Props {
		vehicleId?: string;
		overview?: TransferOverview | null;
		onAccepted?: (_offer: TransferOffer) => void;
	}

	let { vehicleId, overview = $bindable(null), onAccepted }: Props = $props();

	let loadError = $state<string | null>(null);
	type Action = 'accept' | 'decline' | 'cancel';
	let busy = $state<string | null>(null);
	const working = (offer: TransferOffer, action: Action) => busy === `${offer.id}:${action}`;

	const here = <T extends { vehicleId: string }>(items: T[]) =>
		vehicleId ? items.filter(item => item.vehicleId === vehicleId) : items;
	let offers = $derived(here(overview?.offers ?? []));
	let copies = $derived(here(overview?.photoCopies ?? []));

	let latestLoad = 0;
	export async function load() {
		const ticket = ++latestLoad;
		try {
			const next = await transferApi.list();
			if (ticket !== latestLoad) return;
			overview = next;
			loadError = null;
		} catch (error) {
			if (ticket === latestLoad) loadError = userFacingErrorMessage(error);
		}
	}

	let loadedFor: string | null = null;
	$effect(() => {
		const key = vehicleId ?? '';
		if (key === loadedFor) return;
		loadedFor = key;
		untrack(() => void load());
	});

	const person = (offer: TransferOffer) => offer.personName?.trim() || 'Someone';

	async function act(offer: TransferOffer, action: Action) {
		if (busy) return;
		busy = `${offer.id}:${action}`;
		try {
			if (action === 'accept') {
				const accepted = await transferApi.accept(offer.id);
				toast.success(`You now own “${offer.vehicleName}”`);
				onAccepted?.(accepted);
			} else if (action === 'decline') {
				await transferApi.decline(offer.id);
				toast.success('Offer declined');
			} else {
				await transferApi.cancel(offer.id);
				toast.success('Offer withdrawn');
			}
			await load();
		} catch (error) {
			const verb = { accept: 'accept', decline: 'decline', cancel: 'withdraw' }[action];
			appStore.showError(`Couldn't ${verb} the offer. ${userFacingErrorMessage(error)}`);
		} finally {
			busy = null;
		}
	}

	function incomingLines(offer: TransferOffer): string[] {
		const from = person(offer);
		const lines = [
			'Its expenses, fuel, trips, reminders and loan become yours.',
			offer.oldOwnerStays
				? `${from} stays on as a Co-owner.`
				: `${from} will no longer have access.`
		];
		if (offer.copyPhotos) {
			lines.push('Its photos are copied to your photo storage, so connect one in Settings first.');
		}
		if (offer.copyInsuranceCosts) lines.push('Its past insurance costs come with it.');
		const invites = overview ? incomingInvitesLine(overview.rules, offer.pendingInvites) : null;
		if (invites) lines.push(invites);
		return lines;
	}
</script>

{#if loadError}
	<LoadErrorCard
		compact
		title="Couldn't load ownership offers"
		message={loadError}
		onRetry={load}
	/>
{:else if offers.length > 0 || copies.length > 0}
	<ul class="space-y-3" aria-label="Ownership changes">
		{#each offers as offer (offer.id)}
			<li
				class="space-y-3 rounded-md border bg-surface p-4"
				data-testid="transfer-{offer.direction}"
			>
				<div class="flex items-start gap-3">
					<KeyRound class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
					<div class="min-w-0 space-y-1">
						<p class="font-medium wrap-break-word">
							{offer.direction === 'incoming'
								? `${person(offer)} wants to make you the owner of “${offer.vehicleName}”`
								: `Waiting for ${person(offer)} to take over “${offer.vehicleName}”`}
						</p>
						{#if offer.direction === 'incoming'}
							<ul class="list-disc space-y-1 ps-4 text-sm text-muted-foreground">
								{#each incomingLines(offer) as line (line)}
									<li>{line}</li>
								{/each}
							</ul>
						{/if}
						<p class="text-sm text-muted-foreground">
							{offer.direction === 'incoming' ? 'Answer by' : 'The offer ends'}
							{formatDate(offer.expiresAt)}.
						</p>
					</div>
				</div>
				<div class="flex flex-wrap justify-end gap-2">
					{#if offer.direction === 'incoming'}
						<Button
							variant="outline"
							aria-disabled={busy !== null || undefined}
							onclick={() => act(offer, 'decline')}
						>
							{#if working(offer, 'decline')}
								<LoaderCircle class="animate-spin" aria-hidden="true" />
							{/if}
							Decline<span class="sr-only"> “{offer.vehicleName}”</span>
						</Button>
						<Button aria-disabled={busy !== null || undefined} onclick={() => act(offer, 'accept')}>
							{#if working(offer, 'accept')}
								<LoaderCircle class="animate-spin" aria-hidden="true" />
							{/if}
							Accept<span class="sr-only"> “{offer.vehicleName}”</span>
						</Button>
					{:else}
						<Button
							variant="outline"
							aria-disabled={busy !== null || undefined}
							onclick={() => act(offer, 'cancel')}
						>
							{#if working(offer, 'cancel')}
								<LoaderCircle class="animate-spin" aria-hidden="true" />
							{/if}
							Cancel offer<span class="sr-only"> for “{offer.vehicleName}”</span>
						</Button>
					{/if}
				</div>
			</li>
		{/each}
		{#each copies as copy (copy.transferId)}
			<li
				class="flex items-start gap-3 rounded-md border bg-surface p-4 text-sm"
				data-testid="photo-copy-{copy.stuck > 0 ? 'stuck' : 'copying'}"
			>
				<Images
					class="mt-0.5 h-4 w-4 shrink-0 {copy.stuck > 0 ? 'text-warning' : ''}"
					aria-hidden="true"
				/>
				<p class="min-w-0 wrap-break-word">{copyStatusLine(copy)}</p>
			</li>
		{/each}
	</ul>
{/if}
