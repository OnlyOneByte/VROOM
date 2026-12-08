<script lang="ts">
	import { onMount } from 'svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { formatBytes } from '#lib/utils/formatters.ts';
	import { keepDeviceData, readDeviceStorage, type DeviceStorage } from '#lib/utils/device-storage.ts';
	import { queuedPhotoTotals, type QueuedPhotoTotals } from '#lib/utils/offline-storage.ts';

	let storage = $state<DeviceStorage | null>(null);
	let photos = $state<QueuedPhotoTotals>({ count: 0, bytes: 0 });
	let asking = $state(false);
	let declined = $state(false);
	let usageText = $state<HTMLParagraphElement | null>(null);

	async function refresh() {
		const [read, queued] = await Promise.all([
			readDeviceStorage(),
			queuedPhotoTotals().catch(() => ({ count: 0, bytes: 0 }))
		]);
		storage = read;
		photos = queued;
	}

	onMount(() => {
		void refresh();
	});

	async function askToKeep() {
		asking = true;
		const kept = await keepDeviceData();
		declined = !kept;
		await refresh();
		asking = false;
		if (kept) usageText?.focus();
	}
</script>

<div class="py-3" data-testid="device-storage">
	<div class="flex items-center justify-between gap-4">
		<div class="min-w-0">
			<p class="font-medium">Storage on this device</p>
			{#if storage}
				<p
					bind:this={usageText}
					tabindex="-1"
					class="text-sm text-muted-foreground outline-none"
					data-testid="device-storage-usage"
				>
					{#if storage.usage !== null && storage.quota}
						VROOM uses {formatBytes(storage.usage)} of the {formatBytes(storage.quota)} this browser
						allows.
					{:else}
						This browser doesn't report how much space VROOM uses.
					{/if}
					{#if storage.persisted}
						The browser keeps it even when the device runs low on space.
					{:else if storage.persisted === false}
						The browser may clear it if the device runs low on space.
					{/if}
				</p>
				{#if photos.count > 0}
					<p class="text-sm text-muted-foreground" data-testid="device-storage-photos">
						{photos.count === 1 ? '1 photo' : `${photos.count} photos`} ({formatBytes(photos.bytes)})
						waiting to upload.
					</p>
				{/if}
				{#if declined}
					<p class="text-sm text-muted-foreground" role="status">
						The browser didn't allow it. Installing the app usually does.
					</p>
				{/if}
			{/if}
		</div>
		{#if storage?.persisted === false && storage.canAskToKeep}
			<Button
				variant="outline"
				class="h-10 shrink-0"
				aria-label="Keep it: ask the browser not to clear VROOM's data on this device"
				onclick={askToKeep}
				disabled={asking}
			>
				Keep it
			</Button>
		{/if}
	</div>
</div>
