<script lang="ts">
	import { MODEL_ACCEPT } from '$lib/viewer/formats';

	let phase = $state<'idle' | 'sending' | 'done'>('idle');
	let message = $state('');
	let dragging = $state(false);

	async function send(file: File | null | undefined) {
		if (!file || phase !== 'idle') return;
		phase = 'sending';
		message = file.name;
		try {
			const res = await fetch(`${location.pathname}?name=${encodeURIComponent(file.name)}`, {
				method: 'PUT',
				// Browsers know no type for STEP or 3MF, and the server drops a body without one.
				headers: { 'Content-Type': 'application/octet-stream' },
				body: file
			});
			const body = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(body.message || 'The upload failed. Please try again.');
			const { x, y, z } = body.size;
			message = `${body.fileName}: ${[x, y, z].map((v: number) => v.toFixed(1)).join(' × ')} mm`;
			phase = 'done';
		} catch (err) {
			message = (err as Error).message;
			phase = 'idle';
		}
	}
</script>

<svelte:head>
	<title>Send a model to Claude</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="page">
	{#if phase === 'done'}
		<h1>Model received</h1>
		<p>{message}</p>
		<p>Go back to Claude and say it's uploaded.</p>
	{:else}
		<h1>Send a model to Claude</h1>
		<label
			class:dragging
			ondragover={(e) => {
				e.preventDefault();
				dragging = true;
			}}
			ondragleave={() => (dragging = false)}
			ondrop={(e) => {
				e.preventDefault();
				dragging = false;
				send(e.dataTransfer?.files[0]);
			}}
		>
			<span class="material-symbols-outlined">upload_file</span>
			<strong>{phase === 'sending' ? 'Uploading and reading the model…' : 'Drop the file here, or click to choose'}</strong>
			<span>STL, OBJ, 3MF, PLY, STEP or IGES, up to 100 MB</span>
			<input type="file" accept={MODEL_ACCEPT} disabled={phase === 'sending'} onchange={(e) => send(e.currentTarget.files?.[0])} />
		</label>
		<p role="status">{message}</p>
	{/if}
</div>

<style>
	.page {
		max-width: 34rem;
		margin: var(--space-xl) auto;
		padding: 0 var(--margin);
	}
	h1 {
		font-size: 1.5rem;
		line-height: 2rem;
	}
	label {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: var(--space-sm);
		padding: 3rem var(--space-lg);
		text-align: center;
		color: var(--on-surface-variant);
		background: var(--surface-container-lowest);
		border: 2px dashed var(--outline-variant);
		border-radius: var(--radius-lg);
		cursor: pointer;
	}
	label.dragging,
	label:focus-within {
		border-color: var(--primary);
		background: var(--primary-tint);
	}
	strong {
		color: var(--on-surface);
	}
	input {
		position: absolute;
		opacity: 0;
		pointer-events: none;
	}
	p {
		overflow-wrap: anywhere;
	}
</style>
