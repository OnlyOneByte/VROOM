<script lang="ts">
	import { onMount } from 'svelte';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.ts';
	import { settingsApi } from '#lib/services/settings-api.ts';
	import type { PhotoRestoreStatus } from '#lib/types/settings.ts';

	const POLL_MS = 2000;

	let { started = null }: { started?: PhotoRestoreStatus | null } = $props();

	let status = $state<PhotoRestoreStatus | null>(null);
	let timer: ReturnType<typeof setTimeout> | undefined;

	const photos = (n: number) => (n === 1 ? '1 photo' : `${n} photos`);

	async function refresh() {
		clearTimeout(timer);
		try {
			status = await settingsApi.getPhotoRestore();
		} catch {
			return;
		}
		if (status && !status.finished) timer = setTimeout(refresh, POLL_MS);
	}

	$effect(() => {
		if (!started) return;
		status = started;
		if (!started.finished) timer = setTimeout(refresh, POLL_MS);
	});

	onMount(() => {
		if (!started) void refresh();
		return () => clearTimeout(timer);
	});
</script>

{#if status && status.total > 0}
	<Alert role="status" class="mb-6" data-testid="photo-restore-progress">
		{#if status.finished}
			<AlertTitle>{photos(status.restored)} restored from the backup</AlertTitle>
			{#if status.failed > 0 || status.needStorage > 0}
				<AlertDescription>
					{#if status.failed > 0}
						<p>{photos(status.failed)} couldn't be read from the backup file.</p>
					{/if}
					{#if status.needStorage > 0}
						<p>
							{photos(status.needStorage)} need somewhere to go: connect storage, then restore the backup
							again.
						</p>
					{/if}
				</AlertDescription>
			{/if}
		{:else}
			<AlertTitle>
				Putting your photos back: {status.restored + status.failed + status.needStorage} of {status.total}
			</AlertTitle>
			<AlertDescription>
				Your data is already restored. If you restore another backup before this finishes, restore
				it again afterwards to bring back its photos too.
			</AlertDescription>
		{/if}
	</Alert>
{/if}
