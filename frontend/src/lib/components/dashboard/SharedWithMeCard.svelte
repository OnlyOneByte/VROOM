<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { Check, X } from '@lucide/svelte';
	import * as Card from '#lib/components/ui/card/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { toast } from 'svelte-sonner';
	import { shareApi } from '#lib/services/share-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { pendingInvitations, shareLevelLabel } from '#lib/utils/share-helpers.ts';
	import type { ReceivedShare } from '#lib/types/index.ts';

	interface Props {
		invitations: ReceivedShare[];
		loadError: string | null;
		onRetry: () => void;
		onAccepted: (_share: ReceivedShare) => void;
		onDeclined: (_share: ReceivedShare) => void;
		title?: string | null;
	}

	let {
		invitations,
		loadError,
		onRetry,
		onAccepted,
		onDeclined,
		title = m.dash_shared_with_you()
	}: Props = $props();

	let waiting = $derived(pendingInvitations(invitations));

	let acting = $state<string | null>(null);

	async function accept(share: ReceivedShare) {
		acting = share.id;
		try {
			await shareApi.accept(share.id);
			toast.success(m.dash_accepted({ vehicle: share.vehicleName }));
			onAccepted(share);
		} catch (error) {
			appStore.showError(`${m.dash_accept_failed()}. ${userFacingErrorMessage(error)}`);
		} finally {
			acting = null;
		}
	}

	async function decline(share: ReceivedShare) {
		acting = share.id;
		try {
			await shareApi.decline(share.id);
			toast.success(m.dash_declined({ vehicle: share.vehicleName }));
			onDeclined(share);
		} catch (error) {
			appStore.showError(`${m.dash_decline_failed()}. ${userFacingErrorMessage(error)}`);
		} finally {
			acting = null;
		}
	}
</script>

{#if loadError}
	<LoadErrorCard compact title={m.dash_invitations_failed()} message={loadError} {onRetry} />
{:else if waiting.length > 0}
	<Card.Root class="gap-3 py-5" data-testid="shared-with-you">
		{#if title}
			<Card.Header class="px-5">
				<Card.Title level={2} class="text-lg">{title}</Card.Title>
			</Card.Header>
		{/if}
		<Card.Content class="px-5">
			<ul class="divide-y" role="list" aria-label={m.dash_invitations_to_accept()}>
				{#each waiting as share (share.id)}
					<li
						class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-3 first:pt-0 last:pb-0"
					>
						<div class="min-w-0">
							<p class="truncate text-sm font-medium text-foreground">{share.vehicleName}</p>
							<p class="text-xs text-muted-foreground">
								{shareLevelLabel(share.level)} · {m.dash_shared_by({ name: share.sharedBy })}
							</p>
						</div>
						<div class="flex shrink-0 items-center gap-2">
							<Button
								size="sm"
								class="h-10"
								onclick={() => accept(share)}
								disabled={acting === share.id}
								aria-label={m.dash_accept_label({ vehicle: share.vehicleName })}
							>
								<Check class="h-4 w-4" />
								{m.dash_accept()}
							</Button>
							<Button
								size="sm"
								variant="outline"
								class="h-10"
								onclick={() => decline(share)}
								disabled={acting === share.id}
								aria-label={m.dash_decline_label({ vehicle: share.vehicleName })}
							>
								<X class="h-4 w-4" />
								{m.dash_decline()}
							</Button>
						</div>
					</li>
				{/each}
			</ul>
		</Card.Content>
	</Card.Root>
{/if}
