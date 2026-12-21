# Amazon Account MCP

A read-only MCP server for your Amazon.com (US) account. It lets Claude, Codex or another MCP client look up your orders, order details, payment history and refunds. Each account signs in through its own Google Chrome profile on your Mac. Your Amazon password stays in Chrome and is never given to the server or the AI client.

## Prerequisites

- macOS
- Google Chrome
- Node.js 24 or later
- For remote hosting only: a Cloudflare account with a domain, and Docker to build the container image

Install dependencies from the project directory:

```sh
npm ci
```

## 1. Set up accounts

Enroll each Amazon account under a short lowercase alias, such as `personal`:

```sh
npm run setup:us -- personal
```

A Chrome window opens. Sign in to Amazon there. Setup checks that Your Orders loads, saves the profile and closes Chrome. To add another account, run setup with a new alias (for example `npm run setup:us -- work`) and sign in with that account.

- **Session expired?** If a tool returns `sign_in_required`, run the same command again with the same alias.
To try remote setup from another computer with SSH access to the MCP host,
run this on that computer and leave the SSH session open.

```sh
ssh -L 127.0.0.1:4318:127.0.0.1:4318 your-mcp-host
npm run setup:us -- personal --remote
```

Run the second command from the project directory in the SSH session. Open
the temporary link printed in that terminal in a browser on your computer.
Click inside the remote Chrome view to sign in and complete any MFA prompt.
The link closes when Your Orders loads or the three-minute setup window ends.
Check the terminal for the enrollment result. Keep the link private.

- **Check an account:** `npm run setup:us -- personal --check`
- Quit any Chrome window already using that profile before you run setup.
- Profiles are stored in `~/Library/Application Support/Amazon Account MCP/<alias>`.

## 2. Connect a client

### Local: Claude Desktop, Claude Code or Codex on the same Mac

The server uses stdio and needs `AMAZON_MCP_MODE=us`. Use the full path to your `node` binary (`which node`) and to `src/server.ts`.

Claude Code:

```sh
claude mcp add amazon --env AMAZON_MCP_MODE=us -- "$(which node)" "$PWD/src/server.ts"
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.amazon]
command = "/path/to/node"
args = ["/path/to/amazon-tools/src/server.ts"]
env = { AMAZON_MCP_MODE = "us" }
```

Claude Desktop can install the server as an extension instead. Build it with `npm run package:claude`, then install `dist/amazon-account-mcp.mcpb` from **Settings → Extensions → Advanced settings → Install Extension**.

### Remote: claude.ai, Claude mobile or Codex on another machine

The remote connector runs on Cloudflare at `https://amazon-mcp.aaronsapp.dev`. A Worker
checks the Cloudflare Access sign-in and forwards `/mcp` and `/setup` to a Linux container
running this server with Chromium. Nothing runs on your Mac.

- **Access:** a hostname-wide Access application with Managed OAuth protects `/mcp` and the
  OAuth discovery documents. A second Access application covers `/setup` and `/setup/*` for
  browser sign-in. The Worker verifies the Access JWT for the matching application before it
  starts the container, and the server verifies it again.
- **Per-user profiles:** each Cloudflare Access identity gets its own profile directory, so
  people only see the Amazon accounts they enrolled.
- **Persistence:** the container stops after 15 idle minutes. About 20 seconds after
  activity stops, the Worker archives the profile directory (without browser caches),
  encrypts it with AES-256-GCM and stores it in the private `amazon-mcp-profiles` R2 bucket.
  A new container restores it before serving its first request, including after an image
  upgrade. If a restore fails, the Worker stops backing up so it can't overwrite the
  saved profiles.

#### Connect an Amazon account

Open `https://amazon-mcp.aaronsapp.dev/setup`, sign in through Cloudflare Access, accept the
notice and click **Connect Amazon**. Complete the Amazon sign-in, including any
verification code, in the remote browser view and wait for the result. Sign in to the same
Amazon account again to renew an expired session. Use the `remove_account` MCP tool to
remove an account after the user confirms.

Amazon's password step requests a passkey. Headless Chromium draws no passkey dialog but
still treats it as modal, which would block every click and key press in the remote view, so
setup attaches an empty virtual authenticator that declines the request.

#### Add the connector

Use the URL `https://amazon-mcp.aaronsapp.dev/mcp`. Each client opens a browser to sign in
with Cloudflare Access:

- **claude.ai:** go to **Settings → Connectors → Add custom connector**, enter the URL, and
  leave authentication on OAuth.
- **Codex:** add the server, then run `codex mcp login amazon`:

  ```toml
  [mcp_servers.amazon]
  url = "https://amazon-mcp.aaronsapp.dev/mcp"
  ```

- **Claude Code:** run `claude mcp add --transport http amazon https://amazon-mcp.aaronsapp.dev/mcp`,
  then authenticate with `/mcp`.

#### Deploy

Deploy from the project directory with the Cloudflare CLI:

```sh
AMAZON_MCP_ACCESS_AUD=<MCP application AUD> \
AMAZON_MCP_SETUP_ACCESS_AUD=<setup application AUD> \
npx cf deploy --containers-rollout immediate
```

Without `--containers-rollout immediate`, Cloudflare starts a new image on about 10% of new
containers first, so the single container can keep starting on the previous image. Set the
backup key once with `npx cf workers secrets update`, as `PROFILE_BACKUP_KEY` holding 32
random bytes in base64 (`openssl rand -base64 32`). Changing or losing the key makes the
saved profiles unreadable, so everyone signs in again.

#### Debug the remote sign-in locally

`npm run debug:setup` builds the same Linux image and runs the remote sign-in view on this
Mac. Open the printed `http://127.0.0.1:4318/#…` link. The port is published only on
loopback, and the throwaway profile disappears when you press Ctrl-C.

#### Self-host behind a Cloudflare Tunnel

`node src/server.ts --http` still runs the same HTTP server on `127.0.0.1:4318` with Google
Chrome profiles on a Mac. Set `AMAZON_MCP_MODE=us`, `AMAZON_MCP_ACCESS_TEAM_DOMAIN`,
`AMAZON_MCP_ACCESS_AUD`, and, for browser setup, `AMAZON_MCP_SETUP_ORIGIN` and
`AMAZON_MCP_SETUP_ACCESS_AUD`, then route `/mcp` and `/setup(/.*)?` to it through a
Cloudflare Tunnel. Requests sent straight to `127.0.0.1:4318` are always rejected.

## Tools

| Tool | What it returns |
| --- | --- |
| `list_accounts` | Enrolled aliases. |
| `list_orders` | Orders in a purchase-date window, with item titles, ASINs and quantities. |
| `get_order` | Shipments, items, sellers, prices and charge totals for one order. It never returns addresses or card numbers. |
| `list_transactions` | Payment history in a date window: amounts, status, order numbers and card name, without card digits. |
| `find_refunds` | Refunds by issue date, optionally filtered by amount. |

Results are paginated. To get the next page, pass back `nextCursor` with the same arguments. Cursors expire after 10 minutes.

The server only reads. It visits order history, order details, payment history and your profile in headless Chrome with JavaScript turned off. Its only POST request is the one Amazon's payment-history page uses to load older transactions.

## Development

Without `AMAZON_MCP_MODE=us`, the server runs against a synthetic fixture site, so you can test it without an Amazon account:

```sh
npm run fixture             # keep running
npm run setup -- personal   # in another terminal, choose "Account one"
```

Run checks with `npm run typecheck` and `npm test`.
