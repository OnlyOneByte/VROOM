<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { resolve } from '$app/paths';
	import { Button } from '#lib/components/ui/button/index.ts';
	import * as Card from '#lib/components/ui/card/index.ts';
	import { routes } from '#lib/routes.ts';
	import type { AttentionItem } from './dashboard-data';

	interface Props {
		items: AttentionItem[];
		title?: string;
		showAll?: boolean;
	}

	let { items, title = m.dash_needs_you(), showAll = false }: Props = $props();

	let dueCount = $derived(items.filter(item => item.status === 'overdue').length);
	let soonCount = $derived(items.length - dueCount);
	const counted = (
		count: number,
		one: () => string,
		many: (_inputs: { count: number }) => string
	) => (count === 0 ? null : count === 1 ? one() : many({ count }));
	let summary = $derived(
		[
			counted(dueCount, m.dash_due_count_one, m.dash_due_count),
			counted(soonCount, m.dash_soon_count_one, m.dash_soon_count)
		]
			.filter(Boolean)
			.join(', ')
	);
</script>

{#if items.length > 0}
	<Card.Root variant="section" data-testid="needs-attention">
		<Card.Header class="flex flex-row items-center justify-between gap-3">
			<div class="flex items-baseline gap-1.5">
				<Card.Title level={2} class="text-base">{title}</Card.Title>
				{#if showAll}
					<span class="text-sm text-muted-foreground">· {summary}</span>
				{/if}
			</div>
			{#if showAll}
				<a
					href={resolve(routes.reminders)}
					class="rounded-sm text-sm font-semibold text-accent-ink outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
				>
					{m.dash_all()}<span class="sr-only">{m.dash_all_reminders()}</span>
				</a>
			{/if}
		</Card.Header>
		<Card.Content>
			<ul class="divide-y" role="list">
				{#each items as item (item.id)}
					<li class="relative flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
						<div class="min-w-0">
							<a
								href={resolve(routes[item.href])}
								class="block truncate rounded-sm text-sm font-medium text-foreground outline-none after:absolute after:inset-0 after:content-[''] hover:underline focus-visible:ring-[3px] focus-visible:ring-ring"
							>
								{item.title}
							</a>
							<p class="text-xs text-muted-foreground">{item.detail}</p>
						</div>
						<div class="flex shrink-0 items-center gap-3">
							<span
								class="text-xs font-semibold {item.status === 'overdue'
									? 'text-warning'
									: 'text-muted-foreground'}"
							>
								{item.status === 'overdue' ? m.dash_overdue() : m.dash_soon()}
							</span>
							{#if item.action}
								<Button
									variant="outline"
									size="sm"
									class="relative"
									href={item.action.href}
									aria-label="{item.action.label}: {item.title}"
								>
									{item.action.label}
								</Button>
							{/if}
						</div>
					</li>
				{/each}
			</ul>
		</Card.Content>
	</Card.Root>
{/if}
