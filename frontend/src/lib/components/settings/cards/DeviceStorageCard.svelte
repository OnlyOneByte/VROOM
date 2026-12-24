<script lang="ts">
	import { onMount } from 'svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { formatBytes } from '#lib/utils/formatters.ts';
	import {
		keepDeviceData,
		readDeviceStorage,
		type DeviceStorage
	} from '#lib/utils/device-storage.ts';
	import { queuedPhotoTotals, type QueuedPhotoTotals } from '#lib/utils/sync/outbox-photos.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { removeDeviceData } from '#lib/utils/device-data.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	let storage = $state<DeviceStorage | null>(null);
	let confirmOpen = $state(false);
	let removing = $state(false);
	let removed = $state(false);

	async function removeNow(keepUnsynced: boolean) {
		const owner = authStore.user?.id;
		if (!owner) return;
		removing = true;
		try {
			await removeDeviceData(owner, { keepUnsynced });
			removed = true;
			await refresh();
		} finally {
			removing = false;
		}
	}

	async function startRemove() {
		removed = false;
		removing = true;
		try {
			const { chooseForUnsynced } = await import('#lib/utils/sign-out.ts');
			const choice = await chooseForUnsynced('remove');
			if (choice === 'none') confirmOpen = true;
			else if (choice !== 'cancel') await removeNow(choice === 'keep');
		} catch (error) {
			appStore.showError(`Couldn't remove this device's data. ${userFacingErrorMessage(error)}`);
		} finally {
			removing = false;
		}
	}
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
						VROOM uses {formatBytes(storage.usage)} of the {formatBytes(storage.quota)} this browser allows.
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
						{photos.count === 1 ? '1 photo' : `${photos.count} photos`} ({formatBytes(
							photos.bytes
						)}) waiting to upload.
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
	<div class="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
		{#if removed}
			<p class="min-w-0 text-sm text-muted-foreground" role="status">Removed this device's data.</p>
		{:else}
			<p class="min-w-0 text-sm text-muted-foreground">
				Removes the pages and data saved here for offline use, unsaved drafts, and the choices this
				device remembers for you, like your last import's units and date order.
			</p>
		{/if}
		<Button
			variant="outline"
			class="h-10 shrink-0"
			onclick={startRemove}
			disabled={removing}
			data-testid="remove-device-data"
		>
			Remove this device's data
		</Button>
	</div>
</div>

<ConfirmDialog
	bind:open={confirmOpen}
	title="Remove this device's data?"
	description="This removes the pages and data VROOM saved on this device for offline use, any unsaved drafts, and the choices it remembers for you here, like your last import's units and date order. Your account and everything in it stay as they are."
	confirmLabel="Remove"
	onConfirm={() => removeNow(false)}
/>
