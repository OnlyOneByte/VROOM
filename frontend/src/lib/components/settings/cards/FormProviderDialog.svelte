<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { focusFirstProblem } from '#lib/utils/focus.ts';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import { LoaderCircle } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import { providerApi } from '#lib/services/provider-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import ProviderFields, {
		credentialsUpdate,
		fieldConfig,
		fieldErrorsFrom,
		fieldSecrets,
		fieldsReady,
		initialFieldValues
	} from '../ProviderFields.svelte';
	import type { FormCatalogEntry, FormDomain } from '#lib/stores/provider-catalog.svelte.ts';
	import type { UserProviderInfo } from '#lib/types/index.ts';

	interface Props {
		request: { provider: UserProviderInfo | null };
		domain: FormDomain;
		noun: string;
		note: string;
		namePlaceholder: string;
		providerTypes: FormCatalogEntry[];
		onSaved: () => Promise<void>;
	}

	let { request, domain, noun, note, namePlaceholder, providerTypes, onSaved }: Props = $props();

	let open = $state(false);
	let editingId = $state<string | null>(null);
	let editingConfig = $state<Record<string, unknown> | undefined>(undefined);
	let editingSecrets = $state<string[] | undefined>(undefined);
	let formType = $state('');
	let formDisplayName = $state('');
	let fieldValues = $state<Record<string, string>>({});
	let secretValues = $state<Record<string, string>>({});
	let clearedSecrets = $state<string[]>([]);
	let fieldErrors = $state<Record<string, string>>({});
	let dialogFields = $state<HTMLElement | null>(null);
	let isSaving = $state(false);

	onMount(() => trackPendingSave(() => isSaving));

	let selectedEntry = $derived(providerTypes.find(t => t.id === formType) ?? providerTypes[0]);
	let typeLabel = $derived(selectedEntry?.label ?? '');

	$effect.pre(() => {
		const { provider } = request;
		untrack(() => start(provider));
	});

	function start(provider: UserProviderInfo | null) {
		editingId = provider?.id ?? null;
		editingConfig = provider?.config;
		editingSecrets = provider?.secretsSet;
		formType = provider?.providerType ?? providerTypes[0]?.id ?? '';
		formDisplayName = provider?.displayName ?? '';
		resetFields();
		open = true;
	}

	function resetFields() {
		fieldValues = selectedEntry ? initialFieldValues(selectedEntry, editingConfig) : {};
		secretValues = {};
		clearedSecrets = [];
		fieldErrors = {};
	}

	function onTypeChange(v: string | undefined) {
		if (!v) return;
		formType = v;
		if (editingId === null) resetFields();
	}

	let canSave = $derived(
		formDisplayName.trim().length > 0 &&
			!!selectedEntry &&
			fieldsReady(
				selectedEntry,
				fieldValues,
				secretValues,
				editingConfig,
				editingSecrets,
				clearedSecrets
			)
	);

	async function handleSave() {
		if (!canSave || isSaving || !selectedEntry) return;
		const entry = selectedEntry;
		isSaving = true;
		try {
			const config = fieldConfig(entry, fieldValues);
			const credentials = fieldSecrets(entry, secretValues);
			const changedCredentials = credentialsUpdate(entry, secretValues, clearedSecrets);

			if (editingId === null) {
				await providerApi.createProvider({
					domain,
					providerType: formType,
					displayName: formDisplayName.trim(),
					credentials,
					config
				});
				appStore.showSuccess(`${formDisplayName.trim()} added`);
			} else {
				await providerApi.updateProvider(editingId, {
					displayName: formDisplayName.trim(),
					config,
					...(changedCredentials && { credentials: changedCredentials })
				});
				appStore.showSuccess(`${formDisplayName.trim()} updated`);
			}
			open = false;
			await onSaved();
		} catch (e) {
			fieldErrors = fieldErrorsFrom(e, entry);
			if (Object.keys(fieldErrors).length > 0) void focusFirstProblem(dialogFields);
			appStore.showError(`Couldn't save the provider. ${userFacingErrorMessage(e)}`);
		} finally {
			isSaving = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-md">
		<Dialog.Header>
			<Dialog.Title>{editingId === null ? 'Add' : 'Edit'} {noun}</Dialog.Title>
			<Dialog.Description>{note}</Dialog.Description>
		</Dialog.Header>

		<div class="space-y-4 py-2" bind:this={dialogFields}>
			<div class="space-y-2">
				<Label for="{domain}-type">Provider</Label>
				<Select.Root
					type="single"
					value={formType}
					onValueChange={onTypeChange}
					disabled={editingId !== null}
				>
					<Select.Trigger id="{domain}-type" class="w-full" data-testid="{domain}-type-trigger">
						{typeLabel}
					</Select.Trigger>
					<Select.Content>
						{#each providerTypes as t (t.id)}
							<Select.Item value={t.id} label={t.label}>{t.label}</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
			</div>

			<div class="space-y-2">
				<div class="flex items-baseline gap-1">
					<Label for="{domain}-name">Display name</Label>
					<span class="text-sm text-muted-foreground" aria-hidden="true">*</span>
				</div>
				<Input
					id="{domain}-name"
					bind:value={formDisplayName}
					placeholder={namePlaceholder}
					maxlength={100}
					required
				/>
			</div>

			{#if selectedEntry}
				<ProviderFields
					idPrefix={domain}
					spec={selectedEntry}
					stored={editingConfig}
					savedSecrets={editingSecrets}
					bind:values={fieldValues}
					bind:secretValues
					bind:clearedSecrets
					errors={fieldErrors}
				/>
			{/if}
		</div>

		<Dialog.Footer>
			<Button variant="outline" onclick={() => (open = false)} disabled={isSaving}>Cancel</Button>
			<Button
				onclick={handleSave}
				disabled={!canSave || isSaving}
				data-testid="{domain}-save-provider"
			>
				{#if isSaving}
					<LoaderCircle class="animate-spin" aria-hidden="true" />
					Saving…
				{:else}
					{editingId === null ? 'Add provider' : 'Save'}
				{/if}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
