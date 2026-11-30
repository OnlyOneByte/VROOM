<script lang="ts">
	import { untrack } from 'svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Switch } from '#lib/components/ui/switch/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import { Users, Trash2, SlidersHorizontal } from '@lucide/svelte';
	import MemberPermissionsSheet from './MemberPermissionsSheet.svelte';
	import { toast } from 'svelte-sonner';
	import { shareApi } from '#lib/services/share-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { shareLevelLabel } from '#lib/utils/share-helpers.ts';
	import { formatBytes, formatDate } from '#lib/utils/formatters.ts';
	import type { GrantedShare, ShareLevel, VehicleShare } from '#lib/types/index.ts';

	interface Props {
		vehicleId: string;
		vehicleName: string;
		canShareFinancials?: boolean;
		canAddCoOwner?: boolean;
		emptyHint?: string;
	}

	let {
		vehicleId,
		vehicleName,
		canShareFinancials = false,
		canAddCoOwner = false,
		emptyHint = 'Invite someone above to give them access to this vehicle.'
	}: Props = $props();

	let isLoading = $state(false);
	let loadError = $state<string | null>(null);
	let shares = $state<GrantedShare[]>([]);
	let revokeConfirmOpen = $state(false);
	let revokingShare = $state<GrantedShare | null>(null);
	let permissionsOpen = $state(false);
	let permissionsWasOpen = false;
	$effect(() => {
		if (permissionsOpen) permissionsWasOpen = true;
		else if (permissionsWasOpen) {
			permissionsWasOpen = false;
			void load();
		}
	});
	let permissionsFor = $state<{ userId: string; name: string } | null>(null);
	function openPermissions(share: GrantedShare) {
		if (!share.sharedWithId) return;
		permissionsFor = { userId: share.sharedWithId, name: personLabel(share) };
		permissionsOpen = true;
	}
	const isSelf = (share: GrantedShare) =>
		!!share.sharedWithId && share.sharedWithId === authStore.user?.id;
	const outOfReach = (share: GrantedShare) =>
		isSelf(share) || (!canAddCoOwner && (share.level === 'co_owner' || !!share.managesAccess));
	const personName = (share: GrantedShare) =>
		share.sharedWithName?.trim() || share.sharedWithEmail || null;
	const personLabel = (share: GrantedShare) =>
		personName(share) ?? `the invitation sent ${formatDate(share.createdAt)}`;
	const revokeDescription = (share: GrantedShare) =>
		share.status === 'accepted' && personName(share)
			? `${personName(share)} will no longer see “${vehicleName}” or its expenses. You can invite them again later.`
			: `The invitation ${personName(share) ? `to ${personName(share)}` : `sent ${formatDate(share.createdAt)}`} will be cancelled, so it can't be accepted. You can invite them again later.`;

	let loadedFor = '';
	$effect(() => {
		if (!vehicleId || vehicleId === loadedFor) return;
		loadedFor = vehicleId;
		untrack(() => void load());
	});

	let latestLoad = 0;
	export async function load() {
		const ticket = ++latestLoad;
		isLoading = true;
		try {
			const listed = await shareApi.listForVehicle(vehicleId);
			if (ticket !== latestLoad) return;
			shares = listed;
			loadError = null;
		} catch (error) {
			if (ticket !== latestLoad) return;
			if (import.meta.env.DEV) console.error('Failed to load shares:', error);
			if (shares.length > 0) {
				appStore.showError(`Couldn't refresh who has access. ${userFacingErrorMessage(error)}`);
			} else {
				loadError = userFacingErrorMessage(error);
			}
		} finally {
			if (ticket === latestLoad) isLoading = false;
		}
	}

	async function changeLevel(share: VehicleShare, next: ShareLevel) {
		if (next === share.level) return;
		try {
			await shareApi.changeLevel(share.id, next);
			toast.success(`Changed to ${shareLevelLabel(next).toLowerCase()}`);
			await load();
		} catch (error) {
			appStore.showError(`Couldn't change the access level. ${userFacingErrorMessage(error)}`);
		}
	}

	function confirmRevoke(share: GrantedShare) {
		revokingShare = share;
		revokeConfirmOpen = true;
	}

	const showsPhotoUsage = (share: GrantedShare) =>
		share.status === 'accepted' &&
		share.photoCapBytes !== undefined &&
		(share.level !== 'viewer' || (share.photoBytes ?? 0) > 0);

	const shareStatusLine = (share: GrantedShare) => {
		if (share.status === 'accepted') {
			return share.sharedWithEmail ? `Accepted · ${share.sharedWithEmail}` : 'Accepted';
		}
		if (share.expired) return `Expired ${formatDate(share.expiresAt ?? share.createdAt)}`;
		return share.expiresAt
			? `Pending · expires ${formatDate(share.expiresAt)}`
			: `Pending · sent ${formatDate(share.createdAt)}`;
	};

	let resendingId = $state<string | null>(null);
	let financialsId = $state<string | null>(null);

	const offersFinancialsSwitch = (share: GrantedShare) =>
		share.level !== 'co_owner' && !share.expired;

	async function setFinancials(share: GrantedShare, show: boolean) {
		if (financialsId || show === !!share.showsFinancials) return;
		financialsId = share.id;
		try {
			const now = await shareApi.setFinancials(share.id, show);
			latestLoad++;
			isLoading = false;
			shares = shares.map(s => (s.id === share.id ? { ...s, ...now } : s));
			if (now.showsFinancials !== show) {
				toast.info(
					now.showsFinancials
						? `${personLabel(share)} still sees loan and insurance details through a role. Change their roles in Permissions.`
						: `Loan and insurance details stay hidden from ${personLabel(share)}.`
				);
			} else {
				toast.success(
					show
						? `${personLabel(share)} can now see loan and insurance details`
						: `Loan and insurance details are hidden from ${personLabel(share)}`
				);
			}
		} catch (error) {
			appStore.showError(
				`Couldn't change loan and insurance details. ${userFacingErrorMessage(error)}`
			);
		} finally {
			financialsId = null;
		}
	}

	async function resend(share: GrantedShare) {
		if (resendingId) return;
		resendingId = share.id;
		try {
			await shareApi.resend(share.id);
			toast.success('Invitation sent again');
			await load();
		} catch (error) {
			appStore.showError(`Couldn't send the invitation again. ${userFacingErrorMessage(error)}`);
		} finally {
			resendingId = null;
		}
	}

	async function revoke() {
		if (!revokingShare) return;
		try {
			await shareApi.revoke(revokingShare.id);
			toast.success('Access revoked');
		} catch (error) {
			appStore.showError(`Couldn't revoke access. ${userFacingErrorMessage(error)}`);
			throw error;
		}
		await load();
	}
</script>

{#if isLoading && !loadError && shares.length === 0}
	<div class="space-y-2">
		{#each Array(2) as _, i (i)}
			<Skeleton class="h-12 w-full" />
		{/each}
	</div>
{:else if loadError}
	<LoadErrorCard compact title="Couldn't load who has access" message={loadError} onRetry={load} />
{:else if shares.length > 0}
	<div class="divide-y rounded-md border">
		{#each shares as share (share.id)}
			<div class="px-3 py-2.5">
				<div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
					<div class="min-w-40 flex-1">
						<p class="truncate text-sm font-medium">
							{personName(share) ?? 'Invited'}{isSelf(share) ? ' (you)' : ''}
						</p>
						<p
							class="text-xs {share.status === 'accepted' ? 'truncate' : ''} {share.expired
								? 'text-destructive'
								: 'text-muted-foreground'}"
						>
							{shareStatusLine(share)}
						</p>
						{#if showsPhotoUsage(share)}
							<p class="text-xs text-muted-foreground">
								Photos added: <span class="whitespace-nowrap">
									{formatBytes(share.photoBytes ?? 0)} of
								</span>
								<span class="whitespace-nowrap">{formatBytes(share.photoCapBytes ?? 0)}</span>
							</p>
						{/if}
					</div>
					{#if outOfReach(share)}
						<span class="text-sm text-muted-foreground">{shareLevelLabel(share.level)}</span>
					{:else}
						<div class="ml-auto flex items-center gap-2">
							{#if share.expired}
								<Button
									variant="outline"
									onclick={() => resend(share)}
									aria-disabled={resendingId === share.id || undefined}
									aria-label="{resendingId === share.id ? 'Sending' : 'Send again'} to {personLabel(
										share
									)}"
								>
									{resendingId === share.id ? 'Sending…' : 'Send again'}
								</Button>
							{:else}
								<Select.Root
									type="single"
									value={share.level}
									onValueChange={v => changeLevel(share, v as ShareLevel)}
								>
									<Select.Trigger
										class="w-[110px]"
										aria-label="Change access level for {personLabel(share)}"
									>
										{shareLevelLabel(share.level)}
									</Select.Trigger>
									<Select.Content>
										<Select.Item value="viewer" label="Viewer">Viewer</Select.Item>
										<Select.Item value="editor" label="Editor">Editor</Select.Item>
										{#if canAddCoOwner}
											<Select.Item value="co_owner" label="Co-owner">Co-owner</Select.Item>
										{/if}
									</Select.Content>
								</Select.Root>
							{/if}
							{#if share.status === 'accepted' && share.sharedWithId}
								<Button
									variant="ghost"
									size="icon-lg"
									onclick={() => openPermissions(share)}
									aria-label="Permissions for {personLabel(share)}"
								>
									<SlidersHorizontal class="h-4 w-4" />
								</Button>
							{/if}
							<Button
								variant="ghost"
								size="icon-lg"
								onclick={() => confirmRevoke(share)}
								aria-label="Revoke access for {personLabel(share)}"
							>
								<Trash2 class="h-4 w-4 text-destructive" />
							</Button>
						</div>
					{/if}
				</div>
				{#if offersFinancialsSwitch(share)}
					{@const toggles = !share.financialsViaRole && canShareFinancials && !outOfReach(share)}
					<div class="mt-2 flex items-center justify-between gap-3">
						<Label for={toggles ? `financials-${share.id}` : undefined} class="text-sm font-normal">
							Loan and insurance details<span class="sr-only"> for {personLabel(share)}</span>
						</Label>
						{#if share.financialsViaRole}
							<span class="text-sm font-medium">On · via role</span>
						{:else if toggles}
							<Switch
								id="financials-{share.id}"
								aria-disabled={financialsId === share.id || undefined}
								class="aria-disabled:cursor-wait"
								bind:checked={() => !!share.showsFinancials, v => setFinancials(share, v)}
							/>
						{:else}
							<span class="text-sm text-muted-foreground">
								{share.showsFinancials ? 'On' : 'Off'}
							</span>
						{/if}
					</div>
				{/if}
			</div>
		{/each}
	</div>
{:else}
	<EmptyState>
		{#snippet icon()}
			<Users class="h-12 w-12 text-muted-foreground" />
		{/snippet}
		{#snippet title()}
			Not shared yet
		{/snippet}
		{#snippet description()}
			{emptyHint}
		{/snippet}
	</EmptyState>
{/if}

{#if permissionsFor}
	<MemberPermissionsSheet
		bind:open={permissionsOpen}
		{vehicleId}
		{vehicleName}
		userId={permissionsFor.userId}
		name={permissionsFor.name}
	/>
{/if}

<ConfirmDialog
	bind:open={revokeConfirmOpen}
	title="Revoke access?"
	description={revokingShare ? revokeDescription(revokingShare) : ''}
	confirmLabel="Revoke"
	onConfirm={revoke}
/>
