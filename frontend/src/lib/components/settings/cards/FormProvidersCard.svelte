<script lang="ts">
	import { onMount } from 'svelte';
	import { focusFirstButton } from '#lib/utils/focus.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { Bot, MapPinned, Sparkles, Plus, LoaderCircle, Pencil, Trash } from '@lucide/svelte';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import HowItWorks from '#lib/components/common/how-it-works.svelte';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import {
		Card,
		CardAction,
		CardContent,
		CardDescription,
		CardHeader,
		CardTitle
	} from '#lib/components/ui/card/index.ts';
	import { providerApi } from '#lib/services/provider-api.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import ProviderHealth from '#lib/components/settings/ProviderHealth.svelte';
	import ProviderStatusBadge from '#lib/components/settings/ProviderStatusBadge.svelte';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { oldestFirst } from '#lib/utils/provider-order.ts';
	import {
		providerCatalog,
		type FORM_KIND_DOMAINS,
		type FormCapability,
		type FormDomain
	} from '#lib/stores/provider-catalog.svelte.ts';
	import type { UserProviderInfo } from '#lib/types/index.ts';

	let { domain }: { domain: FormDomain } = $props();

	const COPY = {
		vlm: {
			icon: Sparkles,
			title: 'Receipt scanning',
			description:
				'The built-in text reader reads receipts on your VROOM server, with no AI model and no key. For harder receipts, connect a vision-AI provider with your own key: your receipt is then sent only to the provider you choose. For maximum privacy, self-host with Ollama.',
			noun: 'receipt-scanning provider',
			addLabel: 'Add AI provider',
			summary: 'Scan receipts into expense drafts, built in or with your own AI key.',
			dialogNote:
				'The API key is stored encrypted and never shown again. Your receipt image is sent only to this provider when you scan.',
			namePlaceholder: 'My receipt parser',
			feature: 'Receipt scanning',
			useFor: 'receipt scanning',
			useForTitle: 'receipt scanning',
			loadError: "Couldn't load your receipt-scanning providers",
			capability: 'ai.vision',
			anchor: 'receipt-scanning'
		},
		llm: {
			icon: Bot,
			title: 'Assistant',
			description:
				'Connect a chat-AI provider to ask questions about your vehicles and costs. Bring your own key — your questions are sent only to the provider you choose. The assistant is read-only and can never change your data. For maximum privacy, self-host with Ollama.',
			noun: 'assistant provider',
			addLabel: 'Add AI provider',
			summary: 'Ask an AI about your vehicles and costs with your own key.',
			dialogNote:
				'The API key is stored encrypted and never shown again. Your questions are sent only to this provider when you chat.',
			namePlaceholder: 'My assistant',
			feature: 'The assistant',
			useFor: 'the assistant',
			useForTitle: 'the assistant',
			loadError: "Couldn't load your assistant providers",
			capability: 'ai.llm',
			anchor: 'assistant-providers'
		},
		geo: {
			icon: MapPinned,
			title: 'Place finder',
			description:
				'A place finder suggests names for the points you pin, like the fuel station you stopped at. Whenever an entry you are adding or editing has a pinned point, it gets that point rounded to about 11 m (or coarser, at your precision) and your language. Nothing else is sent, and nothing at all while location tags are off. Nominatim and Photon use OpenStreetMap data; run your own server to keep lookups private.',
			noun: 'place finder',
			addLabel: 'Add place finder',
			summary: 'Suggest names for places you pin.',
			dialogNote:
				'Only a rounded map point and your language are sent, and only while an entry you are adding or editing has a pinned location.',
			namePlaceholder: 'My place finder',
			feature: 'Place names',
			useFor: 'place names',
			useForTitle: 'place names',
			emptyHint: 'Add one to see names for places you pin.',
			loadError: "Couldn't load your place finders",
			capability: 'geo',
			anchor: 'place-finder'
		}
	} as const satisfies {
		[C in FormCapability as (typeof FORM_KIND_DOMAINS)[C]]: { capability: C } & Record<
			string,
			unknown
		>;
	};

	let copy = $derived(COPY[domain]);
	let providerTypes = $derived(
		providerCatalog.models(copy.capability).filter(t => t.scope !== 'builtin')
	);
	let builtins = $derived(
		providerCatalog.models(copy.capability).filter(t => t.scope === 'builtin')
	);
	const builtinId = (entry: { id: string }) => `builtin:${entry.id}`;
	let Icon = $derived(copy.icon);

	let providers = $state<UserProviderInfo[]>([]);
	let savedDefaultId = $state<string | null>(null);
	let defaultsUnknown = $state(false);
	let savingDefaultId = $state<string | null>(null);
	let isLoading = $state(true);
	let error = $state<string | null>(null);
	let content = $state<HTMLElement | null>(null);

	const providerDialog = lazyChunk(
		() => import('./FormProviderDialog.svelte'),
		"Couldn't open the provider form"
	);
	const confirmDialog = lazyChunk(
		() => import('#lib/components/common/ConfirmDialog.svelte'),
		"Couldn't open the delete confirmation"
	);
	let dialogRequest = $state<{ provider: UserProviderInfo | null } | null>(null);
	let confirmLoaded = $state(false);
	let deleteConfirmOpen = $state(false);
	let deletingProvider = $state<UserProviderInfo | null>(null);
	let deletingProviderLosesKey = $derived(
		deletingProvider !== null &&
			(providerTypes.find(t => t.id === deletingProvider?.providerType)?.secrets.length ?? 1) > 0
	);

	let usable = $derived(providers.filter(p => p.status !== 'disabled'));
	let choiceCount = $derived(usable.length + builtins.length);
	let defaultId = $derived(
		builtins.map(builtinId).find(id => id === savedDefaultId) ??
			usable.find(p => p.id === savedDefaultId)?.id ??
			[...usable].sort(oldestFirst)[0]?.id ??
			(builtins[0] ? builtinId(builtins[0]) : null)
	);

	async function useAsDefault(p: { id: string; displayName: string }, trigger: HTMLElement) {
		if (savingDefaultId) return;
		savingDefaultId = p.id;
		const row = trigger.closest<HTMLElement>('[data-choice-row]');
		try {
			await settingsStore.update({ providerDefaults: { [copy.capability]: p.id } });
			savedDefaultId = p.id;
			defaultsUnknown = false;
			const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
			row?.scrollIntoView?.({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
			appStore.showSuccess(`${copy.feature} now uses ${p.displayName}.`);
		} catch (e) {
			appStore.showError(`Couldn't change the provider. ${userFacingErrorMessage(e)}`);
		} finally {
			savingDefaultId = null;
		}
	}

	function replaceProvider(updated: UserProviderInfo) {
		providers = providers.map(p => (p.id === updated.id ? updated : p));
	}

	async function loadData() {
		isLoading = true;
		try {
			const [list, , settings] = await Promise.all([
				providerApi.getProviders(domain),
				providerCatalog.ensureLoaded(),
				settingsStore.ensureLoaded().catch(() => null)
			]);
			providers = list;
			defaultsUnknown = settings === null;
			savedDefaultId = settings?.providerDefaults?.[copy.capability] ?? null;
			error = null;
		} catch (e) {
			error = userFacingErrorMessage(e);
		} finally {
			isLoading = false;
		}
	}

	onMount(loadData);

	function openDialog(provider: UserProviderInfo | null) {
		providerDialog.open(() => {
			dialogRequest = { provider };
		});
	}

	const prefetchDialog = () => void providerDialog.promise;
	const prefetchConfirm = () => void confirmDialog.promise;
	const openCreate = () => openDialog(null);
	const openEdit = (p: UserProviderInfo) => openDialog(p);

	function confirmDelete(p: UserProviderInfo) {
		confirmDialog.open(() => {
			confirmLoaded = true;
			deletingProvider = p;
			deleteConfirmOpen = true;
		});
	}

	async function handleDelete() {
		const p = deletingProvider;
		if (!p) return;
		try {
			await providerApi.deleteProvider(p.id);
			appStore.showSuccess(`${p.displayName} removed`);
		} catch (error) {
			appStore.showError(`Couldn't delete the provider. ${userFacingErrorMessage(error)}`);
			throw error;
		}
		await loadData();
	}

	function hostOf(url: string): string {
		try {
			return new URL(url).host;
		} catch {
			return url;
		}
	}

	function labelFor(typeId: string): string {
		return providerTypes.find(t => t.id === typeId)?.label ?? typeId;
	}
</script>

{#snippet defaultControl(provider: { id: string; displayName: string })}
	{#if defaultsUnknown}
		<p class="text-xs text-muted-foreground">Couldn't load which provider {copy.useFor} uses.</p>
	{:else if provider.id === defaultId}
		<p class="text-xs text-muted-foreground">Used for {copy.useFor}</p>
	{:else}
		<Button
			variant="outline"
			aria-disabled={savingDefaultId !== null}
			onclick={event => useAsDefault(provider, event.currentTarget)}
		>
			{#if savingDefaultId === provider.id}
				<LoaderCircle class="animate-spin" aria-hidden="true" />
			{/if}
			Use for {copy.useForTitle}
		</Button>
	{/if}
{/snippet}

<Card
	variant="section"
	id={copy.anchor}
	tabindex={-1}
	role="region"
	aria-labelledby="{copy.anchor}-title"
	class="outline-none"
	bind:ref={content}
>
	<CardHeader class="max-sm:flex max-sm:flex-col max-sm:items-stretch">
		<CardTitle level={2} id="{copy.anchor}-title" class="text-base">{copy.title}</CardTitle>
		<CardAction class="max-sm:order-2 max-sm:mt-1 max-sm:self-start">
			<Button
				variant="outline"
				onclick={openCreate}
				onpointerenter={prefetchDialog}
				onfocus={prefetchDialog}
				data-testid="{domain}-add-provider"
			>
				<Plus aria-hidden="true" />
				{copy.addLabel}
			</Button>
		</CardAction>
		<CardDescription>{copy.summary}</CardDescription>
		<HowItWorks class="max-sm:order-3">
			<p class="text-sm text-muted-foreground">{copy.description}</p>
		</HowItWorks>
	</CardHeader>
	<CardContent>
		{#if isLoading}
			<div class="flex items-center justify-center py-8" role="status">
				<LoaderCircle class="h-8 w-8 animate-spin text-muted-foreground" aria-hidden="true" />
				<span class="sr-only">Loading your {copy.noun}s</span>
			</div>
		{:else if error}
			<LoadErrorCard
				compact
				data-testid="{domain}-provider-error"
				title={copy.loadError}
				message={error}
				onRetry={loadData}
				onRecovered={() => focusFirstButton(content)}
			/>
		{:else if providers.length === 0 && builtins.length === 0}
			<EmptyState level={3}>
				{#snippet icon()}<div class="mb-4 rounded-full bg-muted p-4">
						<Icon class="h-8 w-8 text-muted-foreground" aria-hidden="true" />
					</div>{/snippet}
				{#snippet title()}No {copy.noun} yet{/snippet}
				{#snippet description()}{'emptyHint' in copy
						? copy.emptyHint
						: `Add one with your own key to use ${copy.useFor}.`}{/snippet}
			</EmptyState>
		{:else}
			<div class="divide-y">
				{#each builtins as entry (entry.id)}
					{@const id = builtinId(entry)}
					<div
						class="scroll-mb-20 space-y-3 py-3 first:pt-0 lg:scroll-mb-44 short:scroll-mb-44"
						data-choice-row
						data-testid="{domain}-builtin-row"
					>
						<div class="flex min-w-0 items-center gap-3">
							<div
								class="flex size-11 shrink-0 items-center justify-center rounded-(--r-md) border border-border bg-sunk"
								aria-hidden="true"
							>
								<Icon class="size-5 text-foreground" />
							</div>
							<div class="min-w-0">
								<div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
									<p class="font-medium">{entry.label}</p>
									<Badge variant="outline" class="shrink-0 text-muted-foreground">Built in</Badge>
								</div>
								<p class="text-sm text-muted-foreground">{entry.description}</p>
							</div>
						</div>
						{#if choiceCount > 1}
							<div class="sm:pl-14">
								{@render defaultControl({ id, displayName: entry.label })}
							</div>
						{/if}
					</div>
				{/each}
				{#each providers as provider (provider.id)}
					<div
						class="scroll-mb-20 space-y-3 py-3 first:pt-0 lg:scroll-mb-44 short:scroll-mb-44"
						data-choice-row
						data-testid="{domain}-provider-row"
					>
						<div class="flex items-center justify-between gap-2">
							<div class="flex min-w-0 items-center gap-3">
								<div
									class="flex size-11 shrink-0 items-center justify-center rounded-(--r-md) border border-border bg-sunk"
									aria-hidden="true"
								>
									<Icon class="size-5 text-foreground" />
								</div>
								<div class="min-w-0">
									<div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
										<p class="font-medium wrap-break-word">{provider.displayName}</p>
										<ProviderStatusBadge
											status={provider.status}
											lastCheckedAt={provider.lastCheckedAt}
											lastErrorCode={provider.lastErrorCode}
										/>
									</div>
									<p class="text-sm wrap-break-word text-muted-foreground">
										{labelFor(provider.providerType)}
										{#if typeof provider.config['model'] === 'string'}
											· {provider.config['model']}
										{/if}
										{#if domain === 'geo' && typeof provider.config['baseUrl'] === 'string'}
											<span class="block truncate">{hostOf(provider.config['baseUrl'])}</span>
										{/if}
									</p>
								</div>
							</div>
							<div class="flex shrink-0 items-center gap-2">
								<Button
									variant="ghost"
									size="icon"
									class="size-10"
									aria-label="Edit {provider.displayName}"
									onclick={() => openEdit(provider)}
									onpointerenter={prefetchDialog}
									onfocus={prefetchDialog}
								>
									<Pencil class="h-4 w-4" aria-hidden="true" />
								</Button>
								<Button
									variant="ghost"
									size="icon"
									class="size-10"
									aria-label="Delete {provider.displayName}"
									onclick={() => confirmDelete(provider)}
									onpointerenter={prefetchConfirm}
									onfocus={prefetchConfirm}
								>
									<Trash class="h-4 w-4 text-destructive" aria-hidden="true" />
								</Button>
							</div>
						</div>
						<div class="space-y-3 sm:pl-14">
							{#if choiceCount > 1 && provider.status !== 'disabled'}
								{@render defaultControl(provider)}
							{/if}
							<ProviderHealth {provider} onFix={openEdit} onUpdated={replaceProvider} />
						</div>
					</div>
				{/each}
			</div>
		{/if}
	</CardContent>
</Card>

{#if dialogRequest}
	{#await providerDialog.promise then { default: FormProviderDialog }}
		<FormProviderDialog
			request={dialogRequest}
			{domain}
			noun={copy.noun}
			note={copy.dialogNote}
			namePlaceholder={copy.namePlaceholder}
			{providerTypes}
			onSaved={loadData}
		/>
	{:catch}{/await}
{/if}

{#if confirmLoaded}
	{#await confirmDialog.promise then { default: ConfirmDialog }}
		<ConfirmDialog
			bind:open={deleteConfirmOpen}
			title="Delete {copy.noun}?"
			description={deletingProvider
				? `"${deletingProvider.displayName}"${deletingProviderLosesKey ? ' and its saved API key' : ''} will be permanently deleted. ${copy.feature} stops using it. This cannot be undone.`
				: ''}
			onConfirm={handleDelete}
		/>
	{:catch}{/await}
{/if}
