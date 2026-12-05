# Amazon account MCP

A local, read-only implementation against synthetic account pages. It uses installed Google Chrome and accepts only a loopback fixture origin. There is no live Amazon adapter.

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

## Amazon.com US session check

Run `npm run setup:us -- personal` to open the dedicated live Chrome profile and sign in directly in Chrome. The check closes Chrome after it recognizes Your Orders or encounters an access block. Run `npm run setup:us -- personal --check` to check the same profile after restart. The check reports status only. It does not yet enroll a verified account identity or enable live MCP tools.

Live Chrome data is stored separately at `~/Library/Application Support/Amazon Account MCP/<alias>`. Quit any Chrome instance already using that profile before running setup.
