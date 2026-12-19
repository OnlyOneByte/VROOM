<script module lang="ts">
	let busy = $state(false);
</script>

<script lang="ts">
	import { LoaderCircle, LogOut } from '@lucide/svelte';
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';
	import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';
	import { m } from '#lib/paraglide/messages.js';

	interface Props {
		class: string;
		demo: boolean;
		onclose: () => void;
	}

	let { class: className, demo, onclose }: Props = $props();

	async function signOut() {
		if (busy) return;
		busy = true;
		const leavingDemo = demo;
		try {
			const { signOutOfDevice } = await import('#lib/utils/sign-out.ts');
			const signedOut = await signOutOfDevice({ beforeAsk: onclose, beforeSignOut: onclose });
			if (signedOut && leavingDemo) location.assign(resolve(routes.home));
		} catch (error) {
			handleErrorWithNotification(error, leavingDemo ? m.leave_demo_failed() : m.sign_out_failed());
		} finally {
			onclose();
			busy = false;
		}
	}
</script>

<button
	type="button"
	class="{className} aria-disabled:cursor-progress aria-disabled:text-muted-foreground"
	onclick={signOut}
	aria-disabled={busy}
>
	{#if busy}
		<LoaderCircle
			class="h-5 w-5 text-muted-foreground motion-safe:animate-spin"
			aria-hidden="true"
		/>
		{demo ? m.leaving_demo() : m.signing_out()}
	{:else}
		<LogOut class="h-5 w-5 text-muted-foreground" aria-hidden="true" />
		{demo ? m.leave_demo() : m.sign_out()}
	{/if}
</button>
