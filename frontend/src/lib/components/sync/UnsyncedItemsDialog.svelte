<script lang="ts">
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
	import { buttonVariants } from '#lib/components/ui/button/index.ts';
	import type { UnsyncedChoice, UnsyncedPurpose } from '#lib/utils/sign-out.ts';

	interface Props {
		count: number;
		purpose: UnsyncedPurpose;
		onAnswer: (_choice: UnsyncedChoice) => void;
	}

	let { count, purpose, onAnswer }: Props = $props();

	let open = $state(true);
	let answered = false;

	const items = $derived(count === 1 ? '1 item' : `${count} items`);
	const signingOut = $derived(purpose === 'sign-out');

	function answer(choice: UnsyncedChoice) {
		if (answered) return;
		answered = true;
		open = false;
		onAnswer(choice);
	}
</script>

<AlertDialog
	bind:open
	onOpenChange={next => {
		if (!next) answer('cancel');
	}}
>
	<AlertDialogContent data-testid="unsynced-items-dialog">
		<AlertDialogHeader>
			<AlertDialogTitle>
				{signingOut ? 'Sign out with unsynced items?' : 'Remove unsynced items too?'}
			</AlertDialogTitle>
			<AlertDialogDescription>
				{items} on this device {count === 1 ? "hasn't" : "haven't"} reached your account yet. If you
				remove {count === 1 ? 'it' : 'them'}, {count === 1 ? 'it is' : 'they are'} lost. If you keep
				{count === 1 ? 'it' : 'them'}, {count === 1 ? 'it syncs' : 'they sync'}
				{signingOut ? 'the next time you sign in here.' : 'as soon as you are online.'}
			</AlertDialogDescription>
		</AlertDialogHeader>
		<AlertDialogFooter>
			<AlertDialogCancel onclick={() => answer('cancel')}>Cancel</AlertDialogCancel>
			<AlertDialogAction
				class={buttonVariants({ variant: 'outline' })}
				onclick={() => answer('keep')}
			>
				Keep unsynced items
			</AlertDialogAction>
			<AlertDialogAction
				class={buttonVariants({ variant: 'destructive' })}
				onclick={() => answer('remove')}
			>
				{signingOut ? 'Remove and sign out' : 'Remove them'}
			</AlertDialogAction>
		</AlertDialogFooter>
	</AlertDialogContent>
</AlertDialog>
