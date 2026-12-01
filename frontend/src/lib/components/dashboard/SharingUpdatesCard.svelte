<script lang="ts">
	import { resolve } from '$app/paths';
	import { Check } from '@lucide/svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import * as Card from '#lib/components/ui/card/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { paramRoutes } from '#lib/routes.ts';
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

	const LINKED_TABS: Partial<Record<ShareNotification['kind'], string>> = {
		accepted: '?tab=people',
		role_changed: ''
	};

	async function markRead(ids: string[], request: () => Promise<void>) {
		readIds = [...readIds, ...ids];
		try {
			await request();
		} catch (error) {
			readIds = readIds.filter(id => !ids.includes(id));
			appStore.showError(`Couldn't mark as read. ${userFacingErrorMessage(error)}`);
		}
	}

	function markOne(n: ShareNotification) {
		return markRead([n.id], () => shareApi.markNotificationRead(n.id));
	}

	function markAll() {
		return markRead(
			unread.map(n => n.id),
			() => shareApi.markAllNotificationsRead()
		);
	}
</script>

{#if loadError}
	<LoadErrorCard compact title="Couldn't load your sharing updates" message={loadError} {onRetry} />
{:else if unread.length > 0}
	<Card.Root class="gap-3 py-5" data-testid="sharing-updates">
		<Card.Header class="flex flex-row flex-wrap items-center justify-between gap-2 px-5">
			<Card.Title level={2} class="text-lg">Sharing updates</Card.Title>
			{#if unread.length > 1}
				<Button variant="ghost" size="sm" class="h-10" onclick={markAll}>
					<Check class="h-4 w-4" />
					Mark all read
				</Button>
			{/if}
		</Card.Header>
		<Card.Content class="px-5">
			<ul class="divide-y" role="list" aria-label="Sharing updates">
				{#each unread as n (n.id)}
					{@const tab = LINKED_TABS[n.kind]}
					<li class="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
						<div class="min-w-0">
							<p class="text-sm font-medium text-foreground">{n.title}</p>
							<p class="text-sm text-muted-foreground">
								{#if tab !== undefined}
									<a
										href="{resolve(paramRoutes.vehicle, { id: n.vehicleId })}{tab}"
										class="underline underline-offset-4 hover:decoration-2"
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
							aria-label="Mark as read: {n.body}"
						>
							<Check class="h-4 w-4" />
						</Button>
					</li>
				{/each}
			</ul>
		</Card.Content>
	</Card.Root>
{/if}
