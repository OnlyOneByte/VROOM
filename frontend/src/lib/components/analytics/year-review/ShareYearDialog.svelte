<script lang="ts">
	import { untrack } from 'svelte';
	import { Download, LoaderCircle, Share2 } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Switch } from '#lib/components/ui/switch/index.ts';
	import { themeStore } from '#lib/stores/theme.svelte.ts';
	import { resolveThemeDefinition } from '#lib/theme/resolve-theme.ts';
	import {
		buildShareCard,
		DEFAULT_SHARE_OPTIONS,
		renderShareCard,
		shareCardColors,
		shareCardText,
		type ShareOptions,
		type YearShareInput
	} from './share-card';

	interface Props {
		open: boolean;
		input: YearShareInput;
	}

	let { open = $bindable(), input }: Props = $props();

	let options = $state<ShareOptions>({ ...DEFAULT_SHARE_OPTIONS });
	let card = $state<{ url: string; file: File; alt: string } | null>(null);
	let drawing = $state(false);
	let failed = $state(false);
	let attempt = 0;

	let fileName = $derived(`vroom-${input.year}-in-review.png`);
	let canShareFiles = $derived(
		!!card &&
			typeof navigator !== 'undefined' &&
			typeof navigator.canShare === 'function' &&
			navigator.canShare({ files: [card.file] })
	);

	function release() {
		if (card) URL.revokeObjectURL(card.url);
		card = null;
	}

	async function draw(current: ShareOptions) {
		const run = ++attempt;
		drawing = true;
		failed = false;
		try {
			const dark = document.documentElement.classList.contains('dark');
			const tokens = resolveThemeDefinition(themeStore.themeId)[dark ? 'dark' : 'light'];
			const { blob, drawn } = await renderShareCard(
				buildShareCard(input, current),
				shareCardColors(tokens)
			);
			if (run !== attempt) return;
			release();
			card = {
				url: URL.createObjectURL(blob),
				file: new File([blob], fileName, { type: 'image/png' }),
				alt: shareCardText(drawn)
			};
		} catch {
			if (run === attempt) failed = true;
		} finally {
			if (run === attempt) drawing = false;
		}
	}

	$effect(() => {
		const current = { ...options };
		if (!open) {
			untrack(release);
			return;
		}
		untrack(() => draw(current));
	});

	async function share() {
		if (!card) return;
		try {
			await navigator.share({ files: [card.file], title: `${input.year} in review` });
		} catch {
			return;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="max-w-lg">
		<Dialog.Header>
			<Dialog.Title>Share {input.year}</Dialog.Title>
			<Dialog.Description>
				An image of your year, made on this device. Nothing is sent anywhere unless you save or
				share it.
			</Dialog.Description>
		</Dialog.Header>

		<div class="grid place-items-center rounded-(--r-md) bg-sunk p-3" aria-live="polite">
			{#if card}
				<img
					src={card.url}
					alt={card.alt}
					class="aspect-[4/5] w-full max-w-72 rounded-(--r-sm) shadow-sm"
					class:opacity-60={drawing}
					data-testid="share-card-preview"
				/>
			{:else if failed}
				<div class="space-y-3 py-10 text-center" role="alert">
					<p class="text-sm">Couldn't make the image. Check your connection and try again.</p>
					<Button variant="outline" onclick={() => draw({ ...options })}>Try again</Button>
				</div>
			{:else}
				<div class="grid aspect-[4/5] w-full max-w-72 place-items-center">
					<LoaderCircle class="size-6 animate-spin text-muted-foreground" aria-hidden="true" />
					<span class="sr-only">Making the image</span>
				</div>
			{/if}
		</div>

		<div class="divide-y">
			<div class="flex items-center justify-between gap-4 py-3">
				<div class="min-w-0">
					<Label for="share-amounts" class="font-medium">Show amounts</Label>
					<p class="text-sm text-muted-foreground">Off shows shares of spend instead.</p>
				</div>
				<Switch
					id="share-amounts"
					checked={options.showAmounts}
					onCheckedChange={checked => (options = { ...options, showAmounts: checked })}
				/>
			</div>
			<div class="flex items-center justify-between gap-4 py-3">
				<div class="min-w-0">
					<Label for="share-car-names" class="font-medium">Show car names</Label>
					<p class="text-sm text-muted-foreground">Off says how many cars instead.</p>
				</div>
				<Switch
					id="share-car-names"
					checked={options.showCarNames}
					onCheckedChange={checked => (options = { ...options, showCarNames: checked })}
				/>
			</div>
		</div>

		<Dialog.Footer class="flex gap-2">
			{#if canShareFiles}
				<Button variant="outline" onclick={share} disabled={!card || drawing}>
					<Share2 aria-hidden="true" />
					Share…
				</Button>
			{/if}
			{#if card && !drawing}
				<Button href={card.url} download={fileName}>
					<Download aria-hidden="true" />
					Download
				</Button>
			{:else}
				<Button disabled>
					<Download aria-hidden="true" />
					Download
				</Button>
			{/if}
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
