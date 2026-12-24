<script lang="ts">
	let { data } = $props();
</script>

<svelte:head>
	<title>Connect to AD-Forge Admin</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="card">
	{#if data.admin}
		<h1>Allow {data.clientName} to use AD-Forge as an admin?</h1>
		<p>It will be able to upload models, get quotes, and save designs to any customer's library as orderable products.</p>
		<dl>
			<dt>Signed in as</dt>
			<dd>{data.email}</dd>
			<dt>Returns to</dt>
			<dd>{data.returnHost}</dd>
		</dl>
		{#if data.local}
			<p class="warning">This connects an app on your own computer. Only continue if you just started this from Claude Code.</p>
		{/if}
		<form method="POST" class="actions">
			<button name="decision" value="deny">Cancel</button>
			<button class="primary" name="decision" value="allow">Allow</button>
		</form>
	{:else}
		<h1>This account isn't an AD-Forge admin</h1>
		<p>You're signed in as {data.email}. Sign out, then connect again from Claude with an admin account.</p>
		<form method="POST" action="/account/logout" class="actions">
			<button class="primary">Sign out</button>
		</form>
	{/if}
</div>

<style>
	.card {
		max-width: 30rem;
		margin: var(--space-xl) auto;
		padding: var(--space-xl);
		background: var(--surface-container-lowest);
		border: 1px solid var(--outline-variant);
		border-radius: var(--radius-lg);
		box-shadow: var(--shadow-md);
	}
	h1 {
		margin: 0 0 var(--space-md);
		font-size: 1.25rem;
		line-height: 1.75rem;
		overflow-wrap: anywhere;
	}
	dl {
		display: grid;
		grid-template-columns: auto 1fr;
		gap: var(--space-xs) var(--space-lg);
	}
	dt {
		color: var(--on-surface-variant);
	}
	dd {
		margin: 0;
		font-weight: 600;
		overflow-wrap: anywhere;
	}
	.warning {
		padding: var(--space-md);
		background: var(--warning-tint);
		border: 1px solid var(--warning-border);
		border-radius: var(--radius-md);
	}
	.actions {
		display: flex;
		justify-content: flex-end;
		gap: var(--space-sm);
		margin-top: var(--space-lg);
	}
	button {
		padding: var(--space-sm) var(--space-lg);
		font: inherit;
		font-weight: 600;
		color: var(--on-surface);
		background: none;
		border: 1px solid var(--outline-variant);
		border-radius: var(--radius-md);
		cursor: pointer;
	}
	button.primary {
		color: var(--on-primary);
		background: var(--primary);
		border-color: var(--primary);
	}
</style>
