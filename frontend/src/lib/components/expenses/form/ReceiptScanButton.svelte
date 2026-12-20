<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { ScanText, LoaderCircle } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { vlmApi, type ReceiptDraft } from '#lib/services/vlm-api.ts';
	import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { readFlag, setFlag } from '#lib/utils/local-flag.ts';

	interface Props {
		onDraft: (_draft: ReceiptDraft, _image: File) => void;
	}
	let { onDraft }: Props = $props();

	const DISCLOSURE_KEY = 'vroom.vlm.receipt-scan-disclosed';

	let fileInput = $state<HTMLInputElement | null>(null);
	let isScanning = $state(false);
	let errorMessage = $state<string | null>(null);
	let showDisclosure = $state(false);
	let disclosureLoaded = $state(false);
	const disclosure = lazyChunk(
		() => import('./ReceiptScanDisclosure.svelte'),
		m.expf_scan_open_failed()
	);
	const prefetchDisclosure = () => {
		if (!readFlag(DISCLOSURE_KEY)) void disclosure.promise;
	};
	let pendingFile = $state<File | null>(null);

	function onScanClick() {
		errorMessage = null;
		if (!readFlag(DISCLOSURE_KEY)) {
			disclosure.open(() => {
				disclosureLoaded = true;
				showDisclosure = true;
			});
			return;
		}
		fileInput?.click();
	}

	function acknowledgeDisclosure() {
		setFlag(DISCLOSURE_KEY);
		showDisclosure = false;
		fileInput?.click();
	}

	async function onFileChange(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		// Browsers skip the change event when the same file is picked again unless the value is cleared.
		input.value = '';
		if (!file) return;
		pendingFile = file;
		await runScan(file);
	}

	async function runScan(file: File) {
		isScanning = true;
		errorMessage = null;
		try {
			const draft = await vlmApi.parseReceipt(file);
			onDraft(draft, file);
		} catch (err) {
			if (err instanceof ApiError && err.code === 'NO_PROVIDER') {
				errorMessage = m.expf_scan_no_provider();
			} else if (
				err instanceof ApiError &&
				err.code !== 'API_ERROR' &&
				[413, 422, 429, 502, 503].includes(err.statusCode ?? 0)
			) {
				errorMessage = m.expf_scan_or_manual({ reason: err.message });
			} else if (err instanceof ApiError && err.statusCode === 502) {
				errorMessage = m.expf_scan_unreachable();
			} else {
				errorMessage = m.expf_scan_failed({ reason: userFacingErrorMessage(err) });
			}
		} finally {
			isScanning = false;
		}
	}

	function retry() {
		if (pendingFile) runScan(pendingFile);
	}
</script>

<div class="contents">
	<input
		bind:this={fileInput}
		type="file"
		accept="image/jpeg,image/png,image/webp"
		capture="environment"
		class="hidden"
		onchange={onFileChange}
		data-testid="receipt-scan-input"
	/>

	<Button
		type="button"
		variant="ghost"
		class="h-10 rounded-full px-3"
		onclick={onScanClick}
		onpointerenter={prefetchDisclosure}
		onfocus={prefetchDisclosure}
		disabled={isScanning}
		data-testid="receipt-scan-button"
	>
		{#if isScanning}
			<LoaderCircle class="h-4 w-4 animate-spin" />
			<span>
				{m.expf_scan_reading()}<span class="max-sm:sr-only">&nbsp;{m.expf_scan_object()}</span>…
			</span>
		{:else}
			<ScanText class="h-4 w-4" />
			<span>{m.expf_scan()}<span class="max-sm:sr-only">&nbsp;{m.expf_scan_object()}</span></span>
		{/if}
	</Button>

	{#if errorMessage}
		<div
			class="flex basis-full flex-col gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
			data-testid="receipt-scan-error"
		>
			<p class="text-destructive">{errorMessage}</p>
			{#if pendingFile}
				<button
					type="button"
					class="inline-flex min-h-10 items-center self-start text-xs underline hover:text-foreground sm:min-h-0"
					onclick={retry}
				>
					{m.expf_try_again()}
				</button>
			{/if}
		</div>
	{/if}
</div>

{#if disclosureLoaded}
	{#await disclosure.promise then { default: ReceiptScanDisclosure }}
		<ReceiptScanDisclosure bind:open={showDisclosure} onContinue={acknowledgeDisclosure} />
	{:catch}{/await}
{/if}
