<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.ts';
	import { settingsApi } from '#lib/services/settings-api.ts';
	import type { PhotoRestoreStatus } from '#lib/types/settings.ts';

	const POLL_MS = 2000;
	const MAX_RETRY_MS = 30_000;
	const FAILURES_BEFORE_NOTICE = 3;

	let { started = null }: { started?: PhotoRestoreStatus | null } = $props();

	let status = $state<PhotoRestoreStatus | null>(null);
	let failures = $state(0);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let destroyed = false;

	const photos = (n: number) => (n === 1 ? '1 photo' : `${n} photos`);

	let title = $derived.by(() => {
		if (!status) return '';
		if (!status.finished) {
			const done = status.restored + status.failed + status.needStorage;
			return `Putting your photos back: ${done} of ${status.total}`;
		}
		return status.restored > 0
			? `${photos(status.restored)} put back from the backup`
			: 'No photos were put back from the backup';
	});
	let failedText = $derived(
		status && status.failed > 0
			? `${photos(status.failed)} couldn't be put back. Restoring the backup again retries any that failed to upload.`
			: ''
	);
	let needStorageText = $derived(
		status && status.needStorage > 0
			? `${photos(status.needStorage)} had no storage that takes them. Check that your storage is set up for every kind of photo, then restore the backup again.`
			: ''
	);
	let announcement = $derived(
		status?.finished && status.total > 0
			? [title, failedText, needStorageText].filter(Boolean).join(' ')
			: ''
	);

	function schedule(delay = POLL_MS) {
		clearTimeout(timer);
		if (!destroyed) timer = setTimeout(refresh, delay);
	}

	async function refresh() {
		try {
			const next = await settingsApi.getPhotoRestore();
			if (destroyed) return;
			status = next;
			failures = 0;
		} catch {
			if (destroyed) return;
			failures += 1;
			if (status && !status.finished) {
				schedule(Math.min(POLL_MS * 2 ** failures, MAX_RETRY_MS));
			}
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

<div role="status" class="sr-only" data-testid="photo-restore-announcement">{announcement}</div>

{#if status && status.total > 0}
	<Alert role="note" class="mb-6" data-testid="photo-restore-progress">
		<AlertTitle>{title}</AlertTitle>
		{#if !status.finished}
			<AlertDescription>
				<p>
					Your data is already restored. If you restore another backup before this finishes, restore
					it again afterwards to bring back its photos too.
				</p>
				{#if failures >= FAILURES_BEFORE_NOTICE}
					<p data-testid="photo-restore-check-failed">
						Can't check progress right now. Still trying.
					</p>
				{/if}
			</AlertDescription>
		{:else if failedText || needStorageText}
			<AlertDescription>
				{#if failedText}<p>{failedText}</p>{/if}
				{#if needStorageText}<p>{needStorageText}</p>{/if}
			</AlertDescription>
		{/if}
	</Alert>
{/if}
