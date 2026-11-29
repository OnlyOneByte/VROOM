<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.ts';
	import { settingsApi } from '#lib/services/settings-api.ts';
	import type { PhotoRestoreStatus } from '#lib/types/settings.ts';

	const POLL_MS = 2000;

	let { started = null }: { started?: PhotoRestoreStatus | null } = $props();

	let status = $state<PhotoRestoreStatus | null>(null);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let destroyed = false;

	const photos = (n: number) => (n === 1 ? '1 photo' : `${n} photos`);

	function schedule() {
		clearTimeout(timer);
		if (!destroyed) timer = setTimeout(refresh, POLL_MS);
	}

	async function refresh() {
		try {
			const next = await settingsApi.getPhotoRestore();
			if (destroyed) return;
			status = next;
		} catch {
			if (status && !status.finished) schedule();
			return;
		}
		if (status && !status.finished) schedule();
	}

	$effect(() => {
		if (started) {
			status = started;
			if (!started.finished) schedule();
		} else {
			void refresh();
		}
		return () => clearTimeout(timer);
	});

	onDestroy(() => {
		destroyed = true;
		clearTimeout(timer);
	});
</script>

{#if status && status.total > 0}
	{#if status.finished}
		<Alert role="status" class="mb-6" data-testid="photo-restore-progress">
			<AlertTitle>
				{status.restored > 0
					? `${photos(status.restored)} put back from the backup`
					: 'No photos were put back from the backup'}
			</AlertTitle>
			{#if status.failed > 0 || status.needStorage > 0}
				<AlertDescription>
					{#if status.failed > 0}
						<p>
							{photos(status.failed)} couldn't be put back. Restoring the backup again retries any that
							failed to upload.
						</p>
					{/if}
					{#if status.needStorage > 0}
						<p>
							{photos(status.needStorage)} had no storage that takes them. Check that your storage is
							set up for every kind of photo, then restore the backup again.
						</p>
					{/if}
				</AlertDescription>
			{/if}
		</Alert>
	{:else}
		<Alert role="note" class="mb-6" data-testid="photo-restore-progress">
			<AlertTitle>
				Putting your photos back: {status.restored + status.failed + status.needStorage} of {status.total}
			</AlertTitle>
			<AlertDescription>
				Your data is already restored. If you restore another backup before this finishes, restore
				it again afterwards to bring back its photos too.
			</AlertDescription>
		</Alert>
	{/if}
{/if}
