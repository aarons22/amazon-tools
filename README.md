# Amazon Account MCP

A read-only MCP server for Amazon.com (US) accounts. It lets Claude, Codex or another MCP client look up your orders, order details, payment history and refunds.

It runs on Cloudflare at `https://amazon-mcp.aaronsapp.dev`. You connect an Amazon account once in a browser, and AI clients sign in with Cloudflare Access. Your Amazon password goes only to Amazon's sign-in page and is never given to the server or the AI client.

## How it runs

```
browser (/setup) or AI client (/mcp)
  → Cloudflare Access          GitHub or Google sign-in; OAuth for AI clients
  → Worker "amazon-mcp"        checks the Access token, forwards /mcp and /setup only
  → Durable Object             starts the container, restores and backs up profiles
  → Container                  this Node server and headless Chromium (Dockerfile)
  → R2 "amazon-mcp-profiles"   encrypted backup of every profile
```

- **Access:** a hostname-wide Access application with Managed OAuth protects `/mcp` and the
  OAuth discovery documents. A second Access application covers `/setup` and `/setup/*` for
  browser sign-in. Both use the shared "MCP users (GitHub or Google)" policy. The Worker
  verifies the Access JWT for the matching application before it starts the container, and
  the server verifies it again.
- **Per-user profiles:** each Cloudflare Access identity gets its own profile directory under
  `/var/lib/amazon-mcp`, so people only see the Amazon accounts they connected.
- **One container:** all requests go to a single container (`standard-2`). It stops after 15
  idle minutes and its disk is discarded.
- **Persistence:** about 20 seconds after activity stops, the Worker archives the profile
  directory (without browser caches), encrypts it with AES-256-GCM and stores it in the
  private `amazon-mcp-profiles` R2 bucket. A new container restores it before serving its
  first request, including after an image upgrade. If a restore fails, the Worker stops
  backing up so it can't overwrite the saved profiles.

## Connect an Amazon account

Open `https://amazon-mcp.aaronsapp.dev/setup`, sign in through Cloudflare Access, accept the
notice and click **Connect Amazon**. Complete the Amazon sign-in, including any verification
code, in the remote browser view and wait for the result. Sign in to the same Amazon account
again to renew an expired session. Use the `remove_account` MCP tool to remove an account
after the user confirms.

The remote view is screenshots of headless Chromium in the container. Your clicks and key
presses are sent to the container and replayed there.

Amazon's password step requests a passkey. Headless Chromium draws no passkey dialog but
still treats it as modal, which would block every click and key press in the remote view, so
setup attaches an empty virtual authenticator that declines the request.

## Add the connector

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

## Tools

| Tool | What it returns |
| --- | --- |
| `list_accounts` | Connected accounts, with aliases and display names. |
| `remove_account` | Removes one account and deletes its saved profile, after the user confirms. |
| `list_orders` | Orders in a purchase-date window, with item titles, ASINs and quantities. |
| `get_order` | Shipments, items, sellers, prices and charge totals for one order. It never returns addresses or card numbers. |
| `list_transactions` | Payment history in a date window: amounts, status, order numbers and card name, without card digits. |
| `find_refunds` | Refunds by issue date, optionally filtered by amount. |
| `search_products` | One page of Amazon search results without sponsored listings: ASIN, title, image, price, list price, Prime, rating, recent purchases and delivery lines for the account's default address. |
| `get_product` | One product by ASIN or amazon.com link: title, all product images, rating and each buying option with price, stock, ships from, sold by and delivery options. It never returns the delivery address. |

Results are paginated. To get the next page, pass back `nextCursor` with the same arguments. Cursors expire after 10 minutes.

The server only reads. It visits order history, order details, payment history, your profile, search results and product pages in headless Chromium with JavaScript turned off. Its only POST request is the one Amazon's payment-history page uses to load older transactions.

Search and product pages are the pages Amazon guards most closely against bots. They load in the signed-in session with the server's own `Agent/AmazonAccountMCP` user agent, and each account may load 20 of them every 10 minutes. Past that, or if Amazon shows a robot check, the tool returns an error instead of retrying.

## Deploy

Requirements: Node.js 24 or later, Docker, and the Cloudflare CLI signed in to the account.
`npx cf deploy` builds the container image from the `Dockerfile` with Docker and pushes it to
Cloudflare. Docker is not involved once the image is running on Cloudflare.

```sh
npm ci
AMAZON_MCP_ACCESS_AUD=<MCP application AUD> \
AMAZON_MCP_SETUP_ACCESS_AUD=<setup application AUD> \
npx cf deploy --containers-rollout immediate
```

Without `--containers-rollout immediate`, Cloudflare starts a new image on about 10% of new
containers first, so the single container can keep starting on the previous image. A running
container keeps its image until it stops, so the first request after a deploy backs up the
profiles, stops it and starts the new image. It waits if a sign-in is in progress or the backup
fails. Set the
backup key once with `npx cf workers secrets update`, as `PROFILE_BACKUP_KEY` holding 32
random bytes in base64 (`openssl rand -base64 32`). Changing or losing the key makes the
saved profiles unreadable, so everyone signs in again.

## Debug the remote sign-in locally

`npm run debug:setup` builds the same Linux image and runs only the remote sign-in view on
this computer with Docker. Open the printed `http://127.0.0.1:4318/#…` link. The port is
published only on loopback, and the throwaway profile disappears when you press Ctrl-C. It
does not connect to the Cloudflare container or its profiles.

## Development

Run checks with `npm run typecheck` and `npm test`. The tests run the MCP tools against a
synthetic Amazon site (`test/fixture.ts`) with `AMAZON_MCP_MODE=fixture` and use the Google
Chrome installed on the machine.
