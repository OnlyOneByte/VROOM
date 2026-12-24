<script lang="ts">
	import { tick } from 'svelte';
	import { CircleAlert, LoaderCircle } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { focusFirstButton, focusLeftOn, focusMainHeading } from '#lib/utils/focus.ts';
	import { CHUNK_RELOAD_HINT, lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { loadErrorScope } from './load-error-scope.ts';
	import { m } from '#lib/paraglide/messages.js';

	interface Props {
		title: string;
		message: string;
		onRetry: () => unknown;
		compact?: boolean;
		wholeTab?: boolean;
		onRecovered?: (_recovered: Element[]) => void;
		alertId?: string;
		'data-testid'?: string;
	}

	let {
		title,
		message,
		onRetry,
		compact = false,
		wholeTab = false,
		onRecovered,
		alertId,
		'data-testid': testId
	}: Props = $props();

	let card = $state<HTMLDivElement | null>(null);
	let isRetrying = $state(false);
	let failures = $state(0);
	const messageId = $props.id();
	const offersReload = $derived(message === CHUNK_RELOAD_HINT);
	let confirmingReload = $state(false);
	const reloadConfirm = lazyChunk(
		() => import('./ConfirmDialog.svelte'),
		m.common_reload_page_confirm_failed()
	);
	let ReloadConfirm = $state<typeof import('./ConfirmDialog.svelte').default | null>(null);
	$effect(() => {
		if (offersReload) void reloadConfirm.promise;
	});

	function askToReload() {
		reloadConfirm.open(module => {
			ReloadConfirm = module.default;
			confirmingReload = true;
		});
	}

	const scope = loadErrorScope();
	$effect(() => {
		if (!wholeTab) return;
		scope?.add();
		return () => scope?.remove();
	});

	function recoveredBetween(preceding: Node[], following: Node[], container: Element | null) {
		if (!container?.isConnected) return [];
		const start = preceding.find(node => node.isConnected) ?? null;
		if (!start && preceding.length > 0) return [];
		const end = following.find(node => node.isConnected) ?? null;
		const recovered: Element[] = [];
		let node = start ? start.nextSibling : container.firstChild;
		for (; node && node !== end; node = node.nextSibling) {
			if (node instanceof Element) recovered.push(node);
		}
		return recovered;
	}

	async function retry() {
		if (isRetrying) return;
		const origin = document.activeElement;
		const container = card?.parentElement ?? null;
		const dialog = card?.closest<HTMLElement>('[role="dialog"]') ?? null;
		const following: Node[] = [];
		for (let node = card?.nextSibling; node; node = node.nextSibling) following.push(node);
		const preceding: Node[] = [];
		for (let node = card?.previousSibling; node; node = node.previousSibling) preceding.push(node);
		isRetrying = true;
		try {
			await onRetry();
		} finally {
			isRetrying = false;
		}
		await tick();
		if (card?.isConnected) {
			failures += 1;
			return;
		}
		if (!focusLeftOn(origin)) return;
		const scope = container?.isConnected ? container : (dialog ?? document.querySelector('main'));
		const retryAgain = scope?.querySelector<HTMLElement>('[data-slot="load-error-card"] button');
		if (retryAgain) retryAgain.focus();
		else if (onRecovered) onRecovered(recoveredBetween(preceding, following, container));
		else if (dialog) focusFirstButton(dialog);
		else focusMainHeading();
	}
</script>

<div
	bind:this={card}
	class="rounded-lg border bg-card {compact ? 'p-4' : 'p-6'}"
	data-slot="load-error-card"
	data-testid={testId}
>
	<div role="alert" id={alertId}>
		{#key failures}
			<div class="flex items-center text-destructive {compact ? 'mb-2 gap-2' : 'mb-4 gap-3'}">
				<CircleAlert class="h-5 w-5" />
				<p class="font-medium">{title}</p>
			</div>
			<p id={messageId} class="text-sm text-muted-foreground {compact ? 'mb-3' : 'mb-4'}">
				{message}
			</p>
		{/key}
	</div>
	<div class="flex flex-wrap gap-3">
		<Button size="lg" onclick={retry} aria-disabled={isRetrying}>
			{#if isRetrying}
				<LoaderCircle class="mr-2 h-4 w-4 animate-spin" />
				{m.common_retrying()}
			{:else}
				{m.common_retry()}
			{/if}
		</Button>
		{#if offersReload}
			<Button size="lg" variant="outline" onclick={askToReload} aria-describedby={messageId}>
				{m.common_reload_page()}
			</Button>
			{#if ReloadConfirm}
				<ReloadConfirm
					bind:open={confirmingReload}
					title={m.common_reload_page_confirm_title()}
					description={m.common_reload_page_confirm_description()}
					confirmLabel={m.common_reload_page()}
					onConfirm={() => location.reload()}
				/>
			{/if}
		{/if}
	</div>
</div>
