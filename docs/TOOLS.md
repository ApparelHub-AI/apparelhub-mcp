# Tool reference

The full tool surface (v1). Call `tools/list` from your agent for the live JSON schemas; this is
the human-readable summary. Read tools are read-only; mutating tools default to safe behavior
(draft not live, dry-run, pricing floors) as noted.

## Read

| Tool | Summary |
|---|---|
| `list_my_workspaces` | The workspaces this account can act in, each with its uuid. Resolve a client/brand name to the uuid the other tools scope with. |
| `list_my_stores` | Stores with their fulfillment providers + connected sales channels. Providers carry `ships_to` when they deliver only to some countries; a store carries `shipping_warnings` when a channel sells to countries a provider cannot reach. |
| `list_my_designs` | Generated design images (newest first). |
| `get_design_collection` | The other designs from the same generation (a `concepts` set), with the product name and description the model wrote for each, and a warning for any that will print with their background. Empty for an ordinary design. |
| `list_my_products` | Products with fulfillment + channel sync status (optionally per store). |
| `list_my_orders` | Recent orders across channels. |
| `get_order_details` | One order: line items, payment + fulfillment status, shipments. A held order carries `hold_details` (code `destination_unsupported` = going to a country its provider cannot deliver to; never sent, never charged) and, when a move is allowed, `suggested_reroute`. |

## Catalog

| Tool | Summary |
|---|---|
| `browse_catalog` | Browse one provider's catalog (Printful, Printify, Gelato, Toolbox POD, ...) for garments. Garments carry `ships_to` when they deliver only to some countries. |
| `get_garment_details` | Variant matrix, print templates, pricing floor, quality tier. Surfaces the BC 3001 AQUA-vs-Navy variant warning. |
| `recommend_garment` | Knowledge-based garment pick + rationale + alternatives (BC 3001 vs Comfort Colors, budget vs premium). |

## Design

| Tool | Summary |
|---|---|
| `design_apparel` | **Atomic.** Generate a design with the rules baked in (solid-green background prompt, transparency keying, optional text check). Streams progress. Each design carries the platform's `design_intent`, `print_ready` and `prompt_improvement`; `needs_transparency: false` marks the design as all-over so it is not keyed. |
| `iterate_design` | img2img variation of an existing design (Nano Banana / OpenAI only). |
| `generate_image` | *(split)* Generate a design image; handles the async slow-model poll. The platform decides the background from the prompt (isolated artwork comes back transparent, a full scene is left as written) and the result reports it in `design_intent`, `print_ready` and `background_state`. Opt out with `auto_key: false` (as written, nothing removed) or `prompt_improvement: "skip"` (keep your wording when the prompt names the product). Returns the platform's `prompt_improvement` (a `brand_brief` issue means the prompt is a whole brand; `improved_prompt` is one design extracted from it). `concepts` asks one generation for a themed set (Nano Banana only, capped at 7, one generation credit); read the rest with `get_design_collection`. |
| `process_transparency` | *(split)* Key the background to true RGBA + upload (server-side Python/Pillow). A design that already has a transparent background is cropped and sized, not keyed again. Auto-recovers in green-dominance mode when the model produced a tinted/muted green instead of pure #00FF00; `background_mode` (`auto`/`box`/`dominance`) + `force` pin the strategy. |
| `verify_design_text` | *(split)* Read text via local OCR (tesseract) so the agent can confirm spelling. Advisory. |

## Product

| Tool | Summary |
|---|---|
| `ship_product` | **Atomic.** Design → mockup → create → variants → associate → sync (fulfillment then channels, draft). Enforces pricing floors + variant guards. Streams progress. |
| `update_product` | Update name/description/price. |
| `set_product_images` | Set an existing listing's images: attach, reorder, choose the cover. The list REPLACES the gallery, and order decides what survives a channel's image cap. Version-checked, so a concurrent change is refused rather than overwritten. |
| `delete_product` | Hard delete (default) or archive. |
| `create_product` | *(split)* Create the product shell with correct field names + pricing floor. |
| `add_variants` | *(split)* Resolve + add variants; warns on the AQUA-vs-Navy trap. |
| `sync_to_fulfillment` | *(split)* Sync to Printful/Printify (do this before channels). |
| `sync_to_channel` | *(split)* Sync to one sales channel. Draft by default. |

## Systems of action

Mutating tools **default to a dry run**; applying only takes safe actions.

| Tool | Summary |
|---|---|
| `analyze_what_works` | Own-account insights: best seller, top channel, average order value. Read-only. |
| `auto_optimize_listings` | Flag no-sales products to pause; applies as archive (never delete). |
| `cascade_price_change` | Change price once; cascades to variants and (with a store) re-syncs channels. |
| `recover_from_outage` | Diagnose failed fulfillment/channel syncs and retry them when applied. |

## Safety

| Tool | Summary |
|---|---|
| `verify_design_quality` | Local QC gate: alpha channel, clean corners, white pre-multiply, resolution, detected text → 0-100 score + issues. Needs local Python/Pillow. |
| `check_design_compliance` | Advisory trademark / prohibited-content text heuristic with a clear "not legal advice" disclaimer. |

## Orders

| Tool | Summary |
|---|---|
| `create_order` | Create a `product` order (made and shipped by the provider; needs `recipient`, variant items and `user_confirmed: true` after `estimate_order_costs`) or a `manual` bookkeeping-only record that is never fulfilled. |
| `approve_order` / `unapprove_order` | Approve an order for fulfillment, or reverse that. |
| `hold_order` | Put an order on hold (optional reason). |
| `cancel_order` | Cancel an order (also cancels the provider draft where possible). Destructive. |
| `confirm_order` | Confirm a submitted draft to production (confirm-mode stores). |
| `submit_order_to_fulfillment` | Submit an order to the fulfillment provider as a draft. |
| `check_order_status` | Poll the provider + reconcile holds/tracking for one order. |
| `reconcile_order` | Pull payment/refund/cancellation from the sales channel and push tracking to it. Returns `{reconcilable, changes, ...}`. |
| `reroute_order` | Move a destination-held order to the same design on a provider that ships there (`hold_details.suggested_reroute.product_uuid`). Only within the storefront the order came from; otherwise cancel and refund on the storefront. |
| `list_order_holds` | List an order's holds (e.g. design-approval). |
| `approve_order_hold` | Approve one hold. May return `deferred` when the provider can't flip it (with a dashboard link). |
| `request_hold_changes` | Request changes on a hold (`change_kind` minor/full_replacement + notes). |

## Fulfillment issues

Post-sale problem reports on fulfilled orders. Providers accept problem reports only in their own
dashboards, within 30 days of delivery (resolved as a free reprint or a wallet refund); these
tools compute the window, build the report, and track the claim to resolution. Evidence photos
are attached in the ApparelHub UI (multipart upload).

| Tool | Summary |
|---|---|
| `report_fulfillment_issue` | Report a defect on an order (mockup mismatch, print quality, damaged, wrong/missing item, late, lost) with the affected line items and requested resolution. |
| `list_fulfillment_issues` | One order's issues plus its report-window eligibility, or the workspace-wide inbox with status/store filters and paging. Read-only. |
| `check_fulfillment_issue` | One issue in full (items, evidence, claim tracking) plus the provider-ready problem report: copyable `summary_text` and the provider dashboard deep-link. Read-only. |
| `resolve_fulfillment_issue` | Record the provider filing (`submit_upstream`, with the claim reference), close with a `resolution_type` (`resolve`), or build a zero-charge replacement draft order (`create_replacement`). |

## Analytics

Read-only. Filters: `start`, `end`, `store`, `currency`, `workspace`.

| Tool | Summary |
|---|---|
| `analytics_summary` | Headline KPIs + prior-period deltas. |
| `analytics_timeseries` | Revenue/orders over time (`interval` day/week/month). |
| `analytics_breakdown` | Breakdown by `dimension` (product_type, product, variant, sales_channel, fulfillment_provider, hold_reason). |
| `analytics_ops` | Velocity + hold/cancel/refund rates. |
| `analytics_portfolio` | Per-client KPIs across workspaces (agency plans; 403 otherwise). |

## Collections

| Tool | Summary |
|---|---|
| `list_collections` / `get_collection` | List a store's collections, or one with its products. |
| `create_collection` / `update_collection` / `delete_collection` | Manage a collection (name + description). |
| `add_products_to_collection` / `remove_product_from_collection` | Add/remove products. |
| `sync_collection` | Sync a collection to a connected sales channel (`integration_uuid`). |

## Cross-workspace transfer

For agency accounts moving assets between client workspaces. Resolve the destination uuid with `list_my_workspaces`; pass `source_workspace` if the asset isn't in your Default workspace.

| Tool | Summary |
|---|---|
| `copy_product_to_workspace` | Non-destructive draft duplicate into another workspace. |
| `move_product_to_workspace` | Re-stamp a product's workspace (409 if store-mapped or has orders → copy instead). |
| `check_product_move` | Dry-run eligibility: `{eligible, blockers}`. |
| `copy_design_to_workspace` / `move_design_to_workspace` / `check_design_move` | Same for generated designs. |

## Workspace & team management

Agency (Enterprise) accounts only. These need an **account-wide** API key — a workspace-scoped key gets `account_wide_key_required`, and a tier without the agency feature gets `feature_unavailable`. `accept_invite` is the exception (invitee side, any tier/key). Discover uuids with `list_my_workspaces`, member public_ids / invite uuids with `list_account_members` / `list_invites`. Workspace roles: `director` | `creator` | `merchandiser` | `operator` | `viewer`.

| Tool | Summary |
|---|---|
| `create_workspace` | Create a workspace (name unique in the account). |
| `update_workspace` | Rename or archive/unarchive (Default can't be archived). |
| `delete_workspace` | Delete a workspace; stores move to Default, assignments revoked. |
| `check_workspace_deletion` | Dry-run: stores that move + members unassigned. |
| `assign_workspace_member` | Assign a member to a workspace with a role (or change it). |
| `unassign_workspace_member` | Revoke a member's workspace assignment. |
| `move_store_to_workspace` | Move a store into a workspace (owner/admin). |
| `get_role_matrix` | Workspace roles → capability matrix. |
| `get_account_overview` | Account name, your role, agency flag, seat accounting. |
| `list_account_members` | Members + per-workspace assignments (filterable, paginated). |
| `remove_member` | Remove a member from the account entirely. |
| `invite_member` | Invite by email, optionally pre-assign a workspace + role. |
| `list_invites` | Pending invites with target workspace + accept URL. |
| `revoke_invite` | Revoke a pending invite. |
| `resend_invite` | Resend a pending invite (same token, +14-day TTL). |
| `accept_invite` | Accept an invite by token (email must match). |

## Store & order management

| Tool | Summary |
|---|---|
| `get_store_settings` / `update_store_settings` | Fulfillment workflow (auto/confirm/review, approval authority, hold thresholds, notifications). |
| `create_store` / `archive_store` / `unarchive_store` / `activate_store` | Store lifecycle (new stores start closed → `activate_store`). |
| `record_order_payment` / `mark_order_no_payment` / `set_order_payment_method` | Record a payment on a manual order, or its method. |
| `sync_orders` / `estimate_order_costs` / `get_orders_summary` / `list_pending_fulfillments` | Pull orders from channels; estimate costs; dashboard summary; pending queue. |
| `archive_product` / `restore_product` | Archive a product (409 if it has pending orders) or restore it. |

## Catalog import (tracked listings)

Bring the products a merchant already sells on a connected channel into ApparelHub as tracked
listings. Read-only against the channel: nothing is written to the merchant's store, and those
products keep being fulfilled exactly as today. Tracked listings are not ApparelHub products (no
sync, price cascade or fulfilment). WooCommerce and TikTok Shop today.

| Tool | Summary |
|---|---|
| `import_channel_catalog` | Start a background import for one channel; returns the run to poll. If an import is already running for that channel, returns that run (`already_running: true`). `integration_inactive` (reconnect first) and `catalog_read_unsupported` (do not retry) come back as their own codes. |
| `get_catalog_import_run` | Run status (queued/running/completed/failed) and counts. A failed run states `error`; nothing is marked removed on a partial pass. Read-only. |
| `list_tracked_listings` | The imported listings (`scope` all/external/ours, `include_removed`, paging) plus each channel's `catalog_read` and `last_run`. Read-only. |

## API escape hatch

| Tool | Summary |
|---|---|
| `get_api_reference` | Compact index of the live agent OpenAPI spec (path, methods, summary). Optional `filter` substring. Use to discover endpoints no dedicated tool covers. |
| `api_get` | Read-only: authenticated GET to any `/agents/v1` endpoint (relative `path`, `query?`, `workspace?`). Cannot send a body or another method. |
| `api_create` | Authenticated POST to any `/agents/v1` endpoint (`path`, `query?`, `body?`, `workspace?`): creates something or runs an action. Changes data. |
| `api_update` | Authenticated PATCH (default) or PUT to any `/agents/v1` endpoint (`method?`, `path`, `query?`, `body?`, `workspace?`). Changes data. |
| `api_delete` | Authenticated DELETE to any `/agents/v1` endpoint (`path`, `query?`, `body?`, `workspace?`). Changes data; may be irreversible. |

All four are path-guarded (no host escape, no `..`), scoped to the account's own permissions, and replace the single `api_request` tool (removed in 0.23.0, #217). Prefer a dedicated tool when one exists.

## Conventions

- **Auth** is connection-level (`APPARELHUB_API_KEY`); never a tool argument.
- **Workspaces**: agency accounts pass `workspace` (a uuid) to scope reads/writes; omit for the
  Default workspace.
- **`view_url`** appears on product/order/store results — a link back into apparelhub.ai.
- **Errors** are structured: `{error: {code, message, retry_after?, suggestion?}}`. Codes are
  broad on purpose (retry vs. surface-to-user); see the error contract in the source.
- **Progress**: long tools (`design_apparel`, `ship_product`, `generate_image`, mockups) stream
  MCP progress notifications.
