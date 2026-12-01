# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Pixie Girl Hub — a multi-entity ERP/CRM/E-commerce platform serving two Nigerian companies (Pixie Girl Global + Faitlynhair) from one codebase. Single Node.js backend (Express + PostgreSQL 16 + Redis + Socket.io) with a React admin frontend. No ORM — raw parameterised SQL throughout. 425 tables across 3 schemas (`shared`, `pixiegirl`, `faitlynhair`). Implements the Pixie Girl Hub Product Description V2.2 spec.

## Commands

### Backend (root)

```bash
npm install                        # install backend deps
npm run dev                        # start backend with nodemon (port from .env, default 7000)
npm start                          # production start
npm test                           # all unit tests (Jest)
npm run test:unit                  # unit tests only
npm run test:integration           # integration tests (requires RUN_DB_TESTS=1 + live DB)
npx jest tests/unit/utils/money.test.js          # run a single test file
npx jest tests/unit/utils/money.test.js -t "name" # run a single test by name
npm run lint                       # eslint src/
npm run lint:fix                   # eslint autofix
npm run format                     # prettier
npm run smoke                      # smoke test (needs live DB + migrations)
npm run workers:start              # BullMQ worker process
```

### Database provisioning (sequential)

```bash
npm run db:create
npm run db:migrate:shared
npm run db:bootstrap:pixiegirl
npm run db:bootstrap:faitlynhair
npm run db:seed
npm run db:verify                  # asserts per-schema table counts (scripts/verify-schema.js)
npm run db:repair                  # rebuild missing brand tables
npm run user:create-admin          # create admin user
```

### Admin frontend (`apps/admin/`)

```bash
cd apps/admin && npm install
npm run dev                        # Vite dev server on http://localhost:5173
npm run build                      # tsc -b && vite build
npm run lint                       # eslint ts,tsx
```

The Vite dev server proxies `/api/*` and `/media/*` to `localhost:7000` (the backend). Override with `VITE_API_PROXY_TARGET`.

### Hub-system reference client (`client folder for hub-system/`)

This is the **engineering reference** — a full-featured client to clone and simplify. Port 3000. Has its own `package.json`. Path aliases: `@/`, `@components/`, `@pages/`, `@hooks/`, `@services/`, `@stores/`, `@utils/`, `@lib/`, `@assets/`, `@types/`, `@typedefs/`.

## Architecture

### Backend module pattern

Every module lives in `src/modules/<name>/` with a fixed file shape:

- `<mod>.routes.js` — Express router, mounted under `/api/v1/<module>`
- `<mod>.controller.js` — thin HTTP handlers (req/res only, no business logic)
- `<mod>.service.js` — business logic, transactions, event emission, audit
- `<mod>.repo.js` — parameterised SQL only; honours permission scope (`all`/`team`/`own`)
- `<mod>.validator.js` — Zod input schemas
- `<mod>.events.js` — domain events (Socket.io + AI + audit subscribe to these)

Controllers never call repos directly. Services never touch `req`/`res`. Repos never emit events.

### Request lifecycle

```
HTTP → helmet/cors/compression/request-id → authMiddleware (JWT → req.user)
→ brandContextMiddleware (X-Brand-Context → req.brand) → requirePermission (→ req.permission_scope)
→ validator (Zod parse) → controller → service (transaction + repo + events + audit) → JSON response
```

### Data isolation

Three PostgreSQL schemas in one database. `shared.*` (107 tables) holds identity, contacts, audit, AI, intercompany, access matrix, workflows. `pixiegirl.*` and `faitlynhair.*` (159 tables each) are identical in structure, completely separate in data. Every query uses `req.brand` to select the schema. No RLS yet — isolation is enforced at the application layer via brand context middleware.

### Cross-module services (`src/services/`)

Shared infra: storage, email, WhatsApp, SMS, PDF, encryption, LLM, embeddings, media processing, payment gateways (Paystack/Opay/Nomba/Stripe), FX rates, numbering (document sequences).

### Workflow engine (`src/workflows/`)

Data-driven approval routing via `workflow_definitions` → `workflow_instances` → `workflow_decisions`. Used by expenses, purchasing, sales discounts, pricing changes, intercompany, campaigns. Supports thresholds, multi-stage, timeouts, deputies, escalation.

### AI layer (`src/ai/`)

Praxis AI agent: LLM orchestrator + RAG pipeline + action catalogue. Permission-inheriting — the AI can only do what the requesting user can do. Usage metered per brand.

### Background jobs (`src/jobs/`)

BullMQ queues + node-cron schedulers. Run in a separate worker process (`npm run workers:start`) or in-process during dev.

### Real-time (`src/realtime/`)

Socket.io with Redis adapter. Rooms: `brand:{pixiegirl|faitlynhair}:<resource>`, `user:{uuid}:<resource>`. Events flow from `<mod>.events.js` → Socket.io rooms (controllers never emit directly).

## Frontend architecture (admin app)

### Design canon (mandatory — read `docs/FRONTEND_INSTRUCTION_MUST_READ.md`)

Before building any frontend module, you **must** run the 10-question gate defined in the canon. The three companions to always open together:

1. `docs/FRONTEND_INSTRUCTION_MUST_READ.md` — design system SSOT
2. `docs/frontend-demo/index.html` — approved visual reference
3. `client folder for hub-system/` — engineering reference to clone and simplify

Field/endpoint truth: migration SQL → `docs/openapi.yaml` → `docs/Frontend_Engineering_Guide_v2.2.md`.

### Key rules

- **Palette "Maroon Noir"**: dark default with deep-red accent `#690909`. Two-layer theming (Layer A = platform skin, Layer B = business tint). Never inline a hex, font, or radius — use CSS variable tokens.
- **Glassmorphism** on all overlays, dropdowns, drawers, menus.
- **Typography**: Playfair Display (headings/numerals), Montserrat (body), JetBrains Mono (money figures).
- **Entity scope on every API call** via `X-Brand-Context` header and TanStack Query keys.
- **Money via `MoneyText`** component — NGN-based, never recompute history with live FX rate.
- **Permission-aware rendering** — hide controls the user lacks permission for; the API enforces.
- **Four states on every screen**: loading skeleton, empty (with CTA), error (with retry), permission-denied.
- **Workflow-gated writes** submit to `workflow_instances`, not target tables; show the approval chain before submit.
- **Mobile-first**, then desktop. PWA standards.

### State management

- **Client state**: Zustand stores (`auth`, `business`, `ui`, `nav`)
- **Server state**: TanStack Query v5 (entity-scope in every query key; mutations invalidate)
- **Auth tokens**: access token in memory, refresh in httpOnly cookie — never localStorage

### Path alias

`@/` maps to `apps/admin/src/` (configured in `vite.config.ts` and `tsconfig.json`).

## Conventions

- **No ORM.** Direct `pg` queries with parameter binding.
- **No TypeScript on backend**; JSDoc + Zod for runtime typing. Frontend is TypeScript.
- **Async/await everywhere.** No callbacks, no `.then()` chains.
- **Errors**: throw `AppError` with `code`, `httpStatus`, `userMessage`. Never leak SQL/stack traces.
- **Naming**: files `kebab-case.js` or `snake_case.js` (consistent within module), DB tables `snake_case`, functions `camelCase`, constants `SCREAMING_SNAKE_CASE`.
- **Money**: use `decimal.js` for arithmetic, always 2dp, strings in API payloads.
- **IDs**: UUIDv4 everywhere. Dates: ISO 8601.
- **Logging**: Pino with request correlation ID (`X-Request-Id`).

## Key documentation

- `docs/ARCHITECTURE.md` — system design, request lifecycle, security
- `docs/SCHEMA.md` — all 425 tables
- `docs/API_CONVENTIONS.md` — REST contract, headers, errors, pagination, money format
- `docs/RBAC.md` — 5-layer access (entity → module → action → record → field)
- `docs/WORKFLOWS.md` — workflow engine internals
- `docs/AI_PRAXIS.md` — Praxis AI agent, RAG, guardrails
- `docs/ENTITY_ISOLATION.md` — schema-per-business design
- `docs/CONFORMANCE_GAPS.md` — pending V2.2 spec items
- `docs/STOCK_COUNT_IMPORT.md` — turning a physical stock-count spreadsheet into the system's on-hand figures, from Stock → Adjustments → **Import Count** or the `stock:import-count` CLI (both share one reconciliation): why Goods Reception *adds* while a `count` adjustment *replaces*, the four-axis (colour × texture × cap × size) row matching, the blank-cell / not-on-the-sheet decisions that make a sheet a true SSOT, and the interlocks that stop a half-matched sheet emptying the shelf
- `docs/ORDER_AMENDMENTS.md` — "Change Order": amending an order's products/delivery after it was placed (and paid), and how stock, the GL, the invoice, Studio and Logistics are reconciled in one transaction
- `docs/PREORDER_STOCK_DEDUCTION.md` — fulfilling a pre-order when its stock arrives: on any receipt the Hub *draws* stock for paid pre-orders and *reserves* it for unpaid ones (paid-first, oldest-first) before exposing it to a new sale, why the books stay right (order.paid already posted COGS; the `sale` movement is GL-excluded), the idempotency that stops a double-draw, the live outbox path (`stock.received`) plus the every-deploy reconcile safety-net (`npm run backfill:preorder-allocations`), and the email-only "your pre-order has arrived" customer button
- `docs/PAYMENT_PROOFS.md` — attaching the customer's bank slip / transfer screenshot to a recorded payment and viewing it any time: the two ways in (with the payment in one commit, or **Add proof** on the payment's row afterwards), why a proof uploaded on an invoice hangs off the **order's** payment so both screens show the one file, the Documents-gateway storage (no new table), the ownership fence that stops a sales grant reading the whole file registry, and the type/size/count limits
- `docs/REFUNDS.md` — Payments → **Refund** (credit notes retired): one-step refund against a paid/part-paid invoice found by customer, order # or invoice #; how the amount is split across Customer Deposits / Other Income / AR / Sales Returns, why a deposit refund nets off the order's paid amount (000397 trigger), refund-and-cancel in one transaction, idempotency and locking
- `docs/TEMPORARY_DISCOUNT.md` — Catalogue → Styled → **Temporary discount**: a real site-wide sale (₦ + $ website/POS prices, every channel), scheduled start, edit-safe end, the **Bundles** block (bundles never discounted twice — components always priced pre-sale), the **Services** block (services — the Service Catalogue and products typed `service` — keep full price unless the owner says so), the order's sale record (`temporary_discount_id`, `presale_unit_price_ngn`, `sale_savings_ngn`), the items table every bundle path reads pre-sale prices from, and the USD-reprice interlock
- `docs/USD_FOLLOWS_NGN.md` — dollar prices follow the Naira price automatically: the `shared.fn_usd_follows_ngn` trigger sets every $ to ₦ ÷ the approved rate (`catalogue_config.usd_fx_rate` + `usd_rounding`) the moment a ₦ price is written; Care SKUs, no-rate brands and the two bulk writers that set $ themselves (`set_config('pgh.usd_explicit','on',true)` — temporary discount start/restore, rate tool apply/undo) are left alone; the one-off deploy sync (incl. a live sale's $ records), ₦0 → $0, and the read-only admin $ box (`AutoUsdField`)
- `docs/SALES_COLLECTIONS_AND_CASH_KPI.md` — Sales collections (Outstanding Balance vs Partially Paid, what is and is not a receivable) and why the monthly money KPI is **Cash Collected** (payment ledger) rather than gross order value labelled "revenue"
- `docs/FRONTEND_SCREEN_REQUIREMENTS.md` — per-module UI detail
- `docs/Frontend_Engineering_Guide_v2.2.md` — screens, tables, states per module
- `docs/openapi.yaml` — full OpenAPI spec (413KB)
- `docs/PRODUCTION_READINESS_AND_ARCHITECTURE_AUDIT.md` — comprehensive audit
- `docs/PDF_RENDERING_SETUP.md` — how PDF generation works + how to set up headless Chrome on any deploy target (the "works locally, fails live" gotcha)
- `docs/UPLOAD_SIZE_LIMITS.md` — fixing HTTP 413 on uploads: the Cloudflare → nginx `client_max_body_size` → multer cap chain (the upload "works locally, fails live" gotcha)
- `docs/DEPLOY_GIT_AUTH.md` — fixing a production deploy that dies at `fatal: could not read Username for 'https://github.com'`: how the VPS `git fetch` authenticates (a token forwarded from Actions into a per-invocation credential helper — never stored on the box) and how to repair the checkout by hand
- `docs/WHATSAPP_CALLING.md` — inbound WhatsApp voice calls (Cloud API Calling): Meta setup, ring choreography, WebRTC answer flow, missed-call follow-ups
- `docs/INSTAGRAM_APP_REPLY_SYNC.md` — staff replies sent from the Instagram app sync into the Hub via message echoes: echoes ride the `messages` webhook field (`is_echo` flag — Instagram has NO separate `message_echoes` field, that's Messenger-only), subscriptions self-healed hourly by the `ig-echo-watchdog`, the senderless-bubble constraint fix (000361), unread semantics, `npm run diag:instagram-echoes` (is it Meta or us?), `npm run backfill:instagram-history`
- `docs/PRAXIS_KNOWLEDGE_BASE.md` — the whole-system navigation guide Praxis is trained on (module → route → permission → tabs → "how do I…" tasks). **Keep it seeded — see below.**

## Praxis knowledge base must stay seeded

`docs/PRAXIS_KNOWLEDGE_BASE.md` is what Praxis retrieves to answer "how do I… / where do I…" questions and hand users a direct in-app link. It's generated from the live codebase (`apps/admin/src/router.tsx`, `apps/admin/src/lib/modules.ts`, `src/shared/access/access.catalog.js`), so if the code changes and the doc doesn't, Praxis starts giving **dead links and wrong steps**. **Any user-facing change — a new/renamed/re-routed page, a module add/remove, a new or renamed tab or primary action button, a changed task flow, or a new public-link shape — must update this doc in the SAME PR.** Seeding is then **automatic**: the file is in the RAG ingest manifest (`scripts/ai-ingest-docs.js` `MANIFEST`), so every deploy runs `npm run ai:reindex` (`.github/workflows/ci.yml`) and re-embeds the changed chunks — merge to `main` and Praxis re-learns it. (A *new* nav doc file must be added to that manifest; for an immediate refresh without deploying, run `npm run ai:reindex` on the VPS or upload the file at **AI Control → Knowledge & Training** `/ai-control/training`.) Pure backend/test/style/copy changes that don't alter navigation or task steps don't need it. Treat it like the RBAC catalog: a feature isn't "done" until the knowledge base reflects it. See README "Praxis knowledge base (keep it seeded)".

## RBAC model (5 layers)

1. **Entity** — which business (PXG/FLH) the user can access
2. **Module** — which of the 37 modules they can see
3. **Action** — view/create/edit/delete/approve/export per module
4. **Record** — scope: `all` (everything), `team` (their team), `own` (their records)
5. **Field** — cost, salary, factory origin hidden from non-privileged roles

CEO role bypasses permission checks. 15 seeded system roles; custom roles are creatable. Middleware: `requirePermission(module, action)` sets `req.permission_scope`.

**Module list is a single source of truth.** `src/shared/access/access.catalog.js` `MODULES` must equal the distinct `requirePermission(module, …)` keys enforced in `src/`, and each nav module in `apps/admin/src/lib/modules.ts` carries a `permission` field so the admin UI hides modules a user can't access (the API enforces regardless). When you add/remove a module, update the catalog + nav mapping (and purge stale `shared.permissions` rows) in the same PR — see README "RBAC & module governance".

## Migrations

15 shared migrations in `migrations/` + 20 brand-template migrations in `migrations/template/` (placeholder `__SCHEMA__` substituted at bootstrap). Migrations run as a one-shot pre-deploy job, never auto on boot.
