<script module lang="ts">
	let busy = $state(false);
</script>

<script lang="ts">
	import { LoaderCircle, LogOut } from '@lucide/svelte';
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';
	import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';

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
			handleErrorWithNotification(
				error,
				leavingDemo ? 'Couldn’t leave the demo' : "Couldn't sign out"
			);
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
		<LoaderCircle class="h-5 w-5 text-muted-foreground motion-safe:animate-spin" aria-hidden="true" />
		{demo ? 'Leaving the demo…' : 'Signing out…'}
	{:else}
		<LogOut class="h-5 w-5 text-muted-foreground" aria-hidden="true" />
		{demo ? 'Leave the demo' : 'Sign out'}
	{/if}
</button>
