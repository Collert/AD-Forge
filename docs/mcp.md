# Admin MCP server

Lets Claude quote a customer's model and save it to their library, using the same code as the
website's quote and staff mode. It's for AD-Forge admins only, not customers.

## Set up

1. On the server, set `MCP_ADMIN_EMAILS` to the store account emails that may use it, comma-separated.
   `SESSION_SECRET` and `ORIGIN` must be set too. While `MCP_ADMIN_EMAILS` is empty, everything
   under `/mcp` answers 404.
2. In Claude, add a custom connector with the URL `https://<forge address>/mcp`. In Claude Code:
   `claude mcp add --transport http ad-forge https://<forge address>/mcp`, then `/mcp` to sign in.
3. Sign in with an admin's store account and press Allow.

## Tools

| Tool | Does |
| --- | --- |
| `start_model_upload` | Gives a one-time link to send a model file to |
| `get_model` | Whether the file arrived; its size, volume, mesh problems and a picture |
| `list_materials` | Materials, colours, prices and stock |
| `quote_model` | Accurate FDM, SLA or CNC price, with volume prices |
| `upload_model_for_customer` | Saves a quote to a customer's library as an orderable product |

## Getting the file to Claude

MCP tools only take text, so a model can't be passed to one directly. `start_model_upload` returns
a link instead:

- **Claude has the file and a shell** (Claude Code, or a chat with code execution): it sends the file
  with `curl`. In claude.ai, code execution may only reach allowed domains, so add the Forge address
  to its network settings.
- **Otherwise**: open the link in a browser and drop the file on the page, then tell Claude.

A link lasts an hour and takes one file. The link itself is the permission to upload, but all it
allows is adding that one file; it can't read or save anything.

## Security

- OAuth 2.1 with PKCE. Sign-in is the store's own login, and only `MCP_ADMIN_EMAILS` can approve.
  The list is checked on every request: remove an email (and restart) to cut it off.
- Only Claude's callback and loopback addresses (Claude Code) can receive a sign-in.
- Access tokens last an hour. Refresh tokens last 30 days and change on each use; an old one
  being used again ends the connection.
- Tokens are stored as hashes, one file per connection, in `DATA_DIR/mcp/grants`. Delete a file to
  end that connection.
- Saves are logged with the admin's email (`MCP: … saved … for …`).
- `/mcp/token` is the only route exempt from the cross-site form check (`src/hooks.server.ts`), which
  replaces SvelteKit's built-in one. It must never act on cookies.

## Files

Uploaded models are kept in `DATA_DIR/mcp/models` for a day; quotes as described in
[slicer-scaling.md](slicer-scaling.md). Code: [src/lib/server/mcp/](../src/lib/server/mcp/) and
[src/routes/mcp/](../src/routes/mcp/).
