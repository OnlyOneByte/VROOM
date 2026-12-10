<script lang="ts">
	import { untrack } from 'svelte';
	import { browser } from '$app/env';
	import { resolve } from '$app/paths';
	import { CircleAlert, Upload, Camera, HardDrive } from '@lucide/svelte';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import * as Tabs from '#lib/components/ui/tabs/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { routes } from '#lib/routes.ts';
	import { providerApi } from '#lib/services/provider-api.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import type { PhotoCategory } from '#lib/types/index.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import UploadTab from './media/UploadTab.svelte';
	import CameraTab from './media/CameraTab.svelte';

	const CATEGORY_NOUN: Record<PhotoCategory, string> = {
		vehicle_photos: 'Vehicle photos',
		expense_receipts: 'Expense receipts',
		insurance_docs: 'Insurance documents',
		odometer_readings: 'Odometer photos'
	};

	const DEFAULT_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
	const DEFAULT_MAX_SIZE = 10_485_760;

	interface Props {
		open: boolean;
		title?: string;
		description?: string;
		acceptedTypes?: string[];
		maxFileSize?: number;
		multiple?: boolean;
		category?: PhotoCategory;
		deferred?: boolean;
		onUpload: (_file: File) => Promise<unknown>;
		onUploadComplete?: (_result: unknown) => void;
		onClose: () => void;
	}

	let {
		open = $bindable(),
		title = 'Upload photos',
		description = 'Select, drag, or capture photos',
		acceptedTypes = DEFAULT_IMAGE_TYPES,
		maxFileSize = DEFAULT_MAX_SIZE,
		multiple = true,
		category,
		deferred = false,
		onUpload,
		onUploadComplete,
		onClose
	}: Props = $props();

	let activeTab = $state('upload');
	let uploading = $state(false);
	let uploadIndex = $state(0);
	let uploadTotal = $state(0);
	let uploadErrors = $state<string[]>([]);

	let allDone = $derived(!uploading && uploadIndex > 0 && uploadIndex >= uploadTotal);
	let doneMessage = $derived.by(() => {
		const done = uploadTotal - uploadErrors.length;
		const partial = uploadErrors.length > 0 ? ` (${done} of ${uploadTotal} succeeded)` : '';
		if (!deferred) return `Upload complete${partial}`;
		return `Added${partial}. ${done === 1 ? 'It uploads' : 'They upload'} when you save.`;
	});

	let hasCameraSupport = $derived(browser && !!navigator.mediaDevices?.getUserMedia);

	let hasStorageProvider = $state<boolean | null>(null);
	let missingPhotoSource = $state(false);

	async function checkStorageProvider() {
		hasStorageProvider = null;
		missingPhotoSource = false;
		try {
			const [providers] = await Promise.all([
				providerApi.getProviders('storage'),
				category && settingsStore.load()
			]);
			hasStorageProvider = providers.length > 0;
			missingPhotoSource =
				!!category &&
				hasStorageProvider &&
				!!settingsStore.settings &&
				!settingsStore.settings.storageConfig?.defaults?.[category];
		} catch {
			hasStorageProvider = true;
		}
	}

	let uploadTabRef = $state<ReturnType<typeof UploadTab> | null>(null);
	let cameraTabRef = $state<ReturnType<typeof CameraTab> | null>(null);

	let previousOpen = $state(false);
	$effect(() => {
		const isOpen = open;
		if (isOpen && !previousOpen) {
			activeTab = 'upload';
			uploading = false;
			uploadIndex = 0;
			uploadTotal = 0;
			uploadErrors = [];
			untrack(() => {
				uploadTabRef?.reset();
				cameraTabRef?.reset();
				void checkStorageProvider();
			});
		}
		previousOpen = isOpen;
	});

	async function handleFilesReady(files: File[]) {
		if (files.length === 0 || uploading) return;
		uploading = true;
		uploadIndex = 0;
		uploadTotal = files.length;
		uploadErrors = [];

		for (let i = 0; i < files.length; i++) {
			uploadIndex = i;
			const file = files[i];
			if (!file) continue;
			try {
				const result = await onUpload(file);
				onUploadComplete?.(result);
			} catch (err: unknown) {
				uploadErrors = [
					...uploadErrors,
					`Couldn't upload "${file.name}". ${userFacingErrorMessage(err)}`
				];
			}
		}
		uploadIndex = files.length;
		uploading = false;
	}

	async function handleUploadCapture(file: File) {
		try {
			const result = await onUpload(file);
			onUploadComplete?.(result);
			handleClose();
		} catch (err: unknown) {
			uploadErrors = [`Couldn't upload the photo. ${userFacingErrorMessage(err)}`];
			throw err;
		}
	}

	function handleClose() {
		if (uploading) return;
		open = false;
		onClose();
	}
</script>

<Dialog.Root bind:open onOpenChange={isOpen => !isOpen && handleClose()}>
	<Dialog.Content class="sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title>{title}</Dialog.Title>
			<Dialog.Description>{description}</Dialog.Description>
		</Dialog.Header>

		{#if allDone}
			<div class="py-4 text-center">
				<p class="text-sm font-medium text-foreground">
					{doneMessage}
				</p>
			</div>

			{#if uploadErrors.length > 0}
				<div class="rounded-lg border border-destructive bg-destructive/10 p-3">
					{#each uploadErrors as error, idx (idx)}
						<div class="flex items-start gap-2 text-sm text-destructive">
							<CircleAlert class="mt-0.5 h-4 w-4 shrink-0" />
							<span>{error}</span>
						</div>
					{/each}
				</div>
			{/if}

			<Dialog.Footer>
				<Button variant="outline" onclick={handleClose}>Close</Button>
			</Dialog.Footer>
		{:else if hasStorageProvider === false}
			<div class="space-y-4 py-2">
				<div class="flex items-start gap-3 rounded-lg border border-border bg-muted/50 p-4">
					<HardDrive class="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
					<div class="min-w-0">
						<p class="text-sm font-medium text-foreground">No photo storage set up yet</p>
						<p class="mt-1 text-xs text-muted-foreground">
							Connect a storage provider (Google Drive, S3, …) in Settings → Backups and storage
							before uploading photos or documents.
						</p>
					</div>
				</div>
				<Dialog.Footer>
					<Button variant="outline" onclick={handleClose}>Cancel</Button>
					<Button href={resolve(routes.settingsStorage)} onclick={handleClose}>
						Set up storage
					</Button>
				</Dialog.Footer>
			</div>
		{:else if missingPhotoSource && category}
			<div class="space-y-4 py-2">
				<div class="flex items-start gap-3 rounded-lg border border-border bg-muted/50 p-4">
					<HardDrive class="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
					<div class="min-w-0">
						<p class="text-sm font-medium text-foreground">
							{CATEGORY_NOUN[category]} have no storage yet
						</p>
						<p class="mt-1 text-sm text-muted-foreground">
							Pick which storage holds them under Default photo source, then add files here.
						</p>
					</div>
				</div>
				<Dialog.Footer>
					<Button variant="outline" onclick={handleClose}>Cancel</Button>
					<Button
						href="{resolve(routes.settingsStorage)}#default-photo-source"
						onclick={handleClose}
					>
						Choose a photo source
					</Button>
				</Dialog.Footer>
			</div>
		{:else}
			<Tabs.Root bind:value={activeTab}>
				<Tabs.List class="grid w-full grid-cols-2">
					<Tabs.Trigger value="upload" disabled={uploading}>
						<Upload class="mr-2 h-4 w-4" />
						Upload
					</Tabs.Trigger>
					<Tabs.Trigger value="camera" disabled={uploading || !hasCameraSupport}>
						<Camera class="mr-2 h-4 w-4" />
						Camera
					</Tabs.Trigger>
				</Tabs.List>

				<Tabs.Content value="upload" class="space-y-3 pt-3">
					<UploadTab
						bind:this={uploadTabRef}
						{acceptedTypes}
						{maxFileSize}
						{multiple}
						{uploading}
						{uploadIndex}
						{uploadTotal}
						{uploadErrors}
						{deferred}
						onFilesReady={handleFilesReady}
						onClose={handleClose}
					/>
				</Tabs.Content>

				<Tabs.Content value="camera" class="space-y-3 pt-3">
					{#if activeTab === 'camera'}
						<CameraTab
							bind:this={cameraTabRef}
							{uploadErrors}
							{deferred}
							onUploadCapture={handleUploadCapture}
							onClose={handleClose}
						/>
					{/if}
				</Tabs.Content>
			</Tabs.Root>
		{/if}
	</Dialog.Content>
</Dialog.Root>
