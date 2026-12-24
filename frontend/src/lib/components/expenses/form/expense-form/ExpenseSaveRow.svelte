<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { LoaderCircle } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import DemoSaveNote, { DEMO_SAVE_NOTE_ID } from '#lib/components/common/demo-save-note.svelte';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { clearToasts } from '#lib/utils/toast-clearance.ts';
	import { keyboardAware } from '#lib/utils/keyboard-aware.ts';

	interface Props {
		isSubmitting: boolean;
		onCancel: () => void;
		quick?: boolean;
		edit?: boolean;
		disabled?: boolean;
		readOnly?: boolean;
		saveBlocked?: boolean;
	}

	let {
		isSubmitting,
		onCancel,
		quick = false,
		edit = false,
		disabled = false,
		readOnly = false,
		saveBlocked = false
	}: Props = $props();
	const demo = $derived(authStore.user?.demo === true);

	function keepFieldFocus(event: MouseEvent) {
		event.preventDefault();
	}
</script>

{#snippet saveLabel()}
	{#if isSubmitting}
		<LoaderCircle class="h-5 w-5 animate-spin" />
		{m.expf_saving()}
	{:else}
		{edit ? m.expf_save_changes() : m.expf_save_expense()}
	{/if}
{/snippet}

{#if readOnly}
	<div class="flex justify-end">
		<Button type="button" variant="outline" onclick={onCancel} class="h-10 w-full px-5 sm:w-auto">
			{m.expf_back()}
		</Button>
	</div>
{:else if quick}
	<div
		use:clearToasts
		use:keyboardAware
		class="group sticky bottom-0 z-10 -mx-4 flex flex-col items-center gap-1 bg-background px-4 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] data-[keyboard-open]:pb-2 sm:static sm:mx-0 sm:bg-transparent sm:p-0"
	>
		{#if demo}
			<DemoSaveNote class="text-center" />
		{/if}
		<Button
			type="submit"
			onmousedown={keepFieldFocus}
			disabled={saveBlocked || isSubmitting}
			aria-disabled={demo || undefined}
			aria-describedby={demo ? DEMO_SAVE_NOTE_ID : undefined}
			class="h-12 w-full rounded-full text-base"
		>
			{@render saveLabel()}
		</Button>
		<Button
			type="button"
			variant="outline"
			onmousedown={keepFieldFocus}
			onclick={onCancel}
			disabled={isSubmitting}
			class="mt-1 h-11 w-full rounded-full text-base max-sm:group-data-[keyboard-open]:hidden"
		>
			{m.common_cancel()}
		</Button>
	</div>
{:else}
	<div
		use:clearToasts
		use:keyboardAware
		class="sticky bottom-0 z-10 -mx-4 flex flex-col-reverse gap-3 bg-background px-4 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:static sm:mx-0 sm:flex-row sm:justify-end sm:bg-transparent sm:p-0"
	>
		<Button
			type="button"
			onmousedown={keepFieldFocus}
			variant="outline"
			onclick={onCancel}
			disabled={isSubmitting || disabled}
			class="hidden h-10 px-5 sm:inline-flex"
		>
			{m.common_cancel()}
		</Button>
		<Button
			type="submit"
			onmousedown={keepFieldFocus}
			disabled={saveBlocked || isSubmitting || disabled}
			aria-disabled={demo || undefined}
			aria-describedby={demo ? DEMO_SAVE_NOTE_ID : undefined}
			class="h-12 w-full text-base sm:h-10 sm:w-auto sm:px-5 sm:text-sm"
		>
			{@render saveLabel()}
		</Button>
		{#if demo}
			<DemoSaveNote class="text-center sm:order-first sm:mr-auto sm:basis-auto sm:self-center" />
		{/if}
	</div>
{/if}
