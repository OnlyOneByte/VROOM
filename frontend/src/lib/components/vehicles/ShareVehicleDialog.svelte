<script lang="ts">
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Switch } from '#lib/components/ui/switch/index.ts';
	import * as RadioGroup from '#lib/components/ui/radio-group/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import { Users } from '@lucide/svelte';
	import { toast } from 'svelte-sonner';
	import { shareApi } from '#lib/services/share-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { shareLevelLabel } from '#lib/utils/share-helpers.ts';
	import { SHARE_LEVELS, type ShareLevel } from '#lib/types/index.ts';

	interface Props {
		open: boolean;
		vehicleId: string | null;
		vehicleName: string;
		canShareFinancials?: boolean;
		canAddCoOwner?: boolean;
		onManage?: () => void;
	}

	let {
		open = $bindable(),
		vehicleId,
		vehicleName,
		canShareFinancials = false,
		canAddCoOwner = false,
		onManage
	}: Props = $props();

	const LEVEL_COPY: Record<ShareLevel, { title: string; description: string }> = {
		viewer: { title: 'Viewer', description: 'Sees the car, its costs, trips and photos.' },
		editor: {
			title: 'Editor',
			description: 'Also adds and edits entries, logs trips and adds photos.'
		},
		co_owner: {
			title: 'Co-owner',
			description: 'Everything you can do, except deleting or transferring the car.'
		}
	};
	const LEVELS = SHARE_LEVELS.map(value => ({ value, ...LEVEL_COPY[value] }));
	let offeredLevels = $derived(LEVELS.filter(l => canAddCoOwner || l.value !== 'co_owner'));

	let email = $state('');
	let level = $state<ShareLevel>('viewer');
	let showFinancials = $state(false);
	let inviting = $state(false);
	let emailError = $state<string | null>(null);
	let emailInput = $state<HTMLInputElement | null>(null);
	let content = $state<HTMLElement | null>(null);

	function focusOnOpen(event: Event) {
		if (!window.matchMedia?.('(pointer: coarse)').matches) return;
		event.preventDefault();
		content?.focus();
	}
	const EMAIL_SHAPE =
		/^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

	function emailProblem(value: string): string | null {
		if (!value) return 'Enter the email address of the person to invite';
		return EMAIL_SHAPE.test(value) ? null : 'Enter a full email address, like person@example.com';
	}

	let managing = false;
	function manage() {
		managing = true;
		open = false;
	}
	function focusAfterManage(event: Event) {
		if (!managing) return;
		managing = false;
		event.preventDefault();
		onManage?.();
	}

	$effect(() => {
		if (open) emailError = null;
	});
	let offersInviteSwitch = $derived(canShareFinancials && level !== 'co_owner');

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
		} catch (error) {
			appStore.showError(`Couldn't send the invitation. ${userFacingErrorMessage(error)}`);
		} finally {
			inviting = false;
			emailInput?.focus();
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content
		bind:ref={content}
		class="sm:max-w-lg"
		onOpenAutoFocus={focusOnOpen}
		onCloseAutoFocus={focusAfterManage}
	>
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

		{#if onManage}
			<div class="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
				<p class="text-sm text-muted-foreground">
					Change roles or remove access on the People tab.
				</p>
				<Button variant="outline" onclick={manage}>Manage access</Button>
			</div>
		{/if}
	</Dialog.Content>
</Dialog.Root>
