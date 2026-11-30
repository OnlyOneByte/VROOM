<script lang="ts">
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Switch } from '#lib/components/ui/switch/index.ts';
	import * as RadioGroup from '#lib/components/ui/radio-group/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import { Users, Trash2, SlidersHorizontal } from '@lucide/svelte';
	import MemberPermissionsSheet from './MemberPermissionsSheet.svelte';
	import { toast } from 'svelte-sonner';
	import { shareApi } from '#lib/services/share-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { shareLevelLabel } from '#lib/utils/share-helpers.ts';
	import { formatBytes, formatDate } from '#lib/utils/formatters.ts';
	import type { GrantedShare, ShareLevel, VehicleShare } from '#lib/types/index.ts';

	interface Props {
		open: boolean;
		vehicleId: string | null;
		vehicleName: string;
		canShareFinancials?: boolean;
		canAddCoOwner?: boolean;
	}

	let {
		open = $bindable(),
		vehicleId,
		vehicleName,
		canShareFinancials = false,
		canAddCoOwner = false
	}: Props = $props();

	const LEVELS: { value: ShareLevel; title: string; description: string }[] = [
		{ value: 'viewer', title: 'Viewer', description: 'Sees the car, its costs, trips and photos.' },
		{
			value: 'editor',
			title: 'Editor',
			description: 'Also adds and edits entries, logs trips and adds photos.'
		},
		{
			value: 'co_owner',
			title: 'Co-owner',
			description: 'Everything you can do, except deleting or transferring the car.'
		}
	];
	let offeredLevels = $derived(LEVELS.filter(l => canAddCoOwner || l.value !== 'co_owner'));

	let email = $state('');
	let level = $state<ShareLevel>('viewer');
	let showFinancials = $state(false);
	let inviting = $state(false);
	let emailError = $state<string | null>(null);
	let emailInput = $state<HTMLInputElement | null>(null);
	const EMAIL_SHAPE =
		/^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

	function emailProblem(value: string): string | null {
		if (!value) return 'Enter the email address of the person to invite';
		return EMAIL_SHAPE.test(value) ? null : 'Enter a full email address, like person@example.com';
	}

	let isLoading = $state(false);
	let loadError = $state<string | null>(null);
	let shares = $state<GrantedShare[]>([]);
	const SHARE_STATUSES_WITH_ACCESS: VehicleShare['status'][] = ['pending', 'accepted'];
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
	const personName = (share: GrantedShare) =>
		share.sharedWithName?.trim() || share.sharedWithEmail || null;
	const personLabel = (share: GrantedShare) =>
		personName(share) ?? `the invitation sent ${formatDate(share.createdAt)}`;
	const revokeDescription = (share: GrantedShare) =>
		share.status === 'accepted' && personName(share)
			? `${personName(share)} will no longer see “${vehicleName}” or its expenses. You can invite them again later.`
			: `The invitation ${personName(share) ? `to ${personName(share)}` : `sent ${formatDate(share.createdAt)}`} will be cancelled, so it can't be accepted. You can invite them again later.`;

	let lastKey = $state('');
	$effect(() => {
		const key = `${open}:${vehicleId ?? ''}`;
		if (key === lastKey) return;
		lastKey = key;
		if (!open || !vehicleId) return;
		loadError = null;
		emailError = null;
		void load();
	});

	async function load() {
		if (!vehicleId) return;
		isLoading = true;
		try {
			const all = await shareApi.listGranted();
			shares = all.filter(
				s => s.vehicleId === vehicleId && SHARE_STATUSES_WITH_ACCESS.includes(s.status)
			);
			loadError = null;
		} catch (error) {
			if (import.meta.env.DEV) console.error('Failed to load shares:', error);
			loadError = userFacingErrorMessage(error);
		} finally {
			isLoading = false;
		}
	}

	async function invite(event: SubmitEvent) {
		event.preventDefault();
		if (!vehicleId || inviting) return;
		emailError = emailProblem(email.trim());
		if (emailError) {
			emailInput?.focus();
			return;
		}
		inviting = true;
		try {
			await shareApi.invite({
				vehicleId,
				email: email.trim(),
				level,
				showFinancials: offersInviteSwitch && showFinancials
			});
			toast.success(`Invited ${email.trim()} as ${shareLevelLabel(level).toLowerCase()}`);
			email = '';
			level = 'viewer';
			showFinancials = false;
			await load();
		} catch (error) {
			appStore.showError(`Couldn't send the invitation. ${userFacingErrorMessage(error)}`);
		} finally {
			inviting = false;
			emailInput?.focus();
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
	let offersInviteSwitch = $derived(canShareFinancials && level !== 'co_owner');

	async function setFinancials(share: GrantedShare, show: boolean) {
		if (financialsId || show === !!share.showsFinancials) return;
		financialsId = share.id;
		try {
			const now = await shareApi.setFinancials(share.id, show);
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

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-lg max-h-[90vh] overflow-y-auto">
		<Dialog.Header>
			<Dialog.Title class="flex items-center gap-2">
				<Users class="h-5 w-5" aria-hidden="true" />
				Share vehicle
			</Dialog.Title>
			<Dialog.Description>
				Invite another VROOM user to “{vehicleName}”. They accept before it appears in their fleet.
			</Dialog.Description>
		</Dialog.Header>

		<form class="space-y-3" onsubmit={invite} novalidate>
			<div class="space-y-1.5">
				<Label for="share-email">Invitee email</Label>
				<Input
					id="share-email"
					type="email"
					bind:ref={emailInput}
					bind:value={email}
					oninput={() => (emailError = null)}
					placeholder="person@example.com"
					autocomplete="off"
					required
					aria-invalid={!!emailError}
					aria-describedby={emailError ? 'share-email-error' : undefined}
				/>
				{#if emailError}<FormFieldError id="share-email-error">{emailError}</FormFieldError>{/if}
			</div>
			<div class="space-y-2">
				<span id="share-level-label" class="block text-sm font-medium">Access level</span>
				<RadioGroup.Root bind:value={level} aria-labelledby="share-level-label" class="space-y-2">
					{#each offeredLevels as option (option.value)}
						<Label
							for="share-level-{option.value}"
							class="flex min-h-10 cursor-pointer items-start gap-3 font-normal"
						>
							<RadioGroup.Item
								value={option.value}
								id="share-level-{option.value}"
								aria-labelledby="share-level-{option.value}-title"
								aria-describedby="share-level-{option.value}-hint"
							/>
							<span>
								<span id="share-level-{option.value}-title" class="block font-medium">
									{option.title}
								</span>
								<span
									id="share-level-{option.value}-hint"
									class="block text-sm text-muted-foreground"
								>
									{option.description}
								</span>
							</span>
						</Label>
					{/each}
				</RadioGroup.Root>
			</div>
			{#if offersInviteSwitch}
				<div class="flex items-center justify-between gap-3">
					<div class="min-w-0">
						<Label for="share-financials">Show loan and insurance details</Label>
						<p id="share-financials-hint" class="text-sm text-muted-foreground">
							Off unless you turn it on. You can change it later.
						</p>
					</div>
					<Switch
						id="share-financials"
						aria-describedby="share-financials-hint"
						bind:checked={showFinancials}
					/>
				</div>
			{:else if level === 'co_owner'}
				<p class="text-sm text-muted-foreground">
					Co-owners always see loan and insurance details.
				</p>
			{/if}
			<Button type="submit" class="w-full" aria-disabled={inviting || undefined}>
				{inviting ? 'Sending…' : 'Send invitation'}
			</Button>
		</form>

		<div class="mt-2 min-w-0">
			<h3 class="mb-2 text-sm font-medium text-muted-foreground">People with access</h3>
			{#if isLoading && !loadError && shares.length === 0}
				<div class="space-y-2">
					{#each Array(2) as _, i (i)}
						<Skeleton class="h-12 w-full" />
					{/each}
				</div>
			{:else if loadError}
				<LoadErrorCard
					compact
					title="Couldn't load who has access"
					message={loadError}
					onRetry={load}
				/>
			{:else if shares.length > 0}
				<div class="divide-y rounded-md border">
					{#each shares as share (share.id)}
						<div class="px-3 py-2.5">
							<div class="flex items-center justify-between gap-3">
								<div class="min-w-0">
									<p class="truncate text-sm font-medium">
										{personName(share) ?? 'Invited'}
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
								<div class="flex items-center gap-2">
									{#if share.expired}
										<Button
											variant="outline"
											onclick={() => resend(share)}
											aria-disabled={resendingId === share.id || undefined}
											aria-label="{resendingId === share.id
												? 'Sending'
												: 'Send again'} to {personLabel(share)}"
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
							</div>
							{#if offersFinancialsSwitch(share)}
								{@const toggles = !share.financialsViaRole && canShareFinancials}
								<div class="mt-2 flex items-center justify-between gap-3">
									<Label
										for={toggles ? `financials-${share.id}` : undefined}
										class="text-sm font-normal"
									>
										Loan and insurance details<span class="sr-only"> for {personLabel(share)}</span>
									</Label>
									{#if share.financialsViaRole}
										<span class="text-sm font-medium">On · via role</span>
									{:else if canShareFinancials}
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
						Invite someone above to give them access to this vehicle.
					{/snippet}
				</EmptyState>
			{/if}
		</div>
	</Dialog.Content>
</Dialog.Root>

{#if permissionsFor && vehicleId}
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
