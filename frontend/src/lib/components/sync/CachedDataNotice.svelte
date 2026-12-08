<script lang="ts">
	import { untrack } from 'svelte';
	import { RefreshCw, WifiOff } from '@lucide/svelte';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { onlineStatus } from '#lib/stores/offline.svelte.ts';
	import { formatDateWith, formatRelativeTime } from '#lib/utils/formatters.ts';

	interface Props {
		savedAt: number;
		onRetry: () => void;
	}

	let { savedAt, onRetry }: Props = $props();

	const DAY_MS = 24 * 60 * 60 * 1000;

	let savedWhen = $derived.by(() => {
		const saved = new Date(savedAt);
		const day = formatRelativeTime(saved).toLowerCase();
		if (Date.now() - saved.getTime() >= 2 * DAY_MS) return day;
		return `${day} at ${formatDateWith(saved, { hour: 'numeric', minute: '2-digit' })}`;
	});

	let wasOnline = onlineStatus.current;
	$effect(() => {
		const online = onlineStatus.current;
		if (online && !wasOnline) untrack(onRetry);
		wasOnline = online;
	});
</script>

<Alert variant="warning" role="status" data-testid="cached-data-notice">
	<WifiOff class="h-4 w-4" />
	<AlertTitle>{onlineStatus.current ? "Couldn't reach VROOM" : "You're offline"}</AlertTitle>
	<AlertDescription>
		<p>
			Showing what this device saved {savedWhen}. It updates once you're connected again.
		</p>
		{#if onlineStatus.current}
			<Button variant="outline" size="sm" class="mt-2 h-10" onclick={onRetry}>
				<RefreshCw class="h-4 w-4" />
				Try again
			</Button>
		{/if}
	</AlertDescription>
</Alert>
