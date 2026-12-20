<script lang="ts">
	import { untrack } from 'svelte';
	import { toast } from 'svelte-sonner';
	import { LoaderCircle, TriangleAlert } from '@lucide/svelte';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import * as RadioGroup from '#lib/components/ui/radio-group/index.ts';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Switch } from '#lib/components/ui/switch/index.ts';
	import { transferApi } from '#lib/services/transfer-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { formatDate } from '#lib/utils/formatters.ts';
	import {
		earlierCopyWarning,
		invitesDetail,
		photoChoiceDetail
	} from '#lib/utils/hand-over-wording.ts';
	import type { HandOverRules, PhotoCopyStatus, TransferReminderMode } from '#lib/types/index.ts';

	interface Props {
		open: boolean;
		vehicleId: string;
		vehicleName: string;
		toUserId: string;
		person: string;
		rules: HandOverRules;
		earlierCopy?: PhotoCopyStatus;
		onOffered: () => void;
	}

	let {
		open = $bindable(false),
		vehicleId,
		vehicleName,
		toUserId,
		person,
		rules,
		earlierCopy,
		onOffered
	}: Props = $props();

	let stay = $state(false);
	let roles = $state<'copy' | 'drop'>('copy');
	let reminders = $state<TransferReminderMode>('copy');
	let insuranceCosts = $state(false);
	let photos = $state(false);
	let sending = $state(false);

	$effect(() => {
		if (!open) return;
		untrack(() => {
			stay = false;
			roles = 'copy';
			reminders = 'copy';
			insuranceCosts = false;
			photos = false;
		});
	});

	let copyWarning = $derived(
		photos && earlierCopy ? earlierCopyWarning(earlierCopy, person) : null
	);

	async function send() {
		if (sending) return;
		sending = true;
		try {
			const offer = await transferApi.offer({
				vehicleId,
				toUserId,
				oldOwnerStays: stay,
				copyRoles: roles === 'copy',
				reminders,
				copyInsuranceCosts: insuranceCosts,
				copyPhotos: photos
			});
			toast.success(`Offer sent. ${person} has until ${formatDate(offer.expiresAt)} to accept.`);
			open = false;
			onOffered();
		} catch (error) {
			appStore.showError(`Couldn't send the offer. ${userFacingErrorMessage(error)}`);
		} finally {
			sending = false;
		}
	}
</script>

{#snippet toggle(
	id: string,
	label: string,
	detail: string,
	checked: boolean,
	set: (_v: boolean) => void
)}
	<div class="flex items-start justify-between gap-4">
		<div class="space-y-1">
			<Label for={id} class="font-medium">{label}</Label>
			<p id="{id}-detail" class="text-sm text-muted-foreground">{detail}</p>
		</div>
		<Switch {id} {checked} onCheckedChange={set} aria-describedby="{id}-detail" />
	</div>
{/snippet}

{#snippet choice(name: string, value: string, label: string, detail: string)}
	<div class="flex items-start gap-3">
		<RadioGroup.Item {value} id="hand-over-{name}-{value}" class="mt-0.5" />
		<Label for="hand-over-{name}-{value}" class="block font-normal">
			<span class="block font-medium">{label}</span>
			<span class="block text-sm text-muted-foreground">{detail}</span>
		</Label>
	</div>
{/snippet}

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title>Make {person} the owner of “{vehicleName}”?</Dialog.Title>
			<Dialog.Description>
				{person} gets the car with its expenses, fuel, trips, reminders and loan once they accept.
			</Dialog.Description>
		</Dialog.Header>
		<form
			class="space-y-5"
			onsubmit={e => {
				e.preventDefault();
				void send();
			}}
		>
			<ul class="list-disc space-y-1 ps-4 text-sm text-foreground">
				<li>Your insurance policies stay yours, and this car leaves their cover.</li>
				<li>{invitesDetail(rules, person)}</li>
				<li>Nothing changes until {person} accepts, and you can cancel the offer before then.</li>
			</ul>

			{@render toggle(
				'hand-over-stay',
				'Stay on as Co-owner',
				stay
					? 'You keep access to the car as a Co-owner.'
					: `You lose access to the car once ${person} accepts.`,
				stay,
				v => (stay = v)
			)}

			<fieldset class="space-y-3">
				<legend class="mb-2 font-medium">Custom roles on this car</legend>
				<RadioGroup.Root bind:value={roles}>
					{@render choice(
						'roles',
						'copy',
						`Copy them to ${person}`,
						'People keep exactly the access they have now.'
					)}
					{@render choice(
						'roles',
						'drop',
						'Drop them',
						'People with a custom role fall back to their access level.'
					)}
				</RadioGroup.Root>
			</fieldset>

			<fieldset class="space-y-3">
				<legend class="mb-2 font-medium">Reminders that cover other cars too</legend>
				<RadioGroup.Root bind:value={reminders}>
					{@render choice(
						'reminders',
						'copy',
						`Give ${person} a copy for this car`,
						'Your reminder keeps covering your other cars.'
					)}
					{@render choice(
						'reminders',
						'remove',
						'Just take this car out',
						`${person} doesn't get those reminders.`
					)}
				</RadioGroup.Root>
			</fieldset>

			{@render toggle(
				'hand-over-insurance',
				'Copy past insurance costs',
				insuranceCosts
					? `${person} gets this car's share of past premiums as expenses.`
					: 'Past premiums stay in your history only.',
				insuranceCosts,
				v => (insuranceCosts = v)
			)}

			{@render toggle(
				'hand-over-photos',
				`Copy photos to ${person}'s storage`,
				photoChoiceDetail(rules, photos, person),
				photos,
				v => (photos = v)
			)}

			{#if copyWarning}
				<Alert role="status" data-testid="hand-over-copy-warning">
					<TriangleAlert aria-hidden="true" />
					<AlertDescription>{copyWarning}</AlertDescription>
				</Alert>
			{/if}

			<Dialog.Footer>
				<Button type="button" variant="outline" onclick={() => (open = false)} disabled={sending}>
					Cancel
				</Button>
				<Button type="submit" aria-disabled={sending || undefined}>
					{#if sending}<LoaderCircle class="animate-spin" aria-hidden="true" />{/if}
					Send offer
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
