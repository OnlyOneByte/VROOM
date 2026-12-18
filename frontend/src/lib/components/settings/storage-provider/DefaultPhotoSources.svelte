<script lang="ts">
	import { providerIcon } from '#lib/constants/providers.ts';
	import {
		Camera,
		Image,
		FileText,
		ShieldCheck,
		Gauge,
		ChevronDown,
		LoaderCircle
	} from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import * as Collapsible from '#lib/components/ui/collapsible/index.ts';
	import {
		AlertDialog,
		AlertDialogAction,
		AlertDialogCancel,
		AlertDialogContent,
		AlertDialogDescription,
		AlertDialogFooter,
		AlertDialogHeader,
		AlertDialogTitle
	} from '#lib/components/ui/alert-dialog/index.ts';
	import { providerApi } from '#lib/services/provider-api.ts';
	import type { PhotoCategory, StorageConfig, UserProviderInfo } from '#lib/types/index.ts';

	const CATEGORY_META: Record<PhotoCategory, { label: string; icon: typeof Camera }> = {
		vehicle_photos: { label: 'Vehicle photos', icon: Image },
		expense_receipts: { label: 'Expense receipts', icon: FileText },
		insurance_docs: { label: 'Insurance docs', icon: ShieldCheck },
		odometer_readings: { label: 'Odometer readings', icon: Gauge }
	};

	const CATEGORIES: PhotoCategory[] = [
		'vehicle_photos',
		'expense_receipts',
		'insurance_docs',
		'odometer_readings'
	];

	let {
		storageConfig,
		providers,
		onUpdate
	}: {
		storageConfig: StorageConfig;
		providers: UserProviderInfo[];
		onUpdate: (_config: StorageConfig) => void;
	} = $props();

	let showSyncGapDialog = $state(false);
	let checkingCategory = $state<PhotoCategory | null>(null);
	let advancedOpen = $state(false);
	let pendingChange = $state<{
		category: PhotoCategory;
		providerId: string;
		providerName: string;
		gap: number;
		total: number;
	} | null>(null);

	let uniformDefault = $derived.by(() => {
		const vals = CATEGORIES.map(c => storageConfig.defaults[c]);
		const first = vals[0];
		return vals.every(v => v === first) ? first : null;
	});

	let hasPerCategoryOverrides = $derived.by(() => {
		const vals = CATEGORIES.map(c => storageConfig.defaults[c]);
		const first = vals[0];
		return !vals.every(v => v === first);
	});

	function getProviderIcon(providerType: string) {
		return providerIcon(providerType);
	}

	function getEnabledProviders(category: PhotoCategory): UserProviderInfo[] {
		return providers.filter(p => {
			const cats = storageConfig.providerCategories[p.id];
			return cats?.[category]?.enabled === true;
		});
	}

	let allTypeProviders = $derived(
		providers.filter(p =>
			CATEGORIES.every(c => storageConfig.providerCategories[p.id]?.[c]?.enabled === true)
		)
	);

	let noAllTypeStorage = $derived(providers.length > 0 && allTypeProviders.length === 0);

	function applyChange(category: PhotoCategory, providerId: string) {
		const newDefaults = { ...storageConfig.defaults };
		newDefaults[category] = providerId === 'none' ? null : providerId;
		onUpdate({ ...storageConfig, defaults: newDefaults });
	}

	function applyAllCategories(providerId: string) {
		const value = providerId === 'none' ? null : providerId;
		const newDefaults = { ...storageConfig.defaults };
		for (const cat of CATEGORIES) {
			newDefaults[cat] = value;
		}
		onUpdate({ ...storageConfig, defaults: newDefaults });
	}

	async function handleGlobalChange(providerId: string) {
		if (providerId === 'none') {
			applyAllCategories(providerId);
			return;
		}

		checkingCategory = CATEGORIES[0] ?? 'vehicle_photos';
		try {
			const syncStatus = await providerApi.getSyncStatus(providerId);
			let totalGap = 0;
			let totalPhotos = 0;
			for (const cat of CATEGORIES) {
				const status = syncStatus[cat];
				if (status) {
					totalGap += status.total - status.synced;
					totalPhotos += status.total;
				}
			}

			if (totalGap > 0) {
				const provider = providers.find(p => p.id === providerId);
				pendingChange = {
					category: CATEGORIES[0] ?? 'vehicle_photos',
					providerId,
					providerName: provider?.displayName ?? 'this storage',
					gap: totalGap,
					total: totalPhotos
				};
				showSyncGapDialog = true;
				return;
			}

			applyAllCategories(providerId);
		} catch {
			applyAllCategories(providerId);
		} finally {
			checkingCategory = null;
		}
	}

	async function handleCategoryChange(category: PhotoCategory, providerId: string) {
		if (providerId === 'none') {
			applyChange(category, providerId);
			return;
		}

		checkingCategory = category;
		try {
			const syncStatus = await providerApi.getSyncStatus(providerId);
			const categoryStatus = syncStatus[category];

			if (categoryStatus) {
				const gap = categoryStatus.total - categoryStatus.synced;
				if (gap > 0) {
					const provider = providers.find(p => p.id === providerId);
					pendingChange = {
						category,
						providerId,
						providerName: provider?.displayName ?? 'this storage',
						gap,
						total: categoryStatus.total
					};
					showSyncGapDialog = true;
					return;
				}
			}

			applyChange(category, providerId);
		} catch {
			applyChange(category, providerId);
		} finally {
			checkingCategory = null;
		}
	}

	function confirmChange() {
		if (pendingChange) {
			if (!advancedOpen) {
				applyAllCategories(pendingChange.providerId);
			} else {
				applyChange(pendingChange.category, pendingChange.providerId);
			}
			pendingChange = null;
		}
		showSyncGapDialog = false;
	}
</script>

<div id="default-photo-source" tabindex="-1" class="scroll-mt-20 space-y-4 outline-none">
	<div class="flex items-center gap-2">
		<Camera class="h-4 w-4 text-muted-foreground" />
		<p class="text-sm font-medium">Default photo source</p>
	</div>

	<div class="space-y-2">
		<div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 sm:gap-4">
			{#if noAllTypeStorage}
				<div class="min-w-0">
					<p id="default-photo-source-hint" class="text-xs text-muted-foreground">
						None of your storage takes every photo type, so there's nothing to pick here.
					</p>
					<Button variant="link" class="h-10 px-0 text-xs" onclick={() => (advancedOpen = true)}>
						Pick one for each type
					</Button>
				</div>
			{:else}
				<p class="text-xs text-muted-foreground min-w-0">
					Choose the storage that holds every type of photo.
				</p>
			{/if}
			<div class="flex items-center gap-2">
				{#if checkingCategory && !advancedOpen}
					<LoaderCircle class="h-4 w-4 animate-spin text-muted-foreground shrink-0" />
				{/if}
				<Select.Root
					type="single"
					value={hasPerCategoryOverrides ? 'mixed' : (uniformDefault ?? 'none')}
					onValueChange={val => {
						if (val !== 'mixed') handleGlobalChange(val);
					}}
				>
					<Select.Trigger
						aria-label="Default photo source"
						aria-describedby={noAllTypeStorage ? 'default-photo-source-hint' : undefined}
						class="w-full sm:w-[220px]"
					>
						{#if hasPerCategoryOverrides}
							<span class="text-muted-foreground">Mixed</span>
						{:else if uniformDefault}
							{@const provider = providers.find(p => p.id === uniformDefault)}
							<span class="truncate">
								{#if provider}
									{@const ProviderIcon = getProviderIcon(provider.providerType)}
									<ProviderIcon class="h-4 w-4 inline mr-1" />
									{provider.displayName}
								{:else}
									Not configured
								{/if}
							</span>
						{:else}
							<span class="text-muted-foreground">Not configured</span>
						{/if}
					</Select.Trigger>
					<Select.Content>
						<Select.Item value="none">Not configured</Select.Item>
						{#each allTypeProviders as provider (provider.id)}
							{@const ProviderIcon = getProviderIcon(provider.providerType)}
							<Select.Item value={provider.id}>
								<ProviderIcon class="h-4 w-4 inline mr-1" />
								{provider.displayName}
							</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
			</div>
		</div>
	</div>

	<Collapsible.Root bind:open={advancedOpen}>
		<Collapsible.Trigger
			class="flex min-h-10 w-full items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground sm:min-h-0"
		>
			<ChevronDown
				class="h-4 w-4 transition-transform duration-200 {advancedOpen ? 'rotate-180' : ''}"
			/>
			<span>Customize per photo type</span>
			{#if hasPerCategoryOverrides}
				<span class="text-xs text-muted-foreground">(custom)</span>
			{/if}
		</Collapsible.Trigger>
		<Collapsible.Content class="pt-3">
			<div class="space-y-3 rounded-lg border border-border p-3">
				{#each CATEGORIES as category (category)}
					{@const meta = CATEGORY_META[category]}
					{@const enabledProviders = getEnabledProviders(category)}
					{@const currentDefault = storageConfig.defaults[category]}
					{@const Icon = meta.icon}
					<div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 sm:gap-4">
						<div class="flex items-center gap-2 min-w-0">
							<Icon class="h-4 w-4 text-muted-foreground shrink-0" />
							<label for="default-photo-{category}" class="text-sm truncate">{meta.label}</label>
						</div>
						<div class="flex items-center gap-2">
							{#if checkingCategory === category}
								<LoaderCircle class="h-4 w-4 animate-spin text-muted-foreground shrink-0" />
							{/if}
							<Select.Root
								type="single"
								value={currentDefault ?? 'none'}
								onValueChange={val => handleCategoryChange(category, val)}
							>
								<Select.Trigger id="default-photo-{category}" class="w-full sm:w-[200px]">
									{#if currentDefault}
										{@const provider = providers.find(p => p.id === currentDefault)}
										<span class="truncate">
											{#if provider}
												{@const ProviderIcon = getProviderIcon(provider.providerType)}
												<ProviderIcon class="h-4 w-4 inline mr-1" />
												{provider.displayName}
											{:else}
												Not configured
											{/if}
										</span>
									{:else}
										<span class="text-muted-foreground">Not configured</span>
									{/if}
								</Select.Trigger>
								<Select.Content>
									<Select.Item value="none">Not configured</Select.Item>
									{#each enabledProviders as provider (provider.id)}
										{@const ProviderIcon = getProviderIcon(provider.providerType)}
										<Select.Item value={provider.id}>
											<ProviderIcon class="h-4 w-4 inline mr-1" />
											{provider.displayName}
										</Select.Item>
									{/each}
								</Select.Content>
							</Select.Root>
						</div>
					</div>
				{/each}
			</div>
		</Collapsible.Content>
	</Collapsible.Root>
</div>

<AlertDialog bind:open={showSyncGapDialog}>
	<AlertDialogContent>
		<AlertDialogHeader>
			<AlertDialogTitle>Unsynced photos</AlertDialogTitle>
			<AlertDialogDescription>
				{#if pendingChange}
					{pendingChange.gap} of {pendingChange.total} photos haven't synced to {pendingChange.providerName}
					yet. Switch anyway?
				{/if}
			</AlertDialogDescription>
		</AlertDialogHeader>
		<AlertDialogFooter>
			<AlertDialogCancel
				onclick={() => {
					pendingChange = null;
				}}
			>
				Cancel
			</AlertDialogCancel>
			<AlertDialogAction onclick={confirmChange}>Switch anyway</AlertDialogAction>
		</AlertDialogFooter>
	</AlertDialogContent>
</AlertDialog>
