<script lang="ts">
	import DatePicker from '#lib/components/common/date-picker.svelte';
	import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import * as AlertDialog from '#lib/components/ui/alert-dialog/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Checkbox } from '#lib/components/ui/checkbox/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import {
		amountPlaceholder,
		amountStep,
		dateOnlyToISO,
		toDateInputValue
	} from '#lib/utils/formatters.ts';
	import { Images, LoaderCircle, ImageOff } from '@lucide/svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { readFlag, setFlag } from '#lib/utils/local-flag.ts';
	import { photosImportApi, type ReceiptDraftItem } from '#lib/services/photos-import-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import { categoryLabels } from '#lib/utils/expense-helpers.ts';
	import type { ExpenseCategory, Vehicle } from '#lib/types/index.ts';
	import { m } from '#lib/paraglide/messages.js';

	interface Props {
		open: boolean;
		vehicles: Vehicle[];
		onImported: () => void;
	}

	let { open = $bindable(), vehicles, onImported }: Props = $props();

	const DISCLOSURE_KEY = 'vroom.photos.import-disclosed';
	const CATEGORY_VALUES = Object.keys(categoryLabels) as ExpenseCategory[];

	interface ReviewRow {
		photoId: string;
		thumbnailUrl: string | null;
		unread: boolean;
		include: boolean;
		amount: string;
		category: ExpenseCategory;
		date: string;
		vehicleId: string;
	}

	let isLoading = $state(false);
	let loadError = $state<string | null>(null);
	let rows = $state<ReviewRow[]>([]);
	let isImporting = $state(false);
	let showDisclosure = $state(false);

	const defaultVehicleId = $derived(vehicles[0]?.id ?? '');
	const selectedCount = $derived(
		rows.filter(r => r.include && r.vehicleId && Number(r.amount) > 0).length
	);

	function toRow(item: ReceiptDraftItem): ReviewRow {
		return {
			photoId: item.photoId,
			thumbnailUrl: item.thumbnailUrl,
			unread: item.failed === true,
			include: item.failed !== true,
			amount: typeof item.draft.amount === 'number' ? String(item.draft.amount) : '',
			category: item.draft.category ?? 'misc',
			date: item.draft.date ?? toDateInputValue(new Date()),
			vehicleId: defaultVehicleId
		};
	}

	let lastOpenKey = '';
	$effect(() => {
		const key = String(open);
		if (key === lastOpenKey) return;
		lastOpenKey = key;
		if (!open) return;
		if (readFlag(DISCLOSURE_KEY)) {
			void sweep();
		} else {
			showDisclosure = true;
		}
	});

	function acknowledgeDisclosure() {
		setFlag(DISCLOSURE_KEY);
		showDisclosure = false;
		void sweep();
	}

	async function sweep() {
		isLoading = true;
		loadError = null;
		rows = [];
		try {
			const drafts = await photosImportApi.getReceiptDrafts();
			rows = drafts.map(toRow);
		} catch (e) {
			loadError =
				e instanceof ApiError && e.code !== 'API_ERROR' && [502, 503].includes(e.statusCode ?? 0)
					? e.message
					: userFacingErrorMessage(e);
		} finally {
			isLoading = false;
		}
	}

	async function handleImport() {
		const toImport = rows.filter(r => r.include && r.vehicleId && Number(r.amount) > 0);
		if (toImport.length === 0 || isImporting) return;
		isImporting = true;
		let created = 0;
		try {
			for (const row of toImport) {
				await photosImportApi.confirmDraft(row.photoId, {
					vehicleId: row.vehicleId,
					category: row.category,
					amount: Number(row.amount),
					date: dateOnlyToISO(row.date)
				});
				created++;
			}
			appStore.showSuccess(
				created === 1 ? m.expi_ph_added_one() : m.expi_ph_added({ count: created })
			);
			open = false;
			rows = [];
			onImported();
		} catch (e) {
			appStore.showError(m.expi_ph_add_failed({ detail: userFacingErrorMessage(e) }));
		} finally {
			isImporting = false;
		}
	}

	function vehicleLabel(id: string): string {
		const v = vehicles.find(x => x.id === id);
		return v ? getVehicleDisplayName(v) : m.expi_select_vehicle();
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-2xl max-h-[85vh] overflow-hidden flex flex-col">
		<Dialog.Header>
			<div class="flex items-center gap-2">
				<Images class="h-5 w-5 text-muted-foreground" />
				<Dialog.Title>{m.expi_ph_title()}</Dialog.Title>
			</div>
			<Dialog.Description>
				{m.expi_ph_desc()}
			</Dialog.Description>
		</Dialog.Header>

		<div class="flex-1 overflow-y-auto py-2">
			{#if isLoading}
				<div class="space-y-3" data-testid="photos-import-loading">
					{#each Array(3) as _, i (i)}
						<Skeleton class="h-24 w-full" />
					{/each}
				</div>
			{:else if loadError}
				<LoadErrorCard
					data-testid="photos-import-error"
					title={m.expi_ph_load_failed()}
					message={loadError}
					onRetry={sweep}
				/>
			{:else if rows.length === 0}
				<div
					class="flex flex-col items-center justify-center py-12 text-center"
					data-testid="photos-import-empty"
				>
					<Images class="h-12 w-12 text-muted-foreground mb-3" />
					<p class="text-sm font-medium">{m.expi_ph_empty_title()}</p>
					<p class="text-xs text-muted-foreground mt-1 max-w-sm">
						{m.expi_ph_empty_body()}
					</p>
				</div>
			{:else}
				<div class="space-y-3" data-testid="photos-import-list">
					{#each rows as row (row.photoId)}
						<div
							class="flex gap-3 rounded-lg border p-3 {row.include ? '' : 'opacity-50'}"
							data-testid="photos-import-row"
						>
							<div class="flex items-start pt-1">
								<Checkbox
									bind:checked={row.include}
									aria-label={m.expi_ph_include()}
									aria-describedby={row.unread ? `photo-${row.photoId}-unread` : undefined}
								/>
							</div>

							<div class="h-20 w-20 shrink-0 overflow-hidden rounded-md border bg-muted">
								{#if row.thumbnailUrl}
									<img
										src={row.thumbnailUrl}
										alt={m.expi_ph_receipt_alt()}
										loading="lazy"
										class="h-full w-full object-cover"
									/>
								{:else}
									<div class="flex h-full w-full items-center justify-center">
										<ImageOff class="h-6 w-6 text-muted-foreground" />
									</div>
								{/if}
							</div>

							<div class="grid flex-1 grid-cols-2 gap-2">
								{#if row.unread}
									<p
										id={`photo-${row.photoId}-unread`}
										class="col-span-2 text-xs text-muted-foreground"
										data-testid="photos-import-unread"
									>
										{m.expi_ph_unread()}
									</p>
								{/if}
								<div class="space-y-1">
									<Label class="text-xs text-muted-foreground">{m.expi_field_amount()}</Label>
									<Input
										type="number"
										step={amountStep()}
										min="0"
										bind:value={row.amount}
										placeholder={amountPlaceholder()}
										disabled={!row.include}
									/>
								</div>
								<div class="space-y-1">
									<Label for={`photo-${row.photoId}-date`} class="text-xs text-muted-foreground">
										{m.expi_field_date()}
									</Label>
									<DatePicker
										id={`photo-${row.photoId}-date`}
										bind:value={() => row.date, v => (row.date = v ?? '')}
										disabled={!row.include}
									/>
								</div>
								<div class="space-y-1">
									<Label
										for={`photo-${row.photoId}-category`}
										class="text-xs text-muted-foreground"
									>
										{m.expi_field_category()}
									</Label>
									<Select.Root
										type="single"
										value={row.category}
										onValueChange={v => {
											if (v) row.category = v as ExpenseCategory;
										}}
										disabled={!row.include}
									>
										<Select.Trigger id={`photo-${row.photoId}-category`} class="w-full">
											{categoryLabels[row.category]}
										</Select.Trigger>
										<Select.Content>
											{#each CATEGORY_VALUES as c (c)}
												<Select.Item value={c} label={categoryLabels[c]}>
													{categoryLabels[c]}
												</Select.Item>
											{/each}
										</Select.Content>
									</Select.Root>
								</div>
								<div class="space-y-1">
									<Label for={`photo-${row.photoId}-vehicle`} class="text-xs text-muted-foreground">
										{m.expi_field_vehicle()}
									</Label>
									<Select.Root
										type="single"
										value={row.vehicleId}
										onValueChange={v => {
											if (v) row.vehicleId = v;
										}}
										disabled={!row.include}
									>
										<Select.Trigger id={`photo-${row.photoId}-vehicle`} class="w-full">
											{vehicleLabel(row.vehicleId)}
										</Select.Trigger>
										<Select.Content>
											{#each vehicles as v (v.id)}
												<Select.Item value={v.id} label={getVehicleDisplayName(v)}>
													{getVehicleDisplayName(v)}
												</Select.Item>
											{/each}
										</Select.Content>
									</Select.Root>
								</div>
							</div>
						</div>
					{/each}
				</div>
			{/if}
		</div>

		<Dialog.Footer>
			<Button variant="outline" onclick={() => (open = false)} disabled={isImporting}>
				{m.common_cancel()}
			</Button>
			{#if rows.length > 0 && !loadError}
				<Button
					onclick={handleImport}
					disabled={selectedCount === 0 || isImporting}
					data-testid="photos-import-confirm"
				>
					{#if isImporting}
						<LoaderCircle class="mr-2 h-4 w-4 animate-spin" />
						{m.expi_ph_adding()}
					{:else}
						{selectedCount === 1 ? m.expi_ph_add_n_one() : m.expi_ph_add_n({ count: selectedCount })}
					{/if}
				</Button>
			{/if}
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

<AlertDialog.Root bind:open={showDisclosure}>
	<AlertDialog.Content>
		<AlertDialog.Header>
			<AlertDialog.Title>{m.expi_ph_title()}</AlertDialog.Title>
			<AlertDialog.Description>
				{m.expi_ph_disclosure()}
			</AlertDialog.Description>
		</AlertDialog.Header>
		<AlertDialog.Footer>
			<AlertDialog.Cancel
				onclick={() => {
					showDisclosure = false;
					open = false;
				}}
			>
				{m.common_cancel()}
			</AlertDialog.Cancel>
			<AlertDialog.Action onclick={acknowledgeDisclosure}>{m.expi_ph_continue()}</AlertDialog.Action>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
