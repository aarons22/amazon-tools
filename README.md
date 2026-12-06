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

In HTTP mode, the server listens on `http://127.0.0.1:4318/mcp`. Every request must carry an access key. Put a Cloudflare Tunnel in front of it to reach it from the internet.

**Create the access key** (64 hex characters, readable only by you):

```sh
(umask 077; openssl rand -hex 32 > ~/Library/Application\ Support/Amazon\ Account\ MCP/connector-token)
```

**Start the server** on the Mac that holds the Chrome profiles:

```sh
AMAZON_MCP_MODE=us node src/server.ts --http
```

Anyone with the connector key can use every enrolled account. To add an account, run `npm run setup:us -- <alias>` on the Mac. As soon as setup succeeds, the account appears in `list_accounts` without a server restart or client reconnect.

If you are upgrading an existing server, remove `AMAZON_MCP_ACCOUNTS` (or `AMAZON_MCP_ACCOUNT`) from its launch configuration and restart it once to load the new code.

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

The second rule exposes only the connector icon, which clients like claude.ai show next to the tools.

Start it with `cloudflared tunnel --config ~/.cloudflared/amazon-mcp.yml run`.

**Add the connector** using the URL `https://amazon-mcp.example.com/mcp` and the header `Authorization: Bearer <access key>`:

- **claude.ai:** go to **Settings → Connectors → Add custom connector** and enter the URL and access key.
- **Codex:** add the following to `~/.codex/config.toml`, and set `AMAZON_MCP_TOKEN` to the key in your environment:

  ```toml
  [mcp_servers.amazon]
  url = "https://amazon-mcp.example.com/mcp"
  bearer_token_env_var = "AMAZON_MCP_TOKEN"
  ```

- **Claude Code:** run
  `claude mcp add --transport http amazon https://amazon-mcp.example.com/mcp --header "Authorization: Bearer $AMAZON_MCP_TOKEN"`

Tips:

- Only route `/mcp` through the tunnel, as the config above does. The server itself accepts only `/mcp`, and it rejects browser requests from any origin other than claude.ai or claude.com.
- To keep the server and tunnel running after you log out or restart, run each as a `launchd` agent in `~/Library/LaunchAgents` with `RunAtLoad` and `KeepAlive` set. Set `AMAZON_MCP_MODE` to `us` in the server agent's `EnvironmentVariables`. Restart an agent with `launchctl kickstart -k gui/$(id -u)/<label>`.
- To revoke access, replace the key in `connector-token`, then restart the server.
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
