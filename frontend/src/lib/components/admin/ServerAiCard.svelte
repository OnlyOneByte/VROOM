<script lang="ts">
	import { onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { adminApi, type ServerAiChange, type ServerAiSettings } from '#lib/services/admin-api.ts';
	import { providerApi } from '#lib/services/provider-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import type { UserProviderInfo } from '#lib/types/index.ts';
	import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';
	import { formatNumber } from '#lib/utils/formatters.ts';

	interface Props {
		ai: ServerAiSettings;
		canChange: boolean;
		onChange: (_ai: ServerAiSettings) => void;
	}

	let { ai, canChange, onChange }: Props = $props();

	const NONE = 'none';
	const MAX_CAP = 100_000;

	let own = $state<{ llm: UserProviderInfo[]; vlm: UserProviderInfo[] } | null>(null);
	let llmDraft = $state<string | null>(null);
	let visionDraft = $state<string | null>(null);
	let capDraft = $state<string | null>(null);
	let saving = $state(false);

	const llmPick = $derived(llmDraft ?? ai.llmProviderId ?? NONE);
	const visionPick = $derived(visionDraft ?? ai.visionProviderId ?? NONE);
	const capText = $derived(capDraft ?? String(ai.monthlyCap));
	const cap = $derived(Number(capText));
	const capValid = $derived(Number.isInteger(cap) && cap >= 1 && cap <= MAX_CAP);

	const change = $derived.by(() => {
		const next: ServerAiChange = {};
		const llm = llmPick === NONE ? null : llmPick;
		const vision = visionPick === NONE ? null : visionPick;
		if (llm !== ai.llmProviderId) next.llmProviderId = llm;
		if (vision !== ai.visionProviderId) next.visionProviderId = vision;
		if (capValid && cap !== ai.monthlyCap) next.monthlyCap = cap;
		return next;
	});
	const changed = $derived(Object.keys(change).length > 0);

	onMount(async () => {
		if (!canChange || !ai.allowed) return;
		try {
			const [llm, vlm] = await Promise.all([
				providerApi.getProviders('llm'),
				providerApi.getProviders('vlm')
			]);
			const usable = (rows: UserProviderInfo[]) => rows.filter(row => row.status !== 'disabled');
			own = { llm: usable(llm), vlm: usable(vlm) };
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't load your AI providers");
		}
	});

	function labelFor(id: string, rows: UserProviderInfo[] | undefined): string {
		if (id === NONE) return 'Not offered';
		return rows?.find(row => row.id === id)?.displayName ?? "Another admin's provider";
	}

	async function save() {
		if (saving || !changed || !capValid) return;
		saving = true;
		try {
			const view = await adminApi.changeServerAi(change);
			llmDraft = visionDraft = capDraft = null;
			onChange(view.ai);
			appStore.showSuccess('Server AI provider saved');
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't change the server AI provider");
		} finally {
			saving = false;
		}
	}
</script>

{#snippet picker(
	id: string,
	label: string,
	pick: string,
	rows: UserProviderInfo[] | undefined,
	onPick: (_value: string) => void
)}
	<div class="space-y-1.5">
		<label for={id} class="block text-sm font-medium">{label}</label>
		<Select.Root type="single" value={pick} onValueChange={onPick}>
			<Select.Trigger {id} class="w-full sm:w-80">{labelFor(pick, rows)}</Select.Trigger>
			<Select.Content>
				<Select.Item value={NONE} label="Not offered">Not offered</Select.Item>
				{#each rows ?? [] as row (row.id)}
					<Select.Item value={row.id} label={row.displayName}>{row.displayName}</Select.Item>
				{/each}
				{#if pick !== NONE && !rows?.some(row => row.id === pick)}
					<Select.Item value={pick} label={labelFor(pick, rows)}>
						{labelFor(pick, rows)}
					</Select.Item>
				{/if}
			</Select.Content>
		</Select.Root>
	</div>
{/snippet}

<section aria-labelledby="server-ai-title" class="space-y-3" data-testid="server-ai">
	<h2 id="server-ai-title" class="text-lg font-semibold">Server AI provider</h2>
	<p id="server-ai-help" class="text-sm text-muted-foreground">
		Offer one of your AI providers to accounts that haven't added their own. An account's own
		provider always comes first, and each account gets a monthly number of requests on yours.
	</p>
	{#if !ai.allowed}
		<p class="text-sm text-muted-foreground">Turned off by SERVER_AI on the server.</p>
	{:else if !canChange}
		<dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
			<dt class="text-muted-foreground">Assistant</dt>
			<dd>{ai.llmProviderId ? 'Offered' : 'Not offered'}</dd>
			<dt class="text-muted-foreground">Receipt scanning</dt>
			<dd>{ai.visionProviderId ? 'Offered' : 'Not offered'}</dd>
			<dt class="text-muted-foreground">Each month</dt>
			<dd>{ai.monthlyCap} requests per account</dd>
		</dl>
		<p class="text-sm text-muted-foreground">Your role can see this setting but not change it.</p>
	{:else}
		{@render picker('server-ai-llm', 'Assistant', llmPick, own?.llm, v => (llmDraft = v))}
		{@render picker(
			'server-ai-vision',
			'Receipt scanning',
			visionPick,
			own?.vlm,
			v => (visionDraft = v)
		)}
		{#if own && own.llm.length + own.vlm.length === 0}
			<p class="text-sm text-muted-foreground" data-testid="server-ai-none">
				You haven't added an AI provider yet.
				<a class="underline underline-offset-4" href={resolve(routes.settingsAi)}>Add one</a>
				to offer it here.
			</p>
		{/if}
		<div class="space-y-1.5">
			<label for="server-ai-cap" class="block text-sm font-medium">
				Requests per account each month
			</label>
			<Input
				id="server-ai-cap"
				type="number"
				inputmode="numeric"
				min={1}
				max={MAX_CAP}
				class="w-full sm:w-40"
				value={capText}
				oninput={event => (capDraft = event.currentTarget.value)}
				aria-invalid={!capValid}
				aria-describedby="server-ai-cap-help"
			/>
			<p id="server-ai-cap-help" class="text-sm text-muted-foreground">
				{capValid
					? `The default is ${ai.defaultMonthlyCap}. Requests on an account's own provider don't count.`
					: `Enter a whole number from 1 to ${formatNumber(MAX_CAP, 0)}.`}
			</p>
		</div>
		<div class="flex flex-wrap items-center gap-2" aria-busy={saving}>
			<Button disabled={!changed || !capValid} aria-disabled={saving} onclick={save}>Save</Button>
			{#if saving}
				<p class="text-sm" role="status">Saving…</p>
			{/if}
		</div>
	{/if}
</section>
