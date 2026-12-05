---
title: Read-only Amazon account MCP - Plan
type: feat
date: 2026-12-05
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Read-only Amazon account MCP - Plan

## Goal Capsule

Answer “Which order was this refund for, and where does the return stand?” from the shopper’s own account. The owner should be able to check each answer against what Amazon displays.

Use a local MCP subprocess and a dedicated Chrome profile per account (KTD1–2). Build one change in four atomic units when a Git repository is available. The owner handles local sign-in and confirms whether live access is permitted. Development and verification against synthetic pages can proceed independently.

---

## Product Contract

### Summary

A client on the Mac Mini can request orders, returns and refunds for a named account. It receives structured records with dates, amounts and the links Amazon actually establishes between them.

### Problem Frame

Answering a refund question by hand can mean opening several orders across accounts. A purchase date, a return date and the date Amazon issued money can fall in different months. A plausible amount or item title alone can point to the wrong order.

### Requirements

**Account access**

- R1. Expose account reads only. Purchases, cancellations, return initiation, refund requests and account changes are outside the tool surface.
- R2. Keep credentials, authenticator codes, session cookies and browser control outside the MCP contract and its diagnostics.
- R3. Require an explicit enrolled account on every data read and preserve that account through pagination and detail lookup.

**Order and refund evidence**

- R4. Return paged order history and order detail, including the order ID, purchase date, items, quantities, currency and displayed amounts when available.
- R5. Report return progress and refund issuance independently. Preserve order-level and item-level associations at the specificity shown by Amazon.
- R6. Report the source, observation time, query coverage and missing evidence so a caller can distinguish an empty result, a partial search and an unavailable page.

### Key Decisions

- **Read-only access** (session-settled: user-directed — chosen over order placement: the owner wants account information only). Governs R1.

### Scope Boundaries

Start with the US English retail storefront as a proposed first adapter. Orders and recent refund evidence are fetched on demand. A database, background sync and notifications would add another copy of account data before there is a demonstrated need. An account with different regional pages needs its own verified adapter. Cloudflare Tunnel is a follow-up requiring a network transport, authenticated clients and per-account authorization. Keep the browser interface private if remote MCP access is added.

---

## Planning Contract

### Key Technical Decisions

- KTD1. Use one TypeScript package with the official MCP SDK, Playwright and a lockfile. A local client starts it over stdio. Reserve stdout for MCP and restrict stderr to operation names, timings and error codes. A separate local setup command handles enrollment. [MCP transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- KTD2. Use a Playwright persistent context with installed Chrome and a dedicated user-data directory per account outside the project under macOS Application Support. Chrome owns the session across restarts. A directory can have one browser owner at a time. Acquire a cross-process exclusive lock shared by setup and reads, return busy on contention, and close the browser on completion, timeout or disconnect. Exercise crash recovery without deleting a live Chromium lock. This avoids a browser daemon, cookie export and a listening DevTools port. [Playwright BrowserType](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context) · [Chrome debugging changes](https://developer.chrome.com/blog/remote-debugging-port)
- KTD3. Enrollment opens visible Chrome. The owner types the password and OTP directly on Amazon. The local setup command binds a friendly alias to a generated profile ID, marketplace and verified account identifier. Capture only a local comparison digest of a stable account marker, such as a full sign-in identity when available on an approved read page. Repeat the check before returning records and after an authentication transition. A greeting or masked identifier alone cannot establish identity. If no reliable marker exists, hold that adapter at fixture-only status until an identity check is demonstrated.
- KTD4. Implement R1 with a closed set of navigation routines. Construct known destinations from validated IDs and validate discovered targets and redirects by scheme, exact origin and vetted read route before navigation. Distinguish “view return status” from adjacent “start a return.” Allow only typed fields in results. Reject caller-supplied URLs, selectors and scripts. Treat page text as untrusted data. Tool annotations describe these limits. The routines enforce them.
- KTD5. Read one bounded page or batch per call. Keep continuations opaque, short-lived and bound to the account, filters and operation, validated by the server. An expired or lost continuation can restart the query. Keep only the profile and enrollment metadata across launches. Use synthetic page fixtures and disable tracing, screenshots, HTML dumps and network logs on real accounts.

### High-Level Technical Design

~~~mermaid
flowchart TB
    A[Local MCP client] -->|stdio| B[Typed account tools]
    B --> C[Amazon read routines]
    C --> D[Exclusive profile access]
    U[Owner at Mac Mini] --> E[Local sign-in command]
    E --> D
    D --> F[Chrome with account profile]
    F --> G[Amazon account pages]
    G -->|Displayed evidence| C
~~~

**Authentication lifecycle.** Unenrolled → local sign-in → identity verified → ready. On an expired session, return `sign_in_required`, release the profile and let the owner reopen the setup command. On identity mismatch, discard collected records and require local verification. On a robot challenge or denied automated access, stop with `access_blocked`. Ordinary MFA recovery and an automation block have different outcomes.

**Proposed MCP surface**

| Tool | Input | Result |
|---|---|---|
| `list_accounts` | None | Enrolled aliases and marketplace. Does not start Chrome or claim a session is live. |
| `list_orders` | Account, purchase window, optional cursor | One page of summaries and continuation. |
| `get_order` | Account, order ID | Items, totals, return groups and refund events observed for that order. |
| `find_refunds` | Account, refund-date window, optional amount/currency and purchase-date range, cursor | Observed events, linked orders or unresolved candidates, and search coverage. |

For reverse lookup, prefer a verified customer-visible transaction or refund history with explicit order references. If unavailable, scan a stated purchase-date range one batch at a time and let callers extend it to older orders. Expose the purchase range as an optional input for this fallback. Return the effective date filter, source, scanned range, remaining pages and completeness relative to that range. A refund with an unknown issue date remains undated. Never infer that no refund occurred solely because a purchase-window scan exhausted its pages.

Each refund event carries the displayed status, effective date and date type if known, amount in integer minor units and currency, referenced orders/items, source page type and observation time. A return can exist without a refund, and a refund can exist without a return. Keep shared totals once and preserve multiple installments. If only an order is identified, leave item attribution unknown. Amazon’s “issued” establishes what Amazon reports. Bank posting requires separate evidence.

### Access and operating risks

Amazon’s US Conditions exclude some automated extraction from the ordinary license and specify identification for agents. Confirm a permitted basis for this use before a live smoke test. Configure identification for automated requests from browser launch, verify it on a local fixture origin including redirects and subresources, and honor access blocks. A successful manual sign-in alone does not resolve this dependency. [Amazon Conditions of Use, License and Access and Agents](https://digprjsurvey.amazon.com/csad/help/node/GLSBYFE9MGKKQXXM)

A saved profile can authorize more actions than this service exposes. Restrict its directory to the service user and keep it out of Git, shared folders and diagnostic bundles. With an agent that also has unrestricted shell access under the same macOS user, the MCP interface alone cannot isolate the profile. For that deployment, keep Chrome and the server under a separate standard macOS account and grant the client only a fixed stdio launcher under that identity, without shell, file or arbitrary argument access. Install the launcher, runtime, server and dependencies in a location the agent cannot modify, including its parent directories. Launch by absolute path from a protected working directory with a clean environment. Run headed enrollment in that account’s desktop session. Validate this separation before promising host-wide credential isolation.

The sibling project’s order tests show grouped, tax-inclusive return totals, subtotal rows and refunds on older orders. Recreate those cases with invented data. The new service has no runtime dependency on the sibling scraper, its accounts, reconciliation pipeline or database.

---

## Implementation Units

### U1. Enroll an account and reopen its profile

Create `src/profile.ts`, `src/setup.ts`, `package.json` and `test/profile.test.ts`. Covers R2–3 and KTD2–3. No dependencies. Build local enrollment, alias resolution, profile locking and teardown first. Use generated directory names so input aliases cannot select filesystem paths.

1. Sign in to a synthetic account in headed setup, restart Chrome, and read the same authenticated identity.
2. Enroll two profiles with identical greetings. A swapped or unverifiable identity yields no account data.
3. Try simultaneous setup and read from separate processes. The second reports busy. Kill the first and verify a later read recovers after the browser exits.
4. Exercise expired login, missing GUI and an automation challenge. Each returns the relevant recovery outcome with no secret in captured output.

### U2. Read one order end to end over MCP

Create `src/server.ts`, `src/amazon/orders.ts`, `test/orders.test.ts` and `test/mcp.test.ts`. Depends on U1. Covers R1–4 and R6. Deliver the first usable slice with account discovery, paged orders and order detail. Validate all tool inputs before opening Chrome. Build semantic locators around identifiable page regions and require positive evidence of an empty state.

1. Start the server through a stdio client and read a known order from page two. Check totals and item quantities against the fixture.
2. Reject a foreign account cursor, malformed order ID and unrecognized tool before navigation. A changed route leading to a write page or external origin stops the read.
3. Remove the order-list region. Return a layout error. A genuine empty-history page returns an empty page.
4. Place private dummy values and instruction-like text in the fixture. Protocol output, errors and logs contain only the allowed fields. Confirm the browser never activates adjacent purchase or cancellation controls.

### U3. Trace returns and refunds to their orders

Create `src/amazon/refunds.ts`, `test/refunds.test.ts` and synthetic fixtures in `test/fixtures/`. Extend the order detail and register the bounded refund search in `src/server.ts`. Depends on U2. Covers R4–6. Validate Amazon’s distinct layouts independently and record partial coverage when a detail page fails.

1. A December refund for a September purchase can be found through a linked event or by explicitly extending purchase coverage. A December-only order scan discloses the gap.
2. Two items share a refund with tax. Emit the displayed total once. A subtotal row adds no event.
3. Two equal amounts refer to different orders. Return both candidates unless the source establishes an explicit link. Keep unique installments separate when their amounts match.
4. A return marked received has no issued amount. Preserve its status and leave issuance unknown. A standalone refund needs no fabricated return.
5. Interrupt the second detail page. Return verified results with a partial indicator and a retry position. A wrong-account redirect discards the entire call’s records.

### U4. Verify the Mac Mini workflow

Create `README.md` and `test/local-client.test.ts`. Depends on U3. Covers R1–6. Document client configuration, local sign-in, reauthentication, profile removal and the chosen macOS user boundary. Bound concurrent Chrome processes on the host with a small fixed set of cross-process slots, initially two, acquired alongside profile ownership. Release both on failure. Different profiles may run concurrently.

1. Using a real local MCP client and fixture pages, read both accounts, interrupt one request, restart the client and confirm correct account routing.
2. Three simultaneous clients cannot open more browsers than available slots. Cancellation or a crashed process eventually releases capacity.
3. When live access is permitted, compare one known order, one return and one refund against the owner’s visible pages and confirm profile reuse after restart. Record only the outcome and unsupported layouts. If live access is unavailable, report fixture verification and leave live compatibility unverified.

---

## Verification Contract

Unit tests prove parsing, matching and error semantics. A local synthetic HTTP origin with real Chrome proves request identification, navigation boundaries, profile persistence and lock behavior. A stdio-client integration test proves tool discovery and validates the exact data the agent sees. Check for private fixture values across both output streams, including browser launch failures. For an unrestricted-shell client, separately demonstrate that its OS identity cannot read the profile or run arbitrary commands as the service user. Editing the development checkout or supplying NODE_OPTIONS must have no effect on the protected service.

---

## Definition of Done

The owner can select either enrolled account, restart the client, find an order and explain a return or refund using evidence Amazon displays. Partial searches say exactly what was checked. Expired sign-in has a working local recovery path. The read-only boundary holds during failure, redirects and concurrency. The delivery records which storefront and live examples were verified, removes exploratory diagnostics and leaves real customer records outside the project.
