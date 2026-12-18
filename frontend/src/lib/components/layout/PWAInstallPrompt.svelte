<script lang="ts">
	import { onMount } from 'svelte';
	import { promptInstall } from '#lib/utils/pwa.ts';
	import {
		closeInvite,
		recordInviteAccepted,
		recordInviteShown,
		snoozeInvite,
		type InviteKind
	} from '#lib/utils/pwa-invite.ts';
	import { X, LoaderCircle, Share, SquarePlus } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import * as Card from '#lib/components/ui/card/index.ts';

	let { kind, onclose }: { kind: InviteKind; onclose: () => void } = $props();

	let installing = $state(false);
	let root = $state<HTMLElement | null>(null);

	onMount(() => recordInviteShown());

	function leave(record: () => void) {
		record();
		if (root?.contains(document.activeElement)) document.getElementById('main')?.focus();
		onclose();
	}

	const notNow = () => leave(snoozeInvite);
	const close = () => leave(closeInvite);

	async function handleInstall() {
		installing = true;
		const accepted = await promptInstall();
		installing = false;
		if (accepted) leave(recordInviteAccepted);
	}

	function onKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape') close();
	}
</script>

<div
	bind:this={root}
	onkeydown={onKeydown}
	role="dialog"
	aria-modal="false"
	aria-labelledby="pwa-invite-title"
	tabindex="-1"
	class="fixed outline-none inset-x-4 bottom-[calc(6.5rem+env(safe-area-inset-bottom))] z-50 lg:bottom-4 md:left-auto md:w-96"
	data-testid="pwa-invite"
>
	<Card.Root class="py-0 shadow-[var(--shadow-pop)]">
		<Card.Content class="p-4">
			<div class="flex items-start gap-3">
				<img src="/pwa-64x64.png" alt="" width="44" height="44" class="shrink-0 rounded-[22%]" />
				<div class="min-w-0 flex-1">
					<h2 id="pwa-invite-title" class="font-semibold">Install VROOM</h2>
					<p class="text-sm text-muted-foreground">
						Opens full screen, works offline and starts faster.
					</p>
				</div>
				<Button
					variant="ghost"
					size="icon"
					class="-mr-2 -mt-2 shrink-0"
					aria-label="Close"
					onclick={close}
				>
					<X class="h-4 w-4" aria-hidden="true" />
				</Button>
			</div>

			{#if kind === 'ios-safari'}
				<ol class="mt-3 space-y-2 text-sm" data-testid="pwa-invite-ios-steps">
					<li class="flex items-center gap-2">
						<span
							class="grid size-6 shrink-0 place-items-center rounded-full bg-sunk text-xs font-semibold"
						>
							1
						</span>
						<span>
							Tap <Share class="inline h-4 w-4 align-text-bottom text-primary" aria-hidden="true" />
							<span class="font-medium">Share</span> in Safari's toolbar.
						</span>
					</li>
					<li class="flex items-center gap-2">
						<span
							class="grid size-6 shrink-0 place-items-center rounded-full bg-sunk text-xs font-semibold"
						>
							2
						</span>
						<span>
							Choose <SquarePlus
								class="inline h-4 w-4 align-text-bottom text-primary"
								aria-hidden="true"
							/>
							<span class="font-medium">Add to Home Screen</span>, then
							<span class="font-medium">Add</span>.
						</span>
					</li>
				</ol>
			{:else if kind === 'ios-other'}
				<p class="mt-3 text-sm">
					Open VROOM in <span class="font-medium">Safari</span>, then tap
					<span class="font-medium">Share</span> →
					<span class="font-medium">Add to Home Screen</span>.
				</p>
			{/if}

			<div class="mt-4 flex gap-2">
				{#if kind === 'prompt'}
					<Button onclick={handleInstall} disabled={installing} class="flex-1">
						{#if installing}
							<LoaderCircle class="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
							Installing…
						{:else}
							Install
						{/if}
					</Button>
				{/if}
				<Button
					variant={kind === 'prompt' ? 'ghost' : 'secondary'}
					class={kind === 'prompt' ? '' : 'flex-1'}
					onclick={notNow}
				>
					Not now
				</Button>
			</div>
		</Card.Content>
	</Card.Root>
</div>
