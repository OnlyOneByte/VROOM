<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { resolve } from '$app/paths';
	import { Check } from '@lucide/svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import * as Card from '#lib/components/ui/card/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { paramRoutes, routes } from '#lib/routes.ts';
	import { shareApi } from '#lib/services/share-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { formatDate } from '#lib/utils/formatters.ts';
	import type { ShareNotification } from '#lib/types/index.ts';

	interface Props {
		notifications: ShareNotification[];
		loadError: string | null;
		onRetry: () => void;
	}

	let { notifications, loadError, onRetry }: Props = $props();

	let readIds = $state<string[]>([]);
	let unread = $derived(notifications.filter(n => !n.isRead && !readIds.includes(n.id)));
	let readTogether = $derived(unread.filter(n => n.kind !== 'storage_needed'));

	const LINKED_TABS: Partial<Record<ShareNotification['kind'], string>> = {
		accepted: '?tab=people',
		transfer_offered: '?tab=people',
		role_changed: ''
	};

	const LINK_CLASS = 'underline underline-offset-4 hover:decoration-2';

	async function markRead(ids: string[], request: () => Promise<void>) {
		readIds = [...readIds, ...ids];
		try {
			await request();
		} catch (error) {
			readIds = readIds.filter(id => !ids.includes(id));
			appStore.showError(`${m.dash_mark_read_failed()}. ${userFacingErrorMessage(error)}`);
		}
	}

	function markOne(n: ShareNotification) {
		return markRead([n.id], () => shareApi.markNotificationRead(n.id));
	}

	function markAll() {
		return markRead(
			readTogether.map(n => n.id),
			() => shareApi.markAllNotificationsRead()
		);
	}
</script>

{#if loadError}
	<LoadErrorCard compact title={m.dash_sharing_updates_failed()} message={loadError} {onRetry} />
{:else if unread.length > 0}
	<Card.Root class="gap-3 py-5" data-testid="sharing-updates">
		<Card.Header class="flex flex-row flex-wrap items-center justify-between gap-2 px-5">
			<Card.Title level={2} class="text-lg">{m.dash_sharing_updates()}</Card.Title>
			{#if readTogether.length > 1}
				<Button variant="ghost" size="sm" class="h-10" onclick={markAll}>
					<Check class="h-4 w-4" />
					{m.dash_mark_all_read()}
				</Button>
			{/if}
		</Card.Header>
		<Card.Content class="px-5">
			<ul class="divide-y" role="list" aria-label={m.dash_sharing_updates()}>
				{#each unread as n (n.id)}
					{@const tab = LINKED_TABS[n.kind]}
					<li class="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
						<div class="min-w-0">
							<p class="text-sm font-medium text-foreground">{n.title}</p>
							<p class="text-sm text-muted-foreground">
								{#if n.kind === 'storage_needed'}
									<a href={resolve(routes.settingsStorage)} class={LINK_CLASS}>{n.body}</a>
								{:else if tab !== undefined && n.vehicleId !== null}
									<a
										href="{resolve(paramRoutes.vehicle, { id: n.vehicleId })}{tab}"
										class={LINK_CLASS}
									>
										{n.body}
									</a>
								{:else}
									{n.body}
								{/if}
							</p>
							<p class="text-xs text-muted-foreground">{formatDate(n.createdAt)}</p>
						</div>
						<Button
							variant="ghost"
							size="icon-lg"
							onclick={() => markOne(n)}
							aria-label={m.dash_mark_read_label({ item: n.body })}
						>
							<Check class="h-4 w-4" />
						</Button>
					</li>
				{/each}
			</ul>
		</Card.Content>
	</Card.Root>
{/if}
