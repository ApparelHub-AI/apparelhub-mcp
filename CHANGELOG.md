# Changelog

All notable changes to `@apparelhub/mcp-server` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The agent-facing **tool-surface** contract is versioned separately from the package (spec §10):
this package implements tool surface **v1**.

## [Unreleased]

## [0.34.0] - 2026-12-26

DTF film for merchants and print shops: the Gang Sheet Builder, film orders, and a print shop
batching its DTF jobs onto gang sheets. New tools, so claude.ai Always-allow must be granted for them.

### Added
- `build_gang_sheet`, `check_gang_sheet`, `preview_gang_sheet`, `export_gang_sheet`: lay designs from
  the workspace onto a DTF gang sheet, check them (real transparency, resolution at the placed size,
  fine detail, spacing, and spelling read by the platform), preview on a checkerboard and on a dark
  garment, and export a 300 dpi RGBA PNG print file for the merchant's own film supplier.
  `export_gang_sheet` refuses on error findings and only exports past warnings with
  `confirm_warnings` after the user agrees; the print-file link is signed and short-lived.
  `check_gang_sheet` can also OCR each design locally (`local_text_check`).
- `get_film_offerings`, `quote_film_order`, `order_gang_sheet`, `list_film_orders`, `get_film_order`:
  order DTF film (an exported gang sheet or a single transfer) from the merchant's print shop.
  `order_gang_sheet` spends money: it refuses without `merchant_confirmed: true`, takes a
  `client_reference` so a retry never places a second order, and returns the findings and the quote
  when the shop refuses or wants confirmation.
- `list_film_prices`, `set_film_price`, `delete_film_price`: a print shop's agent keeps the shop's
  film prices.
- `batch_dtf_jobs`: a print shop that presses with DTF lays its accepted DTF jobs onto gang sheets
  so they print together. `preview` shows the sheets and the numbered index (which transfer belongs
  to which order line) and changes nothing; `batch` makes the sheets and moves those jobs to
  in_production; `list` and `get` show batches; `unbatch` undoes a batch that isn't printed yet;
  `mark_printed` marks it printed; `export` queues the 300 dpi print file and `get` then returns a
  short-lived signed link. Garment DTF jobs only; batch print files don't count against the shop's
  gang sheet exports.

## [0.33.0] - 2026-12-25

### Added
- `get_print_shop`: for the shop itself, `pending_transfer` shows a waiting transfer of the shop to
  another account (masked target email, expiry and `accept_after`, the earliest the other account can
  accept), or null. Read-only. The description points the shop to the "This wasn't us" link in the
  transfer email, which stops a transfer it didn't expect. The description changed, so claude.ai Always-allow must be re-granted once.

## [0.32.1] - 2026-12-21

Fixes two gaps found by an end-to-end run of a print shop's client agent placing an order with
only these tools. Descriptions changed, so claude.ai Always-allow must be re-granted once.

### Fixed
- `add_variants`: a variant without `price` now gets the product's own price. The schema always made
  `price` optional, but the tool sent none and the platform refused the variant ("Name and Price are
  required"), on every provider. A product with no price fails with a clear ask before anything is
  posted.
- `get_product`: each variant now carries `variant_uuid`, the id `create_order` takes as
  `items[].variant_uuid`. Before, an agent following `create_order`'s own instruction ("get variant
  uuids from the product") could not find it.

### Added
- `get_garment_details`: a print shop garment's variants carry `suggested_retail` when the shop set
  its own price for the style. `create_product` and `get_garment_details` say to use it for the
  product price unless the user says otherwise.

## [0.32.0] - 2026-12-18

A print shop's own agent can work its production queue, and a print shop's clients see where
its fulfillment reaches. New tools and changed descriptions, so claude.ai Always-allow must be
re-granted once after this release.

### Added
- `list_production_jobs`, `get_production_job`, `update_production_job`, `ship_production_jobs`: for a
  print shop account. List the queue (by state), open a job (the buyer's ship-to and the print files as
  the signed, short-lived links the platform returns), move a job (accept, start, printed,
  ready_for_pickup, picked_up, problem, resume, cancel; problem and cancel need a reason), and ship jobs
  in one parcel with a tracking number. Shipping is safe to retry: jobs already shipped with the same
  tracking number are left as they are, and one shipped with a different number is refused.
  `update_production_job` doesn't ship; `ship_production_jobs` does.
- `get_product`: one product in full, including `fulfillment_constraints` for a product made on a print
  shop's blank (where the shop ships, pickup only, turnaround, print methods, ready-made notes).

### Changed
- `sync_to_channel` and `ship_product` pass through `fulfillment_warnings` when a product's fulfillment
  can't reach all of a channel's buyers (a print shop that ships to some regions only, or is pickup
  only). The listing still goes through; orders outside that reach are held.
- `check_setup_readiness`: the description says a print shop store carries `constraints`.

## [0.31.0] - 2026-12-16

### Added
- `update_print_shop_settings`: a print shop sets where it ships, its turnaround, pickup-only and the
  pickup address, and its production email. A new production email is confirmed by
  email before job mail uses it (`production_email_pending`). New tool: grant it once in claude.ai.

## [0.30.1] - 2026-12-16

### Changed
- `find_garments` / `get_garment_details`: a print shop's blank now carries `partner_shop: true` and
  `print_methods`, the exact values `create_product` / `update_product` accept as `print_method`.
  Not present for other providers. No tool description changed.

## [0.30.0] - 2026-12-16

Print shop clients. Tool descriptions change, so claude.ai Always-allow
must be re-granted once after this release.

### Added
- `connect_print_shop {store_uuid, workspace?}`: connect a store to the account's linked local
  print shop. No token: the shop's provider is found by the shop's name (or the client's single
  allowed provider) and attached; it never guesses another provider
  (`not_a_print_shop_client`, `print_shop_provider_not_found`).
- `get_print_shop`: whether the account is a print shop, a client of one, or neither; the shop's
  name, its own white-label address `host_url`, and a client's allowed providers.
- `get_order_details`: a print shop order carries `expected_ship_by` (UTC; null when the shop set
  no turnaround).

### Changed
- `recommend_garment`: for a print shop's client, recommends from the shop's own catalog (a tee
  first); an empty catalog gives `recommendation: null`, never a generic supplier.
- `confirm_order`: the description says print shop orders have no confirm step (submit sends
  them to the shop's queue; confirm answers `confirm_not_needed`).
- `connect_fulfillment_provider`: the description points a print shop client to
  `connect_print_shop`.
- `create_product` / `update_product`: optional `print_method` (dtg, dtf, screen, embroidery) for a
  print shop's blank; a method the blank doesn't offer is refused, never swapped.
- `delete_product`: the description says a product on an order is refused
  (`product_has_orders`; archive it) and that a failed provider delete deletes nothing.

### Fixed
- A 409 now keeps the platform's own `suggestion` instead of always replacing it with generic
  advice.
- `view_url` links follow the API's environment (a dev API gives dev UI links).

## [0.29.0] - 2026-12-11

### Added
- `create_order`: create an order with the fields the platform actually reads: `order_type`
  (`product` = made and shipped by the fulfillment provider; `manual` = a bookkeeping-only
  record that is never fulfilled), `recipient` (`state_code` / `country_code`), and
  `items[].variant_uuid`. A product order is only placed with `user_confirmed: true`, because
  some providers start production right away; the tool says to run `estimate_order_costs`
  first. Variants on a manual order are refused, since that order would never be made.
  The platform's API docs previously described `shipping_address` and no `order_type`,
  which created a manual order that was never fulfilled; the platform now refuses that shape.

## [0.28.0] - 2026-12-09

### Added
- `get_order_details`: shipments are physical **packages** with their `items`, a `state`
  (label_created / in_transit / delivered / exception / not_moving / unknown), `stuck`, `tracking_url`,
  `estimated_delivery`, `delivered_at`; items carry `package_id` + `delivered`; the order passes through
  `delivery_summary`, `reprints` and `channel_status` (current / desired / reason / mismatch).
- `list_my_orders`: `channel_mismatch` filter (orders whose sales channel shows the wrong status).
- Fulfillment issues: `claim_deadline`, `claim_deadline_basis`, `reminder_at`, `dashboard_url`,
  `provider_reason`, `notified` / `notify_skipped_reason`; the provider report adds `provider_reason`,
  `form_details` (at most 400 characters, ready to paste) and the claim deadline.

### Changed
- Descriptions explain how to read the claim window (including a null deadline), which text goes in which
  field of the provider's form, both places the lost-package issue uuid appears, and the plain state words
  the order page uses. `check_order_status` points to `get_order_details` for package state;
  `reconcile_order` documents the `channel_status` change.
- Description changes: re-grant claude.ai Always-allow for `get_order_details`, `list_my_orders`,
  `check_order_status`, `reconcile_order`, `report_fulfillment_issue`, `list_fulfillment_issues` and
  `check_fulfillment_issue` after updating.

## [0.27.1] - 2026-12-09

### Changed
- `generate_image`: when keeping a brand brief, send `prompt_improvement.cleaned_brief` (the brief
  rewritten as artwork, with garment and product words removed). A brief that describes the shirt,
  sent as written, came back as pictures of shirts. Also documents `print_ready.garment_prompt`.
- Description change: re-grant claude.ai Always-allow for `generate_image` after updating.

## [0.27.0] - 2026-12-07

### Changed
- `approve_order`: approving a held order now sends it to production in the same call (an
  internal platform ticket, ships with the matching platform change). For providers with a draft
  step (Printful, Printify) the platform used to stop at a provider DRAFT while answering
  `auto_submitted: true`, so nothing printed until someone also called `confirm_order`. Now
  `auto_submitted` is true only when the provider is making the order, and the tool passes through
  `in_production`, `provider_status` and `order_status`. When the order stops at a draft it says so:
  `next_step_code: confirm` (sending to production failed; `confirm_error` says why; call
  `confirm_order`, which works right away) or `next_step_code: resolve_provider_hold` (the provider
  needs the merchant first; `error_code` + `hold_details`).
- `submit_order_to_fulfillment` and `confirm_order` descriptions: a submit makes a DRAFT, confirm
  sends it to production, and a successful approve needs no confirm.
- Description changes reset claude.ai Always-allow for `approve_order`,
  `submit_order_to_fulfillment` and `confirm_order` on release.

## [0.26.0] - 2026-12-02

### Dependencies
- zod 4.6.5, @modelcontextprotocol/sdk 1.30.0; CI actions: configure-aws-credentials v5, setup-node v7, setup-sam v3.

### Changed
- `list_my_products`: `search` filters for real now, and says so (an internal platform ticket, live on the
  platform). It matches the product name or description case-insensitively (max 200 characters),
  and a search with no match returns an empty list rather than the whole catalog, so an agent can
  confirm a create landed before retrying it. The per-store path (`store_uuid`) is served by an
  endpoint that ignores `search`, so the tool applies the same match itself there; previously a
  store-scoped search silently returned every product. `list_my_designs`: dropped the stale
  "where supported" from `search` (the platform matches title or prompt). Description changes
  reset claude.ai Always-allow for both tools on release.
- `approve_order` now tells an agent what to do when the automatic submit fails because the
  provider cannot make a product on the order (`submit_error_kind: product_unavailable`, a
  discontinued garment or a product set up for a different provider) (#215). `submit_error` and
  `submit_error_kind` were already passed through, but `next_step` gave the generic "fix it, then
  submit" advice, and an unchanged resubmit fails the same way (the platform also skips it on its
  hourly retry until the product changes). `next_step` now says not to resubmit as-is and offers the
  two real options: rebuild the design on a garment the provider still makes, or cancel and refund.
  The tool description names the three kinds. Input schema unchanged; the description change will
  reset claude.ai Always-allow for this tool on release.

## [0.25.4]

### Fixed
- `upload_design` no longer reserves a design the caller cannot finish (#229). Called with no
  `source_url`, no `image_base64` and no `image_uuid`, it used to fall straight into presigned mode:
  it reserved a design on the platform and returned an `upload_url` to PUT to. A chat-hosted agent
  (file attached in the conversation, no shell, no HTTP client) could do neither step, the call was
  recorded as `ok`, and the reserved design surfaced in the merchant's gallery as a failed upload
  30 minutes later. Presigned mode is now an explicit opt-in, `presigned: true`. Without a file or
  the opt-in, the tool returns the new error code `file_required` and makes no API call at all. Its
  suggestion names `source_url`, `image_base64`, `presigned: true` and, for a chat attachment with
  none of those, asking the merchant to upload at apparelhub.ai/images/gallery.

### Changed
- The `upload_design` description leads with `source_url`, then `image_base64`, with presigned last
  and only for callers that can PUT. It says that an image attached in a chat is usually not
  something an agent can PUT or base64-encode. The presigned response carries an `important` note
  that an unfinished upload is shown to the merchant as a failed one. Finishing or resuming with
  `image_uuid` is unchanged. **Migration:** callers that relied on the no-argument presigned
  default must now pass `presigned: true`.

## [0.25.3]

### Changed
- `submit_order_to_fulfillment` and `confirm_order` recover a PROVIDER-FAILED order in place
  (`needs_attention.kind` `provider_failed`, `recovery_action` `resubmit_to_fulfillment`): the
  platform re-confirms the SAME provider order, never a second one. Both tools now return
  `resubmitted: true` when that happened. A refused resubmit (API 502 `provider_resubmit_refused`)
  maps to the new error code `provider_refused` with the provider's reason and a do-not-retry
  suggestion, instead of the generic `upstream_unavailable` whose advice is "retry shortly".
- `get_order_details` and `check_order_status` descriptions explain `needs_attention.reason` and
  `recovery_action`, that a provider-failed order reads `cancelled` + `status: failed` (not on hold)
  and is no longer polled, and that an order cancelled after the failure cannot be resubmitted.
  `needs_attention` was already passed through untouched, so `reason` and `recovery_action` arrive
  as the platform sends them. Needs the platform API of the same day.

## [0.25.2]

### Added
- `where_its_listed`: narrow by time and by fulfillment provider, and see whether a row ever sold.
  `synced_after` / `synced_before` / `listed_after` / `listed_before` (YYYY-MM-DD, inclusive UTC days;
  a row without the timestamp matches neither bound), `fulfillment_provider` (a uuid from the new
  `fulfillment_providers` list in the result; channel listings bound to a product count as that
  product), `filter: "ordered"` and `sort: "last_ordered_at"`. Every row carries `ordered` and
  `last_ordered_at`, a yes/no from non-cancelled orders (counts and revenue stay on the analytics
  tools); an unbound channel listing is never `ordered`. `totals.ordered` added. Needs the platform API of the same day.

## [0.25.1]

### Added
- `where_its_listed`: `sort` (name, listed_at, created_at, updated_at, synced_at; rows without the
  value come last either way), `dir`, and `group: "workspace"`. Rows carry the four timestamps,
  `workspace`, and `store_cells` (every store-by-storefront status before the best-per-storefront
  merge), so an agent can answer "which store lists it where" without a second read.

## [0.25.0]

### Added
- **`where_its_listed`**: one table of where every product is listed, by STOREFRONT, across all of
  the merchant's stores and, by default, all of their workspaces. A storefront is one real shop
  (provider + shop) however many ApparelHub stores are connected to it, each named with its
  workspace and the shop's `admin_url`. A product ApparelHub made is one row however many stores
  hold it; a listing the merchant made on the channel is one row per shop. Each cell carries
  `managed_by`: `apparelhub` (act on it through its `store_uuid`) or `channel` (the merchant's own
  listing; report it, do not try to sync it). It is the same data the merchant's Where it's listed
  page shows. Filters: workspace, store, provider, text, and all / nowhere / failed / external.

### Changed
- `list_tracked_listings` channel state now carries `shop_url`, `is_primary_for_shop` and
  `shop_last_run`: the shop's latest import across every store connected to it. Offer an import
  when `shop_last_run` is null, not `last_run`, so a shop imported under a sibling store is not
  imported again.

## [0.24.0]

### Added
- **Toolbox POD as a fulfillment provider.** Tool descriptions now tell an agent how to work with
  Toolbox POD, a US print shop: it connects by browser sign-in only (`start_channel_connect`,
  never a pasted key), the merchant owns the account and pays Toolbox POD directly within a
  spending limit they set, delivery is to US addresses only, shipping is one flat fee per order,
  and a paid order is final. Costs are read live from the catalog, never quoted from memory.
  `browse_catalog` / `get_garment_details` accept the public name "Toolbox POD" (provider names
  now match ignoring spaces and punctuation).
- **Shipping regions on every surface.** Providers, garments and products carry `ships_to` (ISO
  country codes) when they deliver only to some countries; absent means worldwide. Stores carry
  `shipping_warnings` when a sales channel sells to countries one of the store's providers cannot
  reach.
- **Destination holds.** Orders carry `hold_details` (and `hold_reason`) when the platform holds
  one, including code `destination_unsupported`: an order going to a country its provider cannot
  deliver to is held, never sent for printing and never charged. `get_order_details` explains what
  to do; order lines now carry `product_variant_id` so held lines can be matched.
- `reroute_order`: move a destination-held order to the same design on a provider that ships
  there (`hold_details.suggested_reroute`). Allowed only within the storefront the order came
  from; otherwise the merchant cancels and refunds on their storefront.
- `check_fulfillment_connection`: live check of one store's fulfillment provider connection,
  passing through any itemised `checks` and the plain-language `fixes` the merchant must act on
  (for Toolbox POD: permissions, purchasing and spending limit, automatic order updates).

### Changed
- `connect_fulfillment_provider`, `start_channel_connect`, `list_connectable_providers`,
  `confirm_order`, `cancel_order`, `submit_order_to_fulfillment`, `estimate_order_costs`,
  `list_my_stores`, `list_my_products`, `list_my_orders`, `get_order_details`,
  `browse_catalog`, `get_garment_details` and `list_catalog_providers` have updated descriptions,
  so clients may ask to approve them again.

## [0.23.1]

### Fixed
- Hosted server: requests sent in the 2026-07-28 protocol shape (for example a
  `server/discover` probe) are now counted under their own `legacy_fallback` outcome instead
  of `client_error`, and the access log records the requested protocol version and client
  name. The response itself is unchanged on purpose: a 400 with a
  generic error body is what the spec tells a dual-era client to read as "fall back to
  `initialize`". Answering with `Method not found` or an `UnsupportedProtocolVersionError`
  would tell those clients this server speaks 2026-07-28, so they would stop falling back
  and never connect. New contract tests pin that behavior so an SDK upgrade cannot change it
  silently.

## [0.23.0]

### Changed
- **Breaking: `api_request` is replaced by four tools, each fixed to one kind of request**
  (#217): `api_get` (GET, read-only), `api_create` (POST), `api_update` (PATCH by default, or
  PUT) and `api_delete` (DELETE). One tool that both read and wrote couldn't carry honest
  hints, so every read through it had to be confirmed. Reads now run without asking; changes
  still ask. Same path guard, workspace scoping and permissions as before. An agent with a
  stale tool list that still calls `api_request` gets `unknown_tool`; `get_api_reference`
  reports the current tool names.
- `get_api_reference`'s description and hint now point at the four tools, so clients see it
  as changed and may ask to approve it again.

## [0.22.0]

Every tool now advertises a display title and whether it is read-only. No tool's description
or input schema changes, so tool fingerprints are unchanged and no client approval is asked
for again.

### Added
- Every tool in `tools/list` carries a human-readable `title`, at the top level and in
  `annotations`, so clients can show "List stores" instead of `list_my_stores` (#196).
- Every tool advertises exactly one of `readOnlyHint: true` or `destructiveHint: true`
  (50 read-only, 79 that can change data). A tool counts as read-only only when it is
  declared so; anything else is advertised as able to change data, so clients ask first.
- A test fails the build if a tool ships without a title or hint, or if a known write tool
  is ever advertised as read-only.

### Changed
- `import_channel_catalog`, `bind_tracked_listing` and `unbind_tracked_listing` change data
  and now advertise `destructiveHint: true` (they previously said `false`).

## [0.21.1]

Hosted-server reliability fix. No tool's advertised schema or description changes in this
release, so no client approval is asked for again.

### Fixed
- Hosted server: a connected client opening its event stream (an authenticated `GET`) right
  after `initialize` made the invocation fail with no response and no log line. The server is
  stateless and offers no stream, but the request was handed on and waited on a stream that
  nothing would ever write to or close, so the process exited mid-request. It now answers
  `405 Method Not Allowed` with `Allow: POST, DELETE, OPTIONS`, which clients take as "no
  stream here" and carry on over `POST`.

### Added
- Hosted server: a last-resort guard so every request settles. An unexpected error becomes a
  logged `500` and a request that cannot finish before the function deadline becomes a logged
  `504`, both as JSON-RPC `-32603` errors an agent can retry, instead of a failed invocation.
  The access line now carries a `failure` field on those paths, and a streaming answer from the
  transport is refused rather than drained.

## [0.21.0]

Advertised-surface release: two tools' schema or description change, so a client's standing
approval for those two tools is asked for again after deploy. Every other tool is unchanged.

### Added
- `generate_image` takes two optional inputs for the platform's opt-outs: `prompt_improvement`
  (`"skip"` keeps your wording when the prompt names the product) and `auto_key` (`false` sends
  the prompt as written and removes no background; it also turns off the green-background hint
  unless `augment_prompt_for_transparency` is set true). Both are sent only when set.

### Changed
- `generate_image` description corrected. It said the prompt suggestion was never applied and
  that the result was a raw image to key afterwards; the platform now generates from its rewrite
  when the prompt names the product, and returns isolated artwork already transparent.
- `start_channel_connect`: the `store_uuid` and `store_name` descriptions now say to connect a
  fulfillment provider into the store the account already has, and that a new store needs a
  name. Descriptions only; no field added or retyped.

## [0.20.1]

The platform now decides a design's background from the prompt and reports what it did. This
release carries that report through and stops this server working against it. No tool's
advertised schema or description changes in this release.

### Changed
- `generate_image` and each `design_apparel` design return `design_intent` (what the platform
  understood: `background`, `key_color`, `garment`, `source`), `print_ready` (what it did, with
  the new reasons `full_scene_intent`, `scene_on_key_cropped` and
  `fake_transparency_checkerboard`) and `background_state`. `design_apparel` also returns
  `prompt_improvement`. When the platform generated from its own rewrite because the prompt named
  the product, the result carries a `prompt_rewritten` note.
- `design_apparel` with `needs_transparency: false` tells the platform the design is all-over, so
  it is not keyed.
- `upload_design` returns `upload_assessment` and `background_state`, and warns in words when the
  file has a flat removable background or looks like a photograph.

### Fixed
- `process_transparency` (and `design_apparel`) no longer key a design that already has a
  transparent background. The platform can remove a non-green key colour from behind green
  artwork; keying that result again cleared the green artwork. Such a design is now cropped and
  sized only, reported as `keying_mode: "none"`.
- `design_apparel` leaves alone a design the platform stored as a full scene or flagged as a
  painted checkerboard, with a warning, instead of running the keyer on it.
- A refused SVG upload is reported by its own code (`svg_no_size`, `svg_text_not_outlined`,
  `svg_external_reference`, `svg_rendered_blank`, `svg_too_large`, `svg_invalid`) with the next
  step for the merchant, instead of one generic failure advising a PNG check.
- `store_name_required` (a new store with no usable name) is reported as its own error code with
  the real choice in the suggestion. `start_channel_connect` no longer sends a request that would
  create a nameless store.

## [0.20.0]

### Added
- `bind_tracked_listing`: make a tracked listing (a product the merchant already sells that
  ApparelHub did not make) fulfillable by binding it to an ApparelHub product, so its orders go
  to that product's fulfillment provider. Previews first and only binds when every channel
  variant maps and the product can be made; otherwise returns the unmapped variants and the
  choices. The merchant's channel listing is never changed.
- `unbind_tracked_listing`: undo it; new orders are recorded as fulfilled by the merchant again.
- `list_tracked_listings` returns `bound` and `binding` per listing.

## [0.19.1]

### Changed
- Catalog import (`import_channel_catalog`, `list_tracked_listings`) now covers Shopify and Wix as well as
  WooCommerce and TikTok Shop. Tool descriptions updated; no schema change.

## [0.19.0]

### Added
- `get_order_details` returns `cost` and `profit` (this order's own figures, once the provider
  has priced it) and, for an order whose checkout was split across several of the merchant's
  stores, `checkout_split` (an internal platform ticket): the number of orders in the split and the whole
  checkout's `profit`. Each split order holds only its share of the sale, so its own profit can
  be negative while the sale made money; report `checkout_split.profit` for the sale, and do not
  add it up across the orders in the split.

## [0.18.1]

### Changed
- `sync_orders` now also imports orders that never reached ApparelHub from each connected
  Shopify shop (an internal platform ticket; the Shopify review found an order that only existed on
  Shopify). The import is scoped to orders placed after the shop was connected and excludes
  cancelled or already-fulfilled ones, because an imported paid order is sent to the fulfillment
  provider like a live one. The result passes through the API's per-shop `shopify[]` detail
  (`processed`, `skipped_already_present`, `not_eligible_reasons`, `truncated`, and the
  `auth_revoked` outcome with its `reconnect_url`) so the agent can explain what happened.
  The description told agents the tool only refreshed fulfillment-provider status.

## [0.18.0]

### Added
- Orders for the merchant's own products (an internal platform ticket). Once a merchant brings in their
  channel catalog, an order for one of those products is recorded, marked
  `fulfilled_by: 'merchant'` on `list_my_orders` and `get_order_details`. Their store fulfils it;
  ApparelHub never sends it to a fulfillment provider, and the fulfillment actions (approve,
  submit, confirm, cancel, hold, record payment) refuse it with `fulfilled_by_merchant`.
- `list_my_orders` takes `fulfilled_by` (`merchant` | `apparelhub`) to list one kind only.
- `update_store_settings` / `get_store_settings`: `notify_on_tracked_orders`, whether to notify
  about those orders (off by default; they are recorded either way).

## [0.17.0]

### Added
- Catalog import: tracked listings (an internal platform ticket). An established seller already
  has products live on a sales channel that ApparelHub never made; these tools let an agent
  bring them in and see the merchant's whole catalog. Read-only against the channel: nothing is
  written to the merchant's store, and those products keep being fulfilled exactly as today
  (ApparelHub never fulfils them). Listings ApparelHub created are recognised and linked to
  their product rather than duplicated. WooCommerce and TikTok Shop today; any other channel
  answers `catalog_read_unsupported`.
  - `import_channel_catalog(store_uuid, integration_uuid)` starts a background import and
    returns the run to poll. If one is already running for that channel it returns THAT run
    (`already_running: true`) instead of erroring, because starting a second is exactly what
    the platform refuses. `integration_inactive` and `catalog_read_unsupported` come back as
    their own error codes with the real next step (reconnect; do not retry), and so does
    `wrong_workspace` (retry with the `workspace` the message names; every tool takes `workspace`).
  - `get_catalog_import_run(store_uuid, run_uuid)`: status and counts (seen, created, updated,
    ours, removed, images_fetched). A failed run states `error`; what was read is kept and
    nothing is marked removed on a partial pass. Read-only.
  - `list_tracked_listings(store_uuid, integration?, scope?, include_removed?, limit?, offset?)`:
    the listings plus each channel's `catalog_read` and `last_run`, so it doubles as the
    "can this channel be imported?" check before any import. `scope: "external"` is what the
    merchant sold before ApparelHub. Read-only. The description tells the agent tracked
    listings are not ApparelHub products: no sync, price cascade or fulfilment.

## [0.16.3]

### Added
- `list_my_orders` and `get_order_details` return `ship_by_at`, the sales channel's ship-by
  deadline in UTC (set for TikTok Shop orders), so an agent can warn before a late shipping
  update counts against the shop. Both descriptions now name the new `needs_attention`
  cases: a ship-by deadline that is close or missed, and a channel that refused the tracking.

## [0.16.2]

### Added
- `list_my_orders` and `get_order_details` pass through `needs_attention` when the platform
  flags an order the merchant must act on: the fulfillment provider failed or cancelled it,
  the buyer cancelled after production started, or it was paid but never sent to
  production. Before this an agent saw an ordinary "cancelled" and had nothing to tell the
  user. Both descriptions tell the agent to surface it.

## [0.16.1]

### Fixed
- `approve_order` reports a failed automatic submit instead of a clean approve. For a
  sales-channel order the approve also submits the order to the fulfillment provider and
  returns success even when that submit fails; the tool dropped the error, so an agent
  could tell a user an order was on its way when it was not in production. The result now
  carries `submit_error`, `submit_error_kind` (`address_pending` | `other`) and a
  `next_step`, and the description tells the agent to check `auto_submitted`.
- `submit_order_to_fulfillment` sends a JSON body. The deployed API returned a server
  error for a body-less request, so the tool meant to un-stick a stuck order could not.

## [0.16.0]

### Added
- `generate_image` accepts `concepts`: ask ONE generation for a themed set of designs instead
  of one. This exists for a brand brief the merchant wants to keep. Handing a whole brand,
  collection or storefront to a single-image request either throws most of it away or comes
  back as product photography; asking for a set lets the model answer the brief it was given.
  Capped at 7 (the platform's cap, so the client clamps rather than refusing), and only a
  source whose `supports_collection` is true can do it (Nano Banana today). On any other
  source the platform quietly reduces it to 1, which includes a source the fallback ladder
  moved to, so the tool now says so in a `warning` rather than let one design read as a set.
  One model call, so one generation credit; the extras cost nothing. (an internal platform ticket)
- `generate_image` returns the platform's advisory `prompt_improvement` block. It was dropped
  before, which hid the one signal that matters here: an `issues` entry of `brand_brief` means
  the prompt is a whole brand rather than one design, and `improved_prompt` is the strongest
  single design extracted from it. Never applied for you.
- `get_design_collection(design_uuid)`: the other designs from the same generation, oldest
  first, never including the one asked about. Each carries the product name and retail
  description the model wrote (`title`, `concept_description`; null when absent, never
  invented) and `background_state`. A set often comes back as pictures of finished garments,
  so the tool warns when any design is `opaque_varied` (it will print with its background)
  and its description tells the agent not to build from one without telling the user, and not
  to call it "a photograph" either, because textured art reports the same state. An ordinary
  design returns an empty list. Read-only, not metered. (an internal platform ticket)

### Changed
- `generate_image` description and input schema changed. Hosts that remember per-tool
  approvals (claude.ai "Always allow") may ask again after upgrading.

## [0.15.3]

### Fixed
- `process_transparency` no longer reports success when the keyer removed nothing. A
  yellow-lime screen (for example `#CBCD5C`) is not green-dominant, so the dominance
  fallback cleared 0 pixels and the untouched opaque square was upscaled, uploaded and
  returned as a clean re-key. The keyed output is now measured before upload: an opaque
  result fails with `transparency_not_applied` (nothing uploaded), and a partial key
  returns `transparency_clean: false` with a `warning` instead of the success note.
  `design_apparel` treats the new code like `transparency_failed` (keeps the raw design,
  flagged). (an internal platform ticket)
- `sync_to_fulfillment` / `ship_product` report a provider rate-limit deferral as
  `fulfillment_status: 'pending'` with `retry_after` and a do-not-retry warning. The
  platform now finishes a rate-limited price update automatically (202, `deferred: true`)
  instead of failing it; previously any 2xx was reported as `synced`. (an internal platform ticket)

No input schema or tool description changed.

## [0.15.2]

### Added
- Listing metadata for the official MCP registry (`mcpName` in `package.json`, plus `server.json`
  describing both the npm package and the hosted connector at `https://mcp.apparelhub.ai`).
  No change to the tool surface.
- The release workflow now publishes `server.json` to the MCP registry after a real npm
  publish, authenticating with GitHub OIDC (no stored credential).

## [0.14.0]

### Added
- `set_product_images` — set an existing product's listing images: attach an uploaded
  photo or a generated lifestyle shot, reorder them, and choose the cover.

  An agent could generate a design, upload artwork, create a product and sync it to a
  channel, but could not change the listing imagery afterwards. `update_product` builds
  its changeset from name/description/price/tiktok_listing only, so the capability
  existed at the HTTP layer and was simply not reachable.

  A separate tool rather than more fields on `update_product`. Images carry their own
  validation, their own ORDERING semantics, and an optimistic-concurrency token that
  none of `update_product`'s other fields have — folding them in would have given one
  tool two conflict models, and a caller changing a price would be handed an
  `images_version` they never asked about.

  The list REPLACES the gallery rather than merging into it, which the description
  says twice because the failure is silent and destructive: sending one new image
  deletes every other one. Ordering is described as functional, not cosmetic, because
  channels cap listing images and truncate in gallery order (TikTok Shop 9, Wix 15,
  Shopify and WooCommerce unlimited) — on a capped channel, position 10 is not a
  lower-priority image, it is an absent one.

  `ai_generated` is tri-state and independent of `source` on purpose. An uploaded photo
  may itself be AI-generated and the platform cannot detect that, so `null` means "not
  stated" and is preserved as such rather than coerced to `false`, which would assert a
  provenance claim nobody made.

  On a version conflict the tool re-reads and returns the current gallery with
  `applied: false`; it deliberately does NOT retry. The list the caller built describes
  a gallery that no longer exists, so replaying it would discard whatever the other
  writer did — the exact silent clobber the version token exists to prevent.

### Fixed
- A 409's own error code is no longer discarded. `mapHttpError` folded it into the
  message ONLY when the body had no message of its own, so the discriminator vanished
  precisely in the well-formed case and every conflict became indistinguishable.

  The API's code is now preserved on `AhError.apiCode`. The broad `code` stays
  `conflict` deliberately: callers already branch on it (a resumed upload treats a 409
  as benign), so narrowing it would have silently rerouted existing behaviour. Both
  `error` and `error_code` body spellings are read, since the API is not uniform
  between them. `apiCode` is internal and does not appear in the agent-facing error
  payload, so the wire contract is unchanged.

## [0.13.8]

### Changed
- README cross-links the [recipes repo](https://github.com/ApparelHub-AI/apparelhub-recipes)
  in the surface overview, which now reads skill / MCP server / recipes rather than
  skill / MCP server.

  The recipes repo had no inbound link from here, so the organization profile was
  the only path to it. Docs only: no tool was added, removed, or changed, and the
  tool surface stays at v1, so no agent needs to re-grant anything.

## [0.13.2]

### Added
- `get_api_reference` now returns a `connector` block reporting what THIS server
  actually serves: `server_version`, `tool_count` and every `tool_names` entry,
  plus what to conclude and what to tell the user.

  This exists because an agent had no way to tell "the tool is not built" from
  "my tool list is stale", and reported the first when the second was true. The
  block rides an EXISTING tool on purpose: a client whose list is stale does not
  have any tool added after that list was fetched, so a dedicated
  `check_connector_version` tool would be invisible to precisely the clients that
  need it. It works because a stale client holds old tool *descriptions* while the
  server runs current *code*, so the block arrives in the response regardless.

  The server cannot simply announce the change instead: MCP signals a changed tool
  list with `notifications/tools/list_changed`, which needs an open stateful
  session, and this server is deliberately stateless streamable-HTTP so it runs on
  a Lambda Function URL. It has no channel to announce on; a client only ever
  learns by asking again.

  The tool list is injected by the registry at call time rather than imported.
  Importing the tool index back into a tool module is a circular dependency that
  passes every unit test and then breaks the bundled Lambda build — which is
  exactly how the first attempt at this failed, caught by the deploy's own bundle
  smoke check.

### Note on 0.13.1
- Published to npm but never deployed: its bundle did not load (the circular
  import above). 0.13.2 is that change, fixed. Use 0.13.2 so the npm package and
  the hosted server report the same version — which is the whole point of the
  block they added.

## [0.13.0]

### Added
- `import_size_measurements`: the blank's real per-size measurements from its
  fulfillment provider, in the exact shape `size_chart_measurements` takes. US
  apparel is graded down without a size chart, and until now the only way to give
  one to a blank whose provider publishes no measurements was a template id copied
  out of the channel's own admin — something an agent can never discover, verify or
  correct, because the channel publishes no way to list them.
- `available: false` is an ANSWER with a `reason`, not a failure. It distinguishes
  "this provider has no size-guide API at all" (permanent — gate an Import
  affordance on `source.publishes_size_guides` rather than a hardcoded provider
  list) from "the provider has one, just not for this blank" (specific to the
  product) and from a transient outage.
- `source` names the provider and catalog item every table came from. These are
  measurements a buyer makes a purchase decision on, published in the merchant's
  name, so the agent can attribute them rather than presenting them as its own.
- `notes` reports anything adjusted during import instead of adjusting it silently.

### Changed
- `set_listing_attributes` and `set_channel_settings` accept an OBJECT value, for
  fields whose `value_type` is `object`. Previously typed `string | string[]`, so a
  size chart was rejected by the schema before a request was ever made — the
  feature was unreachable from an agent regardless of what the platform accepted.
- `describe_listing_attributes` no longer describes brand and the size chart as
  shop-wide. Both are per-PRODUCT: they describe the blank, so a shop selling two
  blanks needs two values, and a shop-wide size chart would replace the accurate
  per-garment one on every other listing at once. Brand has been described wrongly
  since it moved scope.
- Structured fields publish their shape in `channel_ref.object_schema`, and the
  tool says to build the value from it rather than guessing.

### Fixed
- `describe_listing_attributes`, `set_listing_attributes`, `set_channel_settings`
  and `list_my_products` silently dropped `integration_uuid` and `provider` from
  every response — the shape helper takes `(object, ...keys)` and was being passed
  a value, so its type guard failed and it returned `undefined`. An agent could not
  tell which channel had answered, which is ambiguous on a store with more than one
  connected. Now covered by a test, since nothing caught it for two releases.

## [0.10.3]

### Added
- `listing_changes`: what has been changed on your listings, and whether it worked.
  Every shopper-visible edit is recorded as it happens with the signal state that
  prompted it, and gets a verdict on the ONE metric that change should have moved —
  a title is judged on click-through, not revenue.
- `unmeasurable` is documented as the DEFAULT verdict rather than an error, with
  `verdict_reason` alongside it. On a low-traffic shop most verdicts will be
  unmeasurable, and reading that as "the change had no effect" is the same
  mistake as reading a missing metric as zero, one step later in the process.
- `confounded` marks two edits that landed close enough that neither owns the
  result. It is a refusal to guess, not a gap in the data.

## [0.10.2]

### Fixed
- A listing is no longer called `dead` because the *shop* has no traffic. On a shop
  whose best listing managed 26 views in a month, 8 of 22 listings were being offered
  as safe to archive — the measurement was of the shop, not the designs.
- Listings the channel has never reported are no longer invisible. Products synced to
  a channel that reports nothing back now appear as `no_channel_data` rather than being
  silently absent from the grid, so "22 listings" stops reading as "your whole catalogue".

### Added
- `channel_performance` and `channel_opportunities` return a top-level `shop` verdict.
  Whether the shop is being served at all reframes every per-listing state beneath it,
  so it is hoisted out of `summary` rather than left somewhere a caller has to go find.
- `no_channel_data` routes to human review, never to archive and never to a listing
  rewrite: a listing the channel behaves as though does not exist is almost always a
  live/approval problem, and no amount of copy work touches that.

## [0.10.1]
### Added
- `channel_performance` rows carry `provider`, `store_name` and `store_uuid`, and
  both channel tools accept `provider` and `store` filters plus return
  `channels_present`. An agent comparing two rows without knowing their channel
  was drawing a conclusion it had no basis for — a channel product id is only
  unique within its own channel.

## [0.10.0]
### Added
- `channel_performance`, `channel_opportunities` and `channel_coverage`: what the
  sales channel itself reports about each listing — impressions, clicks,
  click-through rate, add-to-carts — plus a derived state saying what to do
  about it. The order-based analytics tools only know what SOLD, so a listing
  with heavy traffic and no sales was indistinguishable from one nobody had ever
  seen.

### Fixed
- `auto_optimize_listings` no longer archives a listing that people are seeing
  but not buying. It previously proposed `pause` for anything with zero recorded
  sales, and the review-and-optimize recipe applies pause autonomously — so a
  listing with thousands of impressions and no sales, which is proven demand
  with a fixable listing, was being removed from the storefront. Only a listing
  the channel reports as genuinely inert is archived now; proven-demand failures
  route to `optimize_listing` and low-exposure ones to `increase_discovery`.
- Where no demand data is available (tier lacks analytics, no connected channel
  reports it, the shop needs reconnecting), the proposal is `review` and nothing
  is applied. It does not fall back to the sales-only heuristic, which would
  reintroduce the bug on exactly the channels that cannot see demand.

### Changed
- `analyze_what_works` includes a `channel_demand` block when available, and
  says plainly when it is not, rather than presenting sales-only insight as the
  whole picture.

## [0.8.6]
### Changed
- `list_my_designs` now reports why a design has no image. A row still being
  made carries `processing_status: "pending"`/`"processing"`; one that failed
  carries `"failed"` plus `processing_error` and `processing_error_code`.
  The mapper previously dropped all three, so an agent saw a design with a null
  `full_url` and no way to tell a transient failure worth retrying from a
  content block that will fail identically every time. The tool description now
  says to branch on the code rather than match the message text.
- A completed design is unchanged. The platform reports a null
  `processing_status` for one, and the fields are omitted entirely in that case
  rather than adding three nulls to every row of every listing.

## [0.4.0] - 2026-07-11

### Changed (major)

**Composition + placement now run on the platform.** `ship_product` / `create_product` send the
design + garment ref + print style to the platform's print-data preparation service and receive the
fully-composed per-placement `print_data` (Garment Intelligence epic, Phase 3 +
mcp#101). The client no longer holds the per-garment layout knowledge — so new placement
calibrations reach every client as a platform data update, with no npm release.

- **Removed** the bundled per-garment layout table + the local composition pipeline
  (`knowledge/garments.ts` face layouts, the layout resolver, `image/dimensions.ts`, the Python
  `recompose_fill.py`, and the `recomposeFill`/`solidFill` imaging methods). The resolution floor
  (`ensure_resolution.py`) and chroma keying (`make_transparent`) stay client-side.
- **Embroidery thread-color derivation stays client-side** (attached to the create payload as
  before; the mockup stays options-free).
- **Tool surface is byte-identical** — no schema/description changes, no Always-allow resets for
  connector users.
- **Source maps are no longer published** with the package.

### Migration

- `npx @apparelhub/mcp-server` now **requires** the platform print-data service (it is part of the
  standard agent API your key already uses). Older 0.3.x releases keep composing locally with their
  bundled tables — they just don't receive new placement improvements.

## [0.3.14] - 2026-07-10

### Changed

**The hosted server now resolves garment print-geometry from the platform at runtime** (Garment
Intelligence epic, Phase 2b). When `MCP_SERVICE_KEY` is configured (the hosted
deployment only), product composition resolves per-garment **face layouts + print-style routing +
interior-surface blanking** from the platform's `garment_layouts` store instead of the bundled
`knowledge/garments.ts` tables. New calibrations reach the hosted server the moment they land as DB
rows — no npm release, no version skew across surfaces.

- Local `npx` usage is **unchanged**: with no service key it always uses the bundled tables.
- Graceful degradation: any resolve failure (endpoint unavailable, non-200, malformed body) falls
  back to the bundled tables, so composition never breaks. Resolved layouts are cached per
  `(provider, product_ref)` for the process lifetime.
- **Tool surface is byte-identical** — schemas and descriptions are unchanged; this is a pure
  internal-resolution swap.

## [0.3.13] - 2026-07-10

### Fixed

Four more "print area != visible FACE" garment quirks, found by the proactive **Merch QC discovery
sweep** (rendering a standardized QC probe on diverse garments and grading each by vision) and each
grid-calibrated + live-verified clip-free. `faceLayoutFor` (knowledge/garments.ts) gains a branch
per garment:

- **Tote bags (Printful 274) top-favor the visible front.** The single `default` wrap area is the
  front + back folded at the bottom, so a subject centered on the area is clipped at the fold. Art
  now composes into the top ~45%; the pocket sibling gets the solid background.
- **Softcover journals / notebooks (Printful 1013) print on the FRONT cover, clear of the spine.**
  The `outside_cover` area is back + spine + front laid flat, so a centered design lands ON the
  spine and is cut by the crease. Art now composes onto the right half (the front cover).
- **Bucket hats (Printful 654) confine the design to the flat front crown.** The `outside_front`
  area is a tightly-curved dome — a full-bleed design wraps over the crown top and down the brim.
  Art now sits in the small flat front-facing band.
- **Mugs / steins get a TIGHTER front-arc inset than a tall bottle.** A mug's front-facing arc is
  only the central ~50% of the print width (horizontal-stripe-probe calibrated), so the general
  cylinder inset (tuned for a tall water bottle) let a centered design wrap around the mug's sides
  out of view. `MUG_RE` is checked before `CYLINDER_RE` and insets to the front arc.

### Changed

- **Interior / label surfaces on fill goods now print BLANK, never solid-filled.** `fetchGarment`
  drops `inside_*`, `page*`, and `label_*` placements from the fill set (new `isInteriorPlacement`),
  so a journal's inside cover + pages and a reversible bucket hat's inside faces are left unprinted
  instead of getting inked with the design's background color. Exterior display/structural
  placements (front/back/top/bottom/pocket, `outside_*`) are unaffected — "outside" never matches
  "inside".

Tool surface unchanged (internal fill-geometry knowledge only). No schema/description changes.

## [0.3.12] - 2026-07-10

### Added

- **`list_my_products` now returns `created` and `updated` per product.** The underlying list
  endpoint already provides them; the tool was dropping them. Exposing the timestamps lets a caller
  reason about recency — e.g. a reconciler/scheduled job deciding whether the product set has been
  stable long enough to self-terminate (nothing built or rebuilt within a grace window). Without
  this a stable-completion self-delete couldn't verify its condition and had to stay running.

## [0.3.11] - 2026-07-09

### Fixed

- **Backpack designs favor the top half so a subject isn't split by the pocket seam** (the SPAIN
  backpack: the goalkeeper's body and "La Roja" straddled the front-pocket seam). A Printful 279
  All-Over Print Backpack has a front pocket whose seam runs across the lower ~40% of the front
  face — a design filling the front area is cut in half by it. `faceLayoutFor` now composes the
  backpack design into the upper-body window ABOVE the seam; the background fills the rest of the
  front and the pocket/top/bottom panels stay solid, so lettering and player bodies stay intact.
  Grid-calibrated + live-verified: the full SPAIN crest sits in the upper body, nothing split.
  (Abstract all-over patterns that read fine when split can still be printed full-bleed.)

## [0.3.10] - 2026-07-09

### Fixed

- **Designs no longer clip at the top/bottom/sides of cylindrical drinkware** (the MOROCCO water
  bottle: the flag star clipped at the top, "MOROCCO" clipped at the base). A water bottle / tumbler
  / mug / glass print area WRAPS AROUND the tube — its top maps onto the shoulder/neck, its bottom
  onto the base, and its left/right around the sides out of frontal view — so a design that fills
  the area gets cut at every edge. `faceLayoutFor` now recognizes cylindrical drinkware and insets
  the art into the flat frontal band with margin, so nothing touches a wrapping edge (grid-calibrated
  + live-verified clip-free on the Slim Water Bottle). Same "print area != visible face" family as
  the duffle and headphone ear cups.

## [0.3.9] - 2026-07-09

### Fixed

- **Low-resolution QC block no longer strands an unattended run** (the NORWAY passport wallet, which
  an hourly scheduled task skipped every run and could never finish). Two changes so a low-res
  design AUTO-RECOVERS instead of dead-ending at the pre-flight QC gate:
  - `process_transparency` now upscales its keyed result back to a resolution floor (2000px long
    side, Lanczos, white-premultiplied). Keying + tight-crop can shrink a 1024×1024 design to
    847×396 (min side < 600 = the QC gate's hard block); it now emerges print-ready, so a caller
    that gates on `verify_design_quality` before building passes instead of skipping.
  - `verify_design_quality` now treats low resolution as a **warn, never a hard block** — the build
    pipeline upscales low-res designs to the print area (process_transparency here, ship_product's
    placed-path resolution net downstream), so a low-res design must not make an unattended run skip
    the item. The warn still surfaces it (regenerate the source for genuine large-format detail) and
    the score stays ≥70 so the item builds.

## [0.3.8] - 2026-07-09

### Fixed

- **Lettering never clipped at a face edge** (the BELGIUM headphones cut the "S" in SPAIN at the
  oval edge). The headphone ear-cup art is now inset well inside the oval's safe area (56% width,
  centered), so no lettering touches an edge; both cups still print. General rule for oval / irregular
  faces: the composed art must sit fully within the printable silhouette with margin, never bled to
  the edge.
- **No white strip / no full-bleed-everywhere on duffles** (the NORWAY duffle). The fill sibling
  logic now distinguishes DISPLAY faces from STRUCTURAL panels by whether a placement has its own
  face layout: display faces (sock leg strips, both headphone cups) get the composed art; structural
  panels (duffle sides/top/bottom/pocket, backpack top/bottom/pocket) get the SOLID background — never
  the design plastered full-bleed (the previous same-size-sibling behavior would have stamped the
  duffle's design onto every panel and clipped it) and never left blank/white. A duffle now prints as
  a hero design on the front window with clean solid wrap panels, fully covered on every face.

## [0.3.7] - 2026-07-09

### Fixed

- **No blank faces on multi-face / multi-piece merch** (the WC26 headphones + wallet + duffle
  incidents), all grid-calibrated against the live providers:
  - **Zipper / passport wallets** (Printify 708, ~2482x2756): the near-square print area is BOTH
    exterior faces folded at the bottom — a centered design split across the spine. Fill/placed now
    composes the design onto BOTH faces (front = top half upright, back = bottom half composed
    rotated 180deg so it reads upright past the fold). `faceLayoutFor` returns MULTIPLE face rects;
    `recompose_fill.py --face` is now REPEATABLE with an optional per-face `:1` rotate flag.
  - **Headphone ear-cup shells** (Printify 1666, AirPods Max): each cup is a separate oval face
    (Left + Right). The design printed on ONE cup only. It now composes inset to the oval safe area
    and prints on BOTH cups; a `replicatePlacedAcrossPieces` helper also covers any other placed
    non-apparel multi-piece good so no piece ships blank.
  - **All-over duffles** (Printful 465): the front/back display areas wrap past the seams and
    rounded ends, so a full-width design clipped its edges and left the far side / a white strip
    bare. The design now composes into the central frontal window and the sides/top/bottom/pocket
    get the shared solid background (no unprinted face).
- **Resolution safety net — the missing "regenerate at higher resolution" step** (the WC26 NORWAY
  passport-wallet QC block). A design generated at ~1024px, keyed and auto-cropped to its artwork
  bbox, can shrink to e.g. 847x596; placed on a large print area the fulfillment platform's QC gate
  BLOCKS it ("low resolution") with no automatic remediation, dead-ending the build. The PLACED
  path now upscales the design (Lanczos, white-premultiplied) to the print area's resolution (new
  `ensure_resolution.py`, floor clamped to [2000, 3000]px) so it clears the gate; fill/face
  composition already produced a high-pixel canvas. A `warnings[]` note recommends regenerating for
  genuine large-format detail. Products carry a `placements_covered` list in the result.

### Changed

- `FaceLayout` now models `faces: FaceRect[]` (one rect per physical face, each optionally
  `rotate180`) instead of a single `face` + top-level `rotate180`. `recompose_fill.py` gains a
  `--transparent` mode (per-face composition preserving transparency for placed wrap goods) and
  repeatable `--face X:Y:W:H[:R]`.

## [0.3.6] - 2026-07-09

### Fixed

- **Fill printing now knows the print area is not always the visible FACE** (the WC26
  ENGLAND sock + drawstring incidents). Two wrap-style templates are face-calibrated (grid-file
  preview renders against the live providers):
  - **Printful sock leg placements**: the FRONT strips render the file **rotated 180°** (file-top
    = toe) while the BACK strips render it upright (file-top = cuff), and the strip wraps the leg
    tube so art at ~86% width clipped at the silhouette. Fill now composes a rotated file for the
    fronts and an upright file for the backs, both confined to the central frontal band.
  - **Drawstring-bag wrap areas** (Printify blueprint 414: 4950x11100 ~= 16.5"x37") are the front +
    back folded at the bottom — centered art straddled the fold and printed cut off at the hem.
    Fill now composes the art into the visible front (top band, clear of the drawstring channel
    and grommet corners) while the background still fills the whole area (solid back).
  - Unknown fill areas with an extreme aspect (<=1:2 / >=2.2:1) surface a **warning** to inspect
    the mockup for wrap/fold cropping instead of silently center-composing.
- **Fill goods now put a file on EVERY print placement, not just the chosen one.** The ENGLAND
  sock printed 1 of its 4 leg strips (the other sock + both backs shipped as raw white fabric);
  the SPAIN backpack's top/bottom/pocket placements were never printed (white bands). Same-size
  sibling placements reuse the composed art file; differing siblings get ONE shared solid canvas
  in the art's background color (`recompose_fill.py --solid`). Mockup previews cover the same
  placement set.
- **Single-dimension variant matching** (the MOROCCO clear-phone-case failure): garments whose
  catalog has NO color dimension (clear cases: device sizes only) or NO size dimension resolve by
  the dimension they DO have instead of failing the whole build with "No variants could be
  resolved"; the requested name is kept as the variant label and a warning explains the match. The
  zero-resolved error now also lists the catalog's actual color/size names so an unattended agent
  can self-correct on the next call.

## [0.3.5] - 2026-07-09

### Fixed

- Thread-colors option id for plain `embroidery_front` placements (bare `thread_colors`), and an
  error-driven sync self-heal that rewrites the option id Printful names in its rejection. (See
  release notes for #84.)

## [0.3.4] - 2026-07-09

### Fixed

- Embroidery placements resolved from per-variant templates + thread colors attached at create;
  fill-face printing (`print_style`) introduced for face goods. (See release notes for #83.)

## [0.3.3] - 2026-07-09

### Fixed

- **Mockups didn't cover every color being imported.** `ship_product` generated the mockup from the
  first 5 resolved variants — which for a multi-color order (e.g. Black + White) are all ONE color
  (Black's sizes come first), so the White variants shipped with no mockup and the product gallery
  only showed black. Mockups are now generated for **one representative variant per DISTINCT color**
  (new `mockupIdsCoveringColors` helper), so the generated set covers every color the product
  offers. `ship_product` "thinks ahead": it resolves your variants first, then renders one mockup
  per imported color. `create_product`'s auto-derived mockup now also samples one-per-color from the
  catalog (best-effort — it runs before variants exist, so for color-accurate mockups use
  `ship_product` or pass `mockup_variant_ids` for your chosen colors).

## [0.3.2] - 2026-07-09

### Fixed

- **Printify products came out with 0 variants** from `ship_product` / `create_product` / `add_variants`
  (and `ship_product` failed outright with "No valid variants found matching the selection"). Printify's
  variant matrix carries the variant id under **`provider_ref_id`** (a numeric string) with no
  `id`/`variant_id`/`provider_variant_id` field, but `mapMatrix` didn't read `provider_ref_id`, so every
  Printify variant resolved to id `0` and the platform rejected it. `mapMatrix` now includes
  `provider_ref_id` in the lookup (mirroring `catalog.ts`'s `get_garment_details` mapper, which was
  already correct — which is why that tool reported the right ids). Printful is unaffected (it has `id`,
  read first). So color+size variant selection now works for Printify without passing explicit
  `provider_variant_ids`.

## [0.3.1] - 2026-07-08

### Fixed

- **The split-primitive path could never place a product on a store.** `create_product` makes a
  STANDALONE product (on no store); the store association is `POST /store/<s>/products`, which
  only `ship_product` ever did. `sync_to_fulfillment` skipped it, and `sync_to_channel` assumed the
  product was already associated — so a caller that chained the primitives (notably an automated /
  scheduled agent) hit **"product not associated with store"** at the channel-sync step and the
  product was left created-but-unsynced. `sync_to_fulfillment` now associates the product with the
  store (idempotently) before the merchandise sync, so it truly is "the required step before
  sync_to_channel."
- **`create_product` silently ignored `generate_mockup: true`** unless `mockup_variant_ids` was
  also passed — but in the split-primitive flow variants are added AFTER create, so there were none
  to name, and the product shipped with the raw design as its display image (no garment mockup).
  `generate_mockup: true` now auto-derives representative variant ids from the garment catalog
  (already fetched for pricing), so it renders a real mockup on its own. Falls back to the raw
  design with an explicit `warnings[]` note only if no catalog variants are available.
- **`add_variants` silently created 0-variant products.** When no requested color/size combination
  resolved (the classic cause: assuming apparel sizes S/M/L/XL/2XL for a one-size garment like a
  cap/beanie/phone case — sizes are matched exactly), it returned `variants_added: 0` with a
  warning an automated caller would ignore. It now throws an actionable error listing the garment's
  actual available colors and sizes and pointing at `get_garment_details`.

### Changed

- **`sync_to_channel` now self-heals the missing prerequisite.** If the channel sync fails with a
  prerequisite-shaped client error (400/404/409/422 — the "not associated / not fulfillment-synced
  yet" case), the tool associates the product with the store, syncs it to the fulfillment provider,
  and retries the channel sync once, returning a `warnings[]` note that it did so. The clean,
  explicit order is still `sync_to_fulfillment` → `sync_to_channel` (which now pays nothing extra on
  the happy path); non-prerequisite errors (auth, rate limit, transient 5xx) still surface unchanged.
- **Clarified the ordering in tool descriptions** so an agent (including a fresh, memory-less
  scheduled run) can't miss it: `create_product` states it produces a standalone product and names
  the required next steps; `sync_to_channel` states its prerequisite and the auto-heal fallback;
  `sync_to_fulfillment` states it does the store association too; and `ship_product` recommends
  itself for automated / scheduled runs since it guarantees the correct order in one call.

## [0.3.0] - 2026-07-08

### Added

- **Fulfillment-issue tools** (an internal platform epic): a post-sale problem-report group
  for defects on fulfilled orders — the item doesn't match the approved mockup, print quality,
  damaged in transit, wrong / missing item, late or lost. Printful/Printify accept problem
  reports **only in their own dashboards, within 30 days of delivery** (resolved as a free
  reprint or a wallet refund), so the tools compute the window, build the provider-ready report,
  and track the claim to resolution instead of pretending to file via API.
  - `report_fulfillment_issue` — open a tracked issue on an order (category, description,
    affected line items, requested resolution) with the report deadline + days remaining
    computed up front and a `next_step` pointing at the report/filing flow.
  - `list_fulfillment_issues` — one order's issues plus its report-window eligibility, or the
    workspace-wide issues inbox (`status` filter incl. `open_any` = open + filed upstream,
    `store` filter, limit/offset paging). Read-only.
  - `check_fulfillment_issue` — the full issue (items, evidence attachments, provider-claim
    tracking, resolution) plus, by default, the provider-ready problem report: a copy-paste
    `summary_text` and the provider dashboard deep-link.
  - `resolve_fulfillment_issue` — one dispatcher for the rest of the lifecycle:
    `submit_upstream` (record the provider filing + claim reference; returns the dashboard link),
    `resolve` (close with a `resolution_type`), and `create_replacement` (one-click zero-charge
    replacement/reship draft order built from the affected items). The platform's structured
    replacement refusals (`recipient_unavailable`, `variant_unlinked`, `replacement_exists`)
    surface honestly with what-to-do-instead guidance (create the order manually / reuse the
    existing replacement) rather than a generic conflict.
  - Evidence uploads are multipart and stay in the ApparelHub UI; the tools say so explicitly
    instead of failing opaquely. Tool surface grows 74 → 78.

## [0.2.7] - 2026-07-07

### Fixed

- **Image generation no longer fails for valid models due to a near-miss `source` name or a
  synchronous response** (#70). Two independent bugs meant an agent that called `generate_image` /
  `design_apparel` / `iterate_design` with a slightly-off model name — or with any synchronous
  model — could see a failure even though the platform generated and saved the image:
  - `source` is now validated + normalized (case-insensitively) to its canonical `VALID_SOURCES`
    name before the request is sent, so `"seedream 4.5"` / `"SeeDream 4.5"` resolve to
    `Seedream 4.5`. An unknown name (e.g. `"Flux 1.1"` instead of `Flux 1.1 Pro`) now raises a
    clear `bad_request` that lists the valid sources with a "did you mean …" hint, instead of a
    confusing downstream failure.
  - `runGeneration` now parses the platform's **synchronous** success response (image nested under
    `generated_image`), not just the async-poll shape. This fixes **OpenAI** and **Grok Imagine**
    (the synchronous models), which previously reported `generation_failed` on every successful
    generation.

### Removed

- The unused `ASYNC_SOURCES` / `isAsyncSource` export (dead code — `runGeneration` inspects the
  actual response — and it had drifted out of sync with the platform's slow-model set).

## [0.2.6] - 2026-07-07

### Changed

- **Honest structured error attribution (epic #66 phase 2).** Every failure now carries a cause an
  agent can attribute truthfully — an agent can no longer "diagnose" an ApparelHub rate limit that
  never happened (the motivating incident: a harness-side 429 got reported as "the ApparelHub
  image endpoint is rate-limited" while ApparelHub had received no request at all). The generic
  `rate_limited` code is split in two: **`model_rate_limited`** (a specific model's upstream
  provider throttled — carries `source` + `retry_after`; the fallback ladder handles it by
  switching models) vs **`platform_rate_limited`** (ApparelHub's own per-key request throttle —
  back off; switching models will not help, so it is deliberately NOT fallbackable and surfaces
  immediately). A fetch that never got a response is now **`request_not_sent`** (replacing
  `network_error`): a transport failure at or near the caller that must never be attributed to
  ApparelHub. The async poll path parses the platform's structured failure string
  (`model_rate_limited: {source} throttled by provider (retry_after={n}s)`) into the same precise
  code, so async models (Nano Banana — the default) trigger the ladder on the code instead of a
  message heuristic. `fallback_trail` entries now include the structured `code` per abandoned
  model, and when EVERY rung fails with `model_rate_limited` the final error keeps that code with
  back-off guidance. Server instructions + `generate_image`/`design_apparel` descriptions state
  the attribution rule; see the new `docs/error-attribution.md`.

## [0.2.5] - 2026-07-07

### Added

- **Model-fallback ladder for image generation (epic #67).** A genuine model/platform rate limit or
  a transient failure now transparently retries with a *different* model before surfacing an error,
  so one throttled provider no longer fails the whole run (an unattended agent got stuck because
  every generation defaulted to the same model). `generate_image`, `design_apparel`, and
  `iterate_design` walk a short ladder of fast fallbacks on *different* providers — default
  `Nano Banana → Flux 1.1 Pro → OpenAI` (abstract art leads with OpenAI; edits stay on the two
  edit-capable models `Nano Banana → OpenAI`) — so a per-provider limit is escaped cheaply. Any
  substitution is reported in a new `fallback_trail` (empty when the first model worked;
  per-design for `design_apparel`). Only rate-limit/transient failures fall back
  (`rate_limited`, `upstream_unavailable`, `network_error`, `generation_timeout`, and a
  rate-limit-shaped `generation_failed`); validation, auth, forbidden, and not_found surface
  immediately. An explicit `source` still falls back by default (a produced design beats none, and
  the switch is visible in `fallback_trail`); the new `no_fallback` input disables it so a pinned
  source fails on that source alone.

## [0.2.4] - 2026-07-06

### Added

- **Connector-traffic observability (epic #36).** The hosted Lambda now emits one CloudWatch EMF
  metric per request (namespace `ApparelHub/MCP`): `Requests` + `LatencyMs`, dimensioned by
  `Outcome` and (for tool calls) `ToolName` — no per-identity dimension (low cardinality, no user
  data). A `${stack}-connector` dashboard (one per account) shows requests by outcome, tool-call
  volume by tool, latency p50/p99, and Lambda health. Rate limiting (per-connector AWS usage plan)
  and the paid-op spend cap (per-account image-generation limit) are inherited from the platform;
  see `docs/connector-controls.md`.


## [0.2.3] - 2026-07-06

### Fixed

- **`list_my_stores` now shows the fulfillment provider (and sales channels).** The store mapper
  read the wrong field names — `merchandise_providers`/`fulfillment_providers` and
  `ecommerce_integrations`/`integrations` — but the platform returns fulfillment under `providers`
  and channels under `active_integrations`. So every store came back "no fulfillment provider
  connected", which is impossible by design (a store always has one). Now reads the correct fields
  (old names kept as fallbacks). Sales channels also require the platform's store-list serializer to
  include `active_integrations` (an internal platform ticket).

## [0.2.2] - 2026-07-05

### Fixed

- **`design_apparel` no longer aborts an otherwise-good design when the keying step hard-fails.**
  Belt-and-suspenders for unattended runs: `process_transparency` already auto-recovers a tinted-green
  background in dominance mode (0.2.1), so if keying still can't finish (missing toolchain / a hard
  keyer failure) the design is kept with `transparency_clean: false` + a clear warning instead of
  crashing the run. Transient / auth errors (rate limit, upstream 503, auth) still surface so a
  scheduled run retries rather than silently shipping an unkeyed design.

### Changed

- **Hosted deploy: the platform base URL is now env-configurable (`APPARELHUB_API_BASE_URL`)** so the
  dev-account hosted server can integrate with the dev platform (`api.dev.apparelhub.ai`) instead of
  being a second door to prod (#35 dev domain). It flows through both tool calls and OAuth token
  resolution. The **stdio** server is unchanged — its base stays hardcoded and NOT overridable
  (a user must not be able to redirect their own key); the override is honored only in the hosted
  Lambda, whose environment is set solely by our IaC.

## [0.2.1] - 2026-07-05

### Fixed

- **Transparency keying no longer dead-ends on a tinted green background.** AI image models routinely
  render the "solid #00FF00" background as a tinted/muted green (e.g. `#80E77B`, `#A6FB93`), which the
  box keyer's chroma sanity check refused (to protect warm design elements) — with no way to override.
  A real unattended run got stuck regenerating a pure-monochrome design over and over. `process_transparency`
  (and `design_apparel`) now **auto-recover** by re-keying in green-dominance mode, which strips a tinted
  green screen safely (it only clears pixels where green clearly outweighs red *and* blue, so charcoal /
  white / warm art is preserved), and reports `keying_mode` + a note. New optional `background_mode`
  (`auto`/`box`/`dominance`) and `force` params let a caller pin the strategy. The generation prompt also
  pushes harder toward a flat, fully-saturated pure #00FF00 (no gradient/tint) to avoid the situation in
  the first place.

## [0.2.0] - 2026-07-05

### Added

- **48 capability tools** (surface grows 26 → 74) closing the read/act parity gaps a tool-vs-API
  audit found — the connector could read/create/sync but couldn't *manage* what exists — plus a
  generic escape hatch so a missing tool never blocks a user:
  - **Workspaces**: `list_my_workspaces` (resolve a workspace/client name to its uuid; the
    read/write tools already accept `workspace=<uuid>`).
  - **Orders**: lifecycle (`approve_order`, `unapprove_order`, `hold_order`, `cancel_order`,
    `confirm_order`, `submit_order_to_fulfillment`, `check_order_status`, `reconcile_order`) and
    design-approval holds (`list_order_holds`, `approve_order_hold`, `request_hold_changes`).
  - **Analytics**: `analytics_summary`, `analytics_timeseries`, `analytics_breakdown`,
    `analytics_ops`, `analytics_portfolio`.
  - **Collections**: full CRUD + `add_products_to_collection` / `remove_product_from_collection` /
    `sync_collection`.
  - **Cross-workspace transfer**: copy/move products + designs, each with a move-eligibility dry run.
  - **Store & order management**: store settings/lifecycle, order payment/ops, product
    archive/restore.
  - **Escape hatch**: `get_api_reference` (self-discover the agent API from the live OpenAPI spec)
    and `api_request` (call any `/agents/v1` endpoint; path-guarded against host escape + `..`).

### Changed

- The public-repo hygiene CI guard now keeps its forbidden-term list in a repo secret (it had
  hardcoded the very terms it forbids) and runs quiet, so no term/UUID/host reaches build logs.

## [0.1.1] - 2026-07-04

### Fixed

- Catalog provider discovery called `GET /merchandise`, a route that does not exist on the
  platform (404 -> every `browse_catalog` / `get_garment_details` call failed with `not_found`).
  The correct route is `GET /merchandise/providers`. Caught by the first real-surface field test
  of the hosted prototype (#38).
- Catalog mappers now read the live platform field names: listings carry the garment id as a
  numeric `provider_ref_id`, detail variants carry their id as `provider_ref_id` with string
  prices, Printful returns print templates per-variant (top-level `template_details` can be
  empty), and placement lives under `provider_location_ref_id`. Regression tests mirror the live
  response shapes.

### Added

- AWS Lambda Function URL entry point (`src/http/lambda.ts`): serves the tool surface over MCP
  streamable HTTP in stateless mode with JSON responses, static-bearer auth (header or
  path-embedded), fail-closed configuration, and an unauthenticated liveness probe. Plus a
  disposable SAM deployment under `deploy/prototype/` (hosted Phase 0.5, #38; the production
  hosted service with OAuth is the remote-MCP epic #31).

## [0.1.0] - 2026-07-02

### Added

- Foundation: MCP server over stdio, connection-level API-key auth, retry-aware REST client,
  structured error contract, progress-notification helper, telemetry opt-out shell, and the
  local-image bridge scaffold.
- Read tools: `list_my_stores`, `list_my_designs`, `list_my_products`, `list_my_orders`,
  `get_order_details`.
- Catalog tools: `browse_catalog`, `get_garment_details`, `recommend_garment`, with embedded
  garment knowledge (pricing floors, quality tiers, the BC 3001 AQUA-vs-Navy variant trap).
- Design tools: `design_apparel` + `iterate_design` and the split primitives `generate_image`,
  `process_transparency`, `verify_design_text`. Async-generation polling, local transparency
  keying (bundled `make_transparent.py`) with a dependency-named degrade notice, local OCR text
  detection, and the placement-dimensions helper.
- Product tools: `ship_product` + `update_product` / `delete_product` and split primitives
  `create_product`, `add_variants`, `sync_to_fulfillment`, `sync_to_channel`. Encodes the
  7-phase pipeline: correct create field names, two-phase mockup poll, variants-before-sync,
  fulfillment-before-ecommerce, draft-not-live default, pricing-floor enforcement, and the
  AQUA-vs-Navy variant guard.
- Systems of action: `analyze_what_works`, `auto_optimize_listings`, `cascade_price_change`,
  `recover_from_outage`. Own-account analytics, dry-run-by-default mutations that only take safe
  actions (archive not delete, keep listing state, respect floors), and failed-sync recovery.
- Safety tools: `verify_design_quality` (local QC gate: alpha/corners/premultiply, resolution,
  detected text; bundled `image_stats.py`) and `check_design_compliance` (advisory trademark /
  prohibited-content text heuristic with a clear disclaimer).
- Telemetry: a minimal, privacy-bounded per-tool-call signal (tool, outcome, error code, latency,
  and a strict allowlist of coarse features), buffered + fire-and-forget, off via
  `APPARELHUB_MCP_TELEMETRY=off`. The ingest endpoint is a pending backend workstream.
- Docs: full README (install + MCP config snippets for Claude Code / Cursor / Aider / claude.ai,
  env vars, privacy, skill-vs-MCP), a tool reference (`docs/TOOLS.md`), and a release runbook
  (`docs/RELEASING.md`). CI actions bumped to v5.
- CI (build + lint + test on Node 20/22) and a stubbed npm-publish workflow.

