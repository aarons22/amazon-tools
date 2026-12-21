# Amazon Account MCP

A read-only MCP server for your Amazon.com (US) account. It lets Claude, Codex or another MCP client look up your orders, order details, payment history and refunds. Each account signs in through its own Google Chrome profile on your Mac. Your Amazon password stays in Chrome and is never given to the server or the AI client.

## Prerequisites

- macOS
- Google Chrome
- Node.js 24 or later
- For remote access only: a Cloudflare account with a domain, and `cloudflared` (`brew install cloudflared`)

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

### Linux container for the Cloudflare migration

Build the Linux image with `docker build --platform linux/amd64 -t amazon-mcp .`.
The image runs Node and Playwright Chromium as a non-root user and keeps its
profile directory at `/var/lib/amazon-mcp`. For a local smoke test, pass the
Access environment variables from the HTTP setup below, publish port 4318 to
loopback, and attach a Docker volume at that directory. An unauthenticated
request to `/mcp` should return HTTP 401.

The Cloudflare pilot lives at `amazon-mcp-preview.aaronsapp.dev`. Create an
owner-only Access application for the hostname with Managed OAuth and a second
browser Access application matching `/setup` and `/setup/*`. Deploy with
`AMAZON_PILOT_MCP_AUD` and `AMAZON_PILOT_SETUP_AUD` set to their audience tags
using `npx cf deploy --containers-rollout immediate`. Without that flag, Cloudflare
rolls a new image out to about 10% of new containers first, so the pilot can keep
starting on the previous image.

1. Open `/setup` and sign in to Amazon. The pilot keeps profiles in the Cloudflare
   container. It enrolls separately from the Mac-hosted service.
2. Add the pilot's `/mcp` URL to Claude as a custom OAuth connector and verify
   an order read.
3. Open `/setup/pilot` to snapshot and replace the running container. Repeat
   the order read before signing in again.

The test checkpoint is single-use. An ordinary idle stop can discard the
pilot profile. A production deployment still needs durable storage across
restarts and image upgrades, plus a policy for deleting historical copies of
removed sessions.

### Remote: claude.ai, Claude mobile or Codex on another machine

In HTTP mode, the server listens on `http://127.0.0.1:4318/mcp` behind a Cloudflare Tunnel. Cloudflare Access protects the hostname: clients sign in through Access with OAuth, and the server accepts only requests that carry a valid Access JWT (`Cf-Access-Jwt-Assertion`) for its application. There is no shared key.

**Expose it with Cloudflare Tunnel:**

```sh
cloudflared tunnel login
cloudflared tunnel create amazon-mcp
cloudflared tunnel route dns amazon-mcp amazon-mcp.example.com
```

Then create `~/.cloudflared/amazon-mcp.yml`:

```yaml
tunnel: <tunnel-id>
credentials-file: /Users/<you>/.cloudflared/<tunnel-id>.json
ingress:
  - hostname: amazon-mcp.example.com
    path: ^/mcp$
    service: http://127.0.0.1:4318
  - hostname: amazon-mcp.example.com
    path: ^/(favicon\.ico|favicon\.svg|icon\.png|apple-touch-icon\.png)$
    service: http://127.0.0.1:4318
  - service: http_status:404
```

Start it with `cloudflared tunnel --config ~/.cloudflared/amazon-mcp.yml run`.

**Protect it with Cloudflare Access:**

1. Create a self-hosted Access application for the whole hostname (`amazon-mcp.example.com`, not just `/mcp`, so Access can serve the OAuth discovery documents under `/.well-known/`).
2. Attach an Allow policy that includes only your email.
3. Under **Advanced settings**, turn on **Managed OAuth** with dynamic client registration. Allow localhost and loopback clients (Codex, Claude Code) and add `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback` as allowed redirect URIs. A 15-minute access token with a 2-week grant session means you sign in about every two weeks.
4. Copy the application's **Application Audience (AUD) tag**.

**Start the server** on the Mac that holds the Chrome profiles:

```sh
AMAZON_MCP_MODE=us \
AMAZON_MCP_ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com \
AMAZON_MCP_ACCESS_AUD=<aud tag> \
node src/server.ts --http
```

#### Browser enrollment on the MCP hostname

Open `https://amazon-mcp.aaronsapp.dev/setup`, sign in through Cloudflare Access,
and click **Connect Amazon**. Sign in to the same Amazon account to renew its session.
Complete the Amazon sign-in in the remote Chrome view and wait for the
enrollment result.

To enable the route, create a separate self-hosted Access application covering
both `amazon-mcp.aaronsapp.dev/setup` and `amazon-mcp.aaronsapp.dev/setup/*`.
Give it an Allow policy for the specific administrator identity and use
standard browser sign-in. Keep the existing hostname-wide MCP Access
application and Managed OAuth configuration for discovery and `/mcp`.

Add this ingress rule before the tunnel's fallback rule:

```yaml
  - hostname: amazon-mcp.aaronsapp.dev
    path: ^/setup(/.*)?$
    service: http://127.0.0.1:4318
```

Set `AMAZON_MCP_SETUP_ORIGIN=https://amazon-mcp.aaronsapp.dev` and
`AMAZON_MCP_SETUP_ACCESS_AUD` to the setup application's audience tag when
starting the US HTTP server. The setup audience must differ from the MCP
audience. Restart the server and tunnel after changing their configuration.

Remote profiles are scoped to the signed-in Cloudflare Access user across
`/setup` and `/mcp`. Both Access applications must allow a user for that
person to enroll and use accounts. To make existing local profiles available
to their owner remotely, set `AMAZON_MCP_LEGACY_OWNER_EMAIL` to the owner's
verified Cloudflare Access email. Other users start with an empty profile
directory. Local CLI setup uses the local profile directory.

Use the `remove_account` MCP tool to remove one account after the user
confirms. It deletes the saved session from this service.

**Add the connector** using the URL `https://amazon-mcp.example.com/mcp`. Each client opens a browser to sign in with Cloudflare Access:

- **claude.ai:** go to **Settings → Connectors → Add custom connector**, enter the URL, and leave authentication on OAuth.
- **Codex:** add the server, then sign in:

  ```toml
  [mcp_servers.amazon]
  url = "https://amazon-mcp.example.com/mcp"
  ```

  ```sh
  codex mcp login amazon
  ```

  Adding the server in the Codex app's **Connect to a custom MCP** form doesn't start the sign-in. Run `codex mcp login amazon`, or use the server's sign-in action in **Settings → MCPs**. Codex keeps the OAuth token itself, so no headers or token files are needed. `codex mcp list` shows `OAuth` once you are signed in, and `codex mcp logout amazon` signs out.

- **Claude Code:** run `claude mcp add --transport http amazon https://amazon-mcp.example.com/mcp`, then authenticate with `/mcp`.

Tips:

- Only route `/mcp` and the icons through the tunnel, as the config above does. The server rejects browser requests from any origin other than claude.ai or claude.com.
- To keep the server and tunnel running after you log out or restart, run each as a `launchd` agent in `~/Library/LaunchAgents` with `RunAtLoad` and `KeepAlive` set. Put the `AMAZON_MCP_*` variables in the server agent's `EnvironmentVariables`. Restart an agent with `launchctl kickstart -k gui/$(id -u)/<label>`.
- To revoke access, change the Access policy or revoke the user's sessions in Cloudflare Zero Trust.
- A client that is signed in but gets `401 Cloudflare Access sign-in required` from the server is reaching it without a valid Access JWT. Check that the `AMAZON_MCP_ACCESS_AUD` value matches the Access application's AUD tag. Requests sent straight to `127.0.0.1:4318` are always rejected.
- The icons sit behind Access too, so clients that load them without signing in may not show them. The server also includes its icon when a client connects.
- The Mac must be awake for remote requests to work.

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
