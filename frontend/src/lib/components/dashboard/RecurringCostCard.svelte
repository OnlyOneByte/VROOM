<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';
	import * as Card from '#lib/components/ui/card/index.ts';
	import { formatCurrency } from '#lib/utils/formatters.ts';

	interface Props {
		count: number;
		monthlyTotal: number;
	}

	let { count, monthlyTotal }: Props = $props();
</script>

<Card.Root variant="section">
	<Card.Header class="flex flex-row items-center justify-between gap-3">
		<Card.Title level={2} class="text-base">{m.dash_recurring_title()}</Card.Title>
		<a
			href={resolve(routes.reminders)}
			class="rounded-sm text-sm font-semibold text-accent-ink outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
		>
			{m.dash_all()}<span class="sr-only">{m.dash_all_recurring()}</span>
		</a>
	</Card.Header>
	<Card.Content>
		<p class="flex items-baseline gap-2">
			<span class="text-3xl font-bold tabular-nums">{formatCurrency(monthlyTotal)}</span>
			<span class="text-sm text-muted-foreground">{m.dash_a_month()}</span>
		</p>
		<p class="mt-1 text-sm text-muted-foreground">
			{count === 1 ? m.dash_recurring_across_one() : m.dash_recurring_across({ count })}
		</p>
	</Card.Content>
</Card.Root>
