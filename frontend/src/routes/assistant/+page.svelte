<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { resolve } from '$app/paths';
	import { keepDraftOnBack } from '#lib/utils/back-draft.svelte.ts';
	import { Bot, Send, LoaderCircle, TriangleAlert } from '@lucide/svelte';
	import { routes } from '#lib/routes.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Textarea } from '#lib/components/ui/textarea/index.ts';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { focusMainHeading } from '#lib/utils/focus.ts';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import FormLayout from '#lib/components/common/form-layout.svelte';
	import { providerApi } from '#lib/services/provider-api.ts';
	import { settingsApi } from '#lib/services/settings-api.ts';
	import {
		assistantApi,
		type AssistantTurn,
		type ServerAiStatus
	} from '#lib/services/assistant-api.ts';
	import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { oldestFirst } from '#lib/utils/provider-order.ts';
	import { readFlag, setFlag } from '#lib/utils/local-flag.ts';

	const DISCLOSURE_KEY = 'vroom.llm.assistant-disclosed';
	const MAX_HISTORY_TURNS = 12;
	const MAX_MESSAGE_CHARS = 2000;

	interface ChatMessage {
		role: 'user' | 'assistant';
		content: string;
		toolsUsed?: string[];
	}

	let isLoading = $state(true);
	let loadError = $state<string | null>(null);
	let hasProvider = $state(false);
	let providerName = $state<string | null>(null);
	let serverAi = $state<ServerAiStatus | null>(null);
	let limitReached = $state(false);
	const requestsLeft = $derived(serverAi ? Math.max(0, serverAi.monthlyCap - serverAi.used) : 0);

	let messages = $state<ChatMessage[]>([]);
	let input = $state('');
	keepDraftOnBack({
		id: 'assistant-message',
		capture: () => input,
		restore: typed => (input = typed),
		saving: () => false
	});
	let isSending = $state(false);
	let sendError = $state<string | null>(null);
	let scrollEl = $state<HTMLDivElement | null>(null);
	let inputEl = $state<HTMLTextAreaElement | null>(null);

	let showDisclosure = $state(false);
	let disclosureLoaded = $state(false);
	const disclosureDialog = lazyChunk(
		() => import('./AssistantDisclosure.svelte'),
		"Couldn't open the privacy notice"
	);

	async function loadProviders() {
		isLoading = true;
		try {
			const [providers, settings, server] = await Promise.all([
				providerApi.getProviders('llm'),
				settingsApi.getSettings().catch(() => null),
				assistantApi.serverAi().catch(() => null)
			]);
			const usable = providers.filter(p => p.status !== 'disabled').sort(oldestFirst);
			const savedId = settings?.providerDefaults?.['ai.llm'];
			serverAi = usable.length === 0 && server?.llm ? server : null;
			limitReached = !!serverAi && serverAi.used >= serverAi.monthlyCap;
			hasProvider = usable.length > 0 || !!serverAi;
			providerName = settings
				? ((usable.find(p => p.id === savedId) ?? usable[0])?.displayName ?? null)
				: null;
			loadError = null;
		} catch (e) {
			loadError = userFacingErrorMessage(e);
		} finally {
			isLoading = false;
		}
	}

	onMount(loadProviders);

	function acknowledgeDisclosure() {
		setFlag(DISCLOSURE_KEY);
		showDisclosure = false;
		void send();
	}

	async function scrollToBottom() {
		await tick();
		if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
	}

	function trimTurn(text: string): string {
		if (text.length <= MAX_MESSAGE_CHARS) return text;
		let end = MAX_MESSAGE_CHARS - 1;
		if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
		return `${text.slice(0, end)}…`;
	}

	function toHistory(turns: ChatMessage[]): AssistantTurn[] {
		return turns
			.slice(-MAX_HISTORY_TURNS)
			.map(m => ({ role: m.role, content: trimTurn(m.content) }));
	}

	async function send() {
		const text = input.trim();
		if (!text || isSending || limitReached) return;
		if (!readFlag(DISCLOSURE_KEY)) {
			disclosureDialog.open(() => {
				disclosureLoaded = true;
				showDisclosure = true;
			});
			return;
		}

		sendError = null;
		const history = toHistory(messages);
		messages = [...messages, { role: 'user', content: text }];
		input = '';
		isSending = true;
		await scrollToBottom();

		try {
			const reply = await assistantApi.sendMessage(text, history);
			messages = [
				...messages,
				{ role: 'assistant', content: reply.reply, toolsUsed: reply.toolsUsed }
			];
			if (serverAi) serverAi = { ...serverAi, used: serverAi.used + 1 };
		} catch (err) {
			sendError = errorMessageFor(err);
		} finally {
			isSending = false;
			await scrollToBottom();
		}
	}

	async function retry() {
		const last = messages[messages.length - 1];
		if (!last || last.role !== 'user' || isSending) return;
		sendError = null;
		const history = toHistory(messages.slice(0, -1));
		isSending = true;
		try {
			const reply = await assistantApi.sendMessage(last.content, history);
			messages = [
				...messages,
				{ role: 'assistant', content: reply.reply, toolsUsed: reply.toolsUsed }
			];
			if (serverAi) serverAi = { ...serverAi, used: serverAi.used + 1 };
		} catch (err) {
			sendError = errorMessageFor(err);
		} finally {
			isSending = false;
			await scrollToBottom();
		}
	}

	function errorMessageFor(err: unknown): string | null {
		if (err instanceof ApiError && err.code === 'NO_PROVIDER') {
			hasProvider = false;
			return null;
		}
		if (err instanceof ApiError && err.code === 'SERVER_AI_LIMIT') {
			limitReached = true;
			if (serverAi) serverAi = { ...serverAi, used: serverAi.monthlyCap };
			return null;
		}
		if (
			err instanceof ApiError &&
			err.code !== 'API_ERROR' &&
			[502, 503].includes(err.statusCode ?? 0)
		) {
			return err.message;
		}
		if (err instanceof ApiError && err.statusCode === 502) {
			return "The AI provider couldn't be reached. Check the key and model in Settings, then try again.";
		}
		return userFacingErrorMessage(err);
	}

	function onKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault();
			void send();
		}
	}
</script>

<svelte:head>
	<title>Assistant - VROOM Car Tracker</title>
	<meta name="description" content="Ask an AI assistant about your vehicles and costs" />
</svelte:head>

<FormLayout>
	<PageHeader
		variant="display"
		title="Assistant"
		description="Ask about your vehicles, costs, and reminders."
	/>

	{#if isLoading}
		<div class="flex flex-col gap-4" aria-hidden="true">
			<Skeleton class="h-5 w-48" />
			<Skeleton class="h-[40vh] w-full rounded-(--r-lg)" />
			<Skeleton class="h-10 w-full rounded-(--r-md)" />
		</div>
		<span class="sr-only" role="status">Loading the assistant</span>
	{:else if loadError}
		<LoadErrorCard
			title="Couldn't load the assistant"
			message={loadError}
			onRetry={loadProviders}
			onRecovered={() => (inputEl ? inputEl.focus() : focusMainHeading())}
		/>
	{:else if !hasProvider}
		<EmptyState>
			{#snippet icon()}<Bot class="h-12 w-12 text-muted-foreground mb-4" />{/snippet}
			{#snippet title()}No assistant provider connected{/snippet}
			{#snippet description()}
				Connect a chat-AI provider to ask questions about your vehicles and costs. Bring your own
				key — the assistant is read-only and can never change your data.
			{/snippet}
			{#snippet action()}
				<Button href="{resolve(routes.settingsAi)}#assistant-providers">
					Set up the assistant
				</Button>
			{/snippet}
		</EmptyState>
	{:else}
		<div class="flex flex-col gap-4" data-testid="assistant-chat">
			{#if serverAi}
				<p class="text-sm text-muted-foreground" data-testid="assistant-provider">
					Using <span class="font-medium text-foreground">this server's AI provider</span> ·
					{requestsLeft} of {serverAi.monthlyCap} requests left this month ·
					<a
						href="{resolve(routes.settingsAi)}#assistant-providers"
						class="underline underline-offset-2 hover:text-foreground rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						Add your own
					</a>
				</p>
			{:else if providerName}
				<p class="text-sm text-muted-foreground" data-testid="assistant-provider">
					Using <span class="font-medium text-foreground">{providerName}</span> ·
					<a
						href="{resolve(routes.settingsAi)}#assistant-providers"
						aria-label="Change the assistant provider"
						class="underline underline-offset-2 hover:text-foreground rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						Change
					</a>
				</p>
			{/if}
			<div
				bind:this={scrollEl}
				class="min-h-[40vh] max-h-[60vh] space-y-4 overflow-y-auto rounded-(--r-lg) border bg-surface p-4"
				data-testid="assistant-transcript"
			>
				{#if messages.length === 0}
					<div class="flex h-full flex-col items-center justify-center py-12 text-center">
						<div
							class="mb-3 grid size-14 place-items-center rounded-full bg-sunk text-muted-foreground"
							aria-hidden="true"
						>
							<Bot class="size-7" />
						</div>
						<p class="font-semibold">Ask me anything about your cars</p>
						<p class="mt-1 max-w-sm text-sm text-muted-foreground">
							Try “How much did I spend on fuel this year?” or “What is my loan balance?” I read
							your data to answer — I never change it.
						</p>
					</div>
				{:else}
					{#each messages as message, i (i)}
						<div
							class="flex gap-2 {message.role === 'user' ? 'justify-end' : 'justify-start'}"
							data-testid="assistant-message"
							data-role={message.role}
						>
							{#if message.role === 'assistant'}
								<div
									class="grid size-8 shrink-0 place-items-center rounded-full bg-sunk text-accent-ink"
									aria-hidden="true"
								>
									<Bot class="size-4" />
								</div>
							{/if}
							<div class="max-w-[80%] space-y-1">
								<span class="sr-only">{message.role === 'user' ? 'You:' : 'Assistant:'}</span>
								<div
									class="px-3.5 py-2.5 text-sm whitespace-pre-wrap wrap-break-word {message.role ===
									'user'
										? 'rounded-(--r-lg) rounded-br-(--r-sm) bg-foreground text-background'
										: 'rounded-(--r-lg) rounded-bl-(--r-sm) bg-sunk text-foreground'}"
								>
									{message.content}
								</div>
								{#if message.role === 'assistant' && message.toolsUsed && message.toolsUsed.length > 0}
									<div class="flex flex-wrap gap-1" data-testid="assistant-tools-used">
										<span class="sr-only">Looked at:</span>
										{#each message.toolsUsed as tool (tool)}
											<Badge variant="outline" class="font-normal">{tool}</Badge>
										{/each}
									</div>
								{/if}
							</div>
						</div>
					{/each}
				{/if}

				{#if isSending}
					<div class="flex justify-start gap-2" data-testid="assistant-pending">
						<div
							class="grid size-8 shrink-0 place-items-center rounded-full bg-sunk text-accent-ink"
							aria-hidden="true"
						>
							<Bot class="size-4" />
						</div>
						<div class="rounded-(--r-lg) rounded-bl-(--r-sm) bg-sunk px-3.5 py-2.5" role="status">
							<LoaderCircle class="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
							<span class="sr-only">The assistant is answering</span>
						</div>
					</div>
				{/if}
			</div>

			{#if limitReached && serverAi}
				<div
					class="flex flex-wrap items-center justify-between gap-3 rounded-(--r-md) bg-due-tint p-3"
					role="status"
					data-testid="assistant-limit"
				>
					<p class="min-w-60 flex-1 text-sm">
						You've used this month's {serverAi.monthlyCap} requests on this server's AI provider. Add
						your own AI provider to keep asking; requests on your own provider aren't capped.
					</p>
					<Button href="{resolve(routes.settingsAi)}#assistant-providers">
						Add your own provider
					</Button>
				</div>
			{:else if sendError}
				<div
					class="flex flex-wrap items-center justify-between gap-3 rounded-(--r-md) bg-due-tint p-3"
					role="alert"
					data-testid="assistant-error"
				>
					<p class="flex min-w-0 flex-1 items-start gap-2 text-sm">
						<TriangleAlert class="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
						{sendError}
					</p>
					<Button variant="outline" onclick={retry}>Retry</Button>
				</div>
			{/if}

			<div class="flex items-end gap-2">
				<Textarea
					bind:ref={inputEl}
					bind:value={input}
					placeholder="Ask about your vehicles and costs…"
					aria-label="Your question"
					rows={1}
					maxlength={MAX_MESSAGE_CHARS}
					class="min-h-10 resize-none py-1.5"
					disabled={isSending || limitReached}
					onkeydown={onKeydown}
					data-testid="assistant-input"
				/>
				<Button
					onclick={send}
					disabled={isSending || limitReached || input.trim().length === 0}
					size="icon"
					class="shrink-0"
					aria-label="Send message"
					data-testid="assistant-send"
				>
					{#if isSending}
						<LoaderCircle class="size-4 animate-spin" />
					{:else}
						<Send class="size-4" />
					{/if}
				</Button>
			</div>
		</div>
	{/if}
</FormLayout>

{#if disclosureLoaded}
	{#await disclosureDialog.promise then { default: AssistantDisclosure }}
		<AssistantDisclosure bind:open={showDisclosure} onContinue={acknowledgeDisclosure} />
	{:catch}{/await}
{/if}
