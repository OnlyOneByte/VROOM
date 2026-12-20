<script lang="ts">
	import { untrack } from 'svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import * as Select from '#lib/components/ui/select/index.ts';
	import * as Popover from '#lib/components/ui/popover/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import {
		Ellipsis,
		Eye,
		EyeOff,
		KeyRound,
		LoaderCircle,
		Trash2,
		SlidersHorizontal
	} from '@lucide/svelte';
	import InitialsAvatar from '#lib/components/common/InitialsAvatar.svelte';
	import MemberPermissionsSheet from './MemberPermissionsSheet.svelte';
	import HandOverDialog from './HandOverDialog.svelte';
	import { toast } from 'svelte-sonner';
	import { shareApi } from '#lib/services/share-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { shareLevelLabel } from '#lib/utils/share-helpers.ts';
	import { formatBytes, formatDate } from '#lib/utils/formatters.ts';
	import type {
		GrantedShare,
		HandOverRules,
		PhotoCopyStatus,
		ShareLevel,
		VehicleShare
	} from '#lib/types/index.ts';

	interface Props {
		vehicleId: string;
		vehicleName: string;
		canShareFinancials?: boolean;
		canAddCoOwner?: boolean;
		emptyHint?: string;
		owner?: { name: string | null; you: boolean };
		handOver?: { rules: HandOverRules; offered: boolean; earlierCopy?: PhotoCopyStatus };
		onOffered?: () => void;
	}

	let {
		vehicleId,
		vehicleName,
		canShareFinancials = false,
		canAddCoOwner = false,
		emptyHint = 'Invite someone above to give them access to this vehicle.',
		owner,
		handOver,
		onOffered
	}: Props = $props();

	let isLoading = $state(false);
	let loadError = $state<string | null>(null);
	let shares = $state<GrantedShare[]>([]);
	let members = $derived(shares.filter(s => s.status === 'accepted'));
	let invitations = $derived(shares.filter(s => s.status === 'pending'));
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
	let handOverTo = $state<{ userId: string; name: string } | null>(null);
	let handOverOpen = $state(false);
	const canHandOver = (share: GrantedShare) =>
		!!handOver && !handOver.offered && canAddCoOwner && share.status === 'accepted';
	function openHandOver(share: GrantedShare) {
		if (!share.sharedWithId) return;
		handOverTo = { userId: share.sharedWithId, name: personName(share) ?? 'them' };
		handOverOpen = true;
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
		share.status === 'accepted' && share.photoCapBytes !== undefined && (share.photoBytes ?? 0) > 0;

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

	let menuFor = $state<string | null>(null);
	function fromMenu(action: () => unknown) {
		menuFor = null;
		void action();
	}

	const hasFinancialsSetting = (share: GrantedShare) =>
		share.level !== 'co_owner' && !share.expired;
	const togglesFinancials = (share: GrantedShare) =>
		hasFinancialsSetting(share) &&
		canShareFinancials &&
		!share.financialsViaRole &&
		!outOfReach(share);
	const financialsTag = (share: GrantedShare) =>
		hasFinancialsSetting(share) && share.showsFinancials
			? `Loan and insurance: shown${share.financialsViaRole ? ' through a role' : ''}`
			: null;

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
		const member = revokingShare.status === 'accepted';
		try {
			await shareApi.revoke(revokingShare.id);
			toast.success(member ? 'Access removed' : 'Invitation cancelled');
		} catch (error) {
			appStore.showError(
				`Couldn't ${member ? 'remove access' : 'cancel the invitation'}. ${userFacingErrorMessage(error)}`
			);
			throw error;
		}
		await load();
	}
</script>

{#snippet row(share: GrantedShare)}
	<li class="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
		<InitialsAvatar name={personName(share)} />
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
					Photos: <span class="whitespace-nowrap">
						{formatBytes(share.photoBytes ?? 0)} of
					</span>
					<span class="whitespace-nowrap">{formatBytes(share.photoCapBytes ?? 0)}</span>
				</p>
			{/if}
			{#if financialsTag(share)}
				<p class="text-xs text-muted-foreground">{financialsTag(share)}</p>
			{/if}
		</div>
		<div class="ml-auto flex items-center gap-2">
			{#if outOfReach(share)}
				<span class="px-3 text-sm text-muted-foreground sm:w-[110px]">
					{shareLevelLabel(share.level)}
				</span>
				<span class="size-10 max-sm:hidden" aria-hidden="true"></span>
			{:else}
				{#if share.expired}
					<Button
						variant="outline"
						class="w-[110px]"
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
				<Popover.Root
					bind:open={
						() => menuFor === share.id,
						open => {
							if (open) menuFor = share.id;
							else if (menuFor === share.id) menuFor = null;
						}
					}
				>
					<Popover.Trigger>
						{#snippet child({ props })}
							<Button
								{...props}
								variant="ghost"
								size="icon-lg"
								aria-label="More for {personLabel(share)}"
							>
								<Ellipsis class="h-4 w-4" />
							</Button>
						{/snippet}
					</Popover.Trigger>
					<Popover.Content
						align="end"
						class="flex w-64 flex-col gap-1 p-1"
						aria-label="Actions for {personLabel(share)}"
					>
						{#if share.status === 'accepted' && share.sharedWithId}
							<Button
								variant="ghost"
								class="h-10 w-full justify-start"
								onclick={() => fromMenu(() => openPermissions(share))}
							>
								<SlidersHorizontal />
								Permissions…<span class="sr-only"> for {personLabel(share)}</span>
							</Button>
						{/if}
						{#if canHandOver(share)}
							<Button
								variant="ghost"
								class="h-10 w-full justify-start"
								aria-label="Make {personLabel(share)} the owner…"
								onclick={() => fromMenu(() => openHandOver(share))}
							>
								<KeyRound />
								Make owner…
							</Button>
						{/if}
						{#if togglesFinancials(share)}
							<Button
								variant="ghost"
								class="h-10 w-full justify-start"
								aria-disabled={financialsId !== null || undefined}
								onclick={() => {
									if (financialsId === null) {
										fromMenu(() => setFinancials(share, !share.showsFinancials));
									}
								}}
							>
								{#if financialsId === share.id}
									<LoaderCircle class="animate-spin" />
									Saving…<span class="sr-only">
										{` loan and insurance setting for ${personLabel(share)}`}
									</span>
								{:else}
									{#if share.showsFinancials}<EyeOff />{:else}<Eye />{/if}
									{share.showsFinancials ? 'Hide' : 'Show'} loan and insurance<span class="sr-only">
										{` for ${personLabel(share)}`}
									</span>
								{/if}
							</Button>
						{/if}
						<Button
							variant="ghost"
							class="h-10 w-full justify-start text-destructive hover:text-destructive"
							onclick={() => fromMenu(() => confirmRevoke(share))}
						>
							<Trash2 />
							{share.status === 'accepted' ? 'Remove access…' : 'Cancel invitation…'}<span
								class="sr-only"
							>
								{` for ${personLabel(share)}`}
							</span>
						</Button>
					</Popover.Content>
				</Popover.Root>
			{/if}
		</div>
	</li>
{/snippet}

{#if isLoading && !loadError && shares.length === 0}
	<div class="space-y-2">
		{#each Array(2) as _, i (i)}
			<Skeleton class="h-12 w-full" />
		{/each}
	</div>
{:else if loadError}
	<LoadErrorCard compact title="Couldn't load who has access" message={loadError} onRetry={load} />
{:else}
	<div class="space-y-5">
		{#if owner || members.length > 0}
			<section aria-labelledby="people-members" class="space-y-2">
				<h3 id="people-members" class="text-sm font-medium">Members</h3>
				<ul class="divide-y rounded-md border">
					{#if owner}
						<li class="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
							<InitialsAvatar name={owner.name} />
							<p class="min-w-0 flex-1 truncate text-sm font-medium">
								{owner.name ?? 'Someone'}{owner.you ? ' (you)' : ''}
							</p>
							<div class="ml-auto flex items-center gap-2">
								<span class="px-3 text-sm text-muted-foreground sm:w-[110px]">Owner</span>
								<span class="size-10 max-sm:hidden" aria-hidden="true"></span>
							</div>
						</li>
					{/if}
					{#each members as share (share.id)}
						{@render row(share)}
					{/each}
				</ul>
			</section>
		{/if}
		{#if invitations.length > 0}
			<section aria-labelledby="people-invitations" class="space-y-2">
				<h3 id="people-invitations" class="text-sm font-medium">Invitations</h3>
				<ul class="divide-y rounded-md border">
					{#each invitations as share (share.id)}
						{@render row(share)}
					{/each}
				</ul>
			</section>
		{/if}
		{#if members.length === 0 && invitations.length === 0}
			<p class="text-sm text-muted-foreground">
				Not shared yet. {emptyHint}
			</p>
		{/if}
	</div>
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

{#if handOver && handOverTo}
	<HandOverDialog
		bind:open={handOverOpen}
		{vehicleId}
		{vehicleName}
		toUserId={handOverTo.userId}
		person={handOverTo.name}
		rules={handOver.rules}
		earlierCopy={handOver.earlierCopy}
		onOffered={() => onOffered?.()}
	/>
{/if}

<ConfirmDialog
	bind:open={revokeConfirmOpen}
	title={revokingShare?.status === 'accepted' ? 'Remove access?' : 'Cancel invitation?'}
	description={revokingShare ? revokeDescription(revokingShare) : ''}
	confirmLabel={revokingShare?.status === 'accepted' ? 'Remove' : 'Cancel invitation'}
	onConfirm={revoke}
/>
