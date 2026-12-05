# Amazon account MCP

A local, read-only Amazon account MCP using installed Google Chrome. It starts in synthetic mode by default. Amazon.com US live mode supports account listing and order history.

## Install in Claude Desktop

Install `dist/amazon-account-mcp.mcpb` from **Settings → Desktop app → Extensions → Advanced settings → Install Extension**. It uses the local Amazon.com US profiles already enrolled on this Mac and starts the server when Claude needs it. Google Chrome must be installed. Amazon credentials stay in Chrome.

If the bundle is missing, run `npm ci` and `npm run package:claude` from the project directory to build it. The bundle contains the server’s JavaScript and dependencies. Claude Desktop supplies Node.js.

For a new or expired account, run the Amazon.com US setup command below. The extension picks up the profile the next time Claude calls a tool.

## Try it on macOS

Install Node.js 24+ and Google Chrome, run `npm ci`, then start the fixture site with `npm run fixture`. Keep that terminal running. In another terminal run `npm run setup -- personal`, and choose **Account one** in Chrome. Setup verifies the signed-in account, saves the profile and closes Chrome automatically. Running setup again with a valid enrolled profile finishes without prompting for sign-in. Repeat with another alias and **Account two** to verify isolation. Reuse the same alias and synthetic account to refresh an expired session.

Point a local MCP client at the absolute path to your Node executable and pass the absolute path to `src/server.ts` as its sole argument. The default fixture origin is `http://127.0.0.1:4317`. If you use a different fixture port, set `AMAZON_FIXTURE_ORIGIN` for both setup and the MCP client. The MCP server uses stdio.

| Tool | Example arguments |
| --- | --- |
| `list_accounts` | `{}` |
| `list_orders` | `{"account":"personal","purchaseWindow":{"from":"2026-09-01","to":"2026-12-31"}}` |
| `get_order` | `{"account":"personal","orderId":"111-1111111-1111111"}` |
| `find_refunds` | `{"account":"personal","refundWindow":{"from":"2026-12-01","to":"2026-12-31"},"purchaseWindow":{"from":"2026-09-01","to":"2026-12-31"}}` |

Pass the returned `nextCursor` as `cursor` with the same filters. A populated `retryCursor` identifies a batch with an unavailable order detail page. Restart the query if the server restarted or the cursor expired. The December refund in the fixture belongs to a September order.

Profiles and account bindings live under `~/Library/Application Support/Amazon MCP Fixtures` by default. Set `AMAZON_FIXTURE_HOME` for both setup and the server to use a different directory. To reset synthetic state, stop the server and setup browsers before removing that fixture directory. The directory must contain only synthetic sessions.

Run `npm run typecheck` and `npm test` to exercise the Chrome profile and MCP subprocess flows. The tests start their own fixture servers on ephemeral loopback ports.

## Amazon.com US live mode

Run `npm run setup:us -- personal` to open the dedicated Chrome profile. Sign in directly in Chrome if prompted. Setup verifies Your Orders and binds the alias to a local hash of the account’s own Amazon profile ID. It closes Chrome automatically. To verify a previously enrolled account after reopening Chrome, run `npm run setup:us -- personal --check`.

In your MCP client, set `AMAZON_MCP_MODE=us` for the Node process running `src/server.ts`. Live mode offers `list_accounts` and `list_orders`. For example, call `list_orders` with:

```json
{"account":"personal","purchaseWindow":{"from":"2026-01-01","to":"2026-12-31"}}
```

Pass `nextCursor` back with the same account and dates to continue. The response names the year and page checked. A page can have no matching orders while still returning a continuation. Order details, returns and refunds are available in synthetic mode while their live adapters are in development.

To add another account, run setup with a new alias, for example `npm run setup:us -- work`. The server sends these steps to the client as MCP instructions, so Claude can explain them when asked.

`node src/server.ts --http` serves claude.ai only the aliases listed in `AMAZON_MCP_ACCOUNTS`, comma-separated, such as `personal,work`. A single `AMAZON_MCP_ACCOUNT` still works. After enrolling a new account, add its alias to that variable and restart the server.

Live Chrome data is stored separately at `~/Library/Application Support/Amazon Account MCP/<alias>`. Quit any Chrome instance already using that profile before setup. If the tool reports `sign_in_required`, run setup for the same alias again.
