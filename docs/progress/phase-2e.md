# Phase 2e — Dashboard: session log

Date: 2026-12-24 · Scope: `docs/17_Roadmap.md` sub-phase 2e only (DASH-1…6, CHECKIN-8
placeholder). Export/import and the Phase 2 exit review (2f) were not started.

## 1. Outcome

The dashboard (`/dashboard`, "Your vault") is now one page fed by one request,
`GET /dashboard`:

- **Check-in** (DASH-1, CHECKIN-8): still the first and most prominent card, still an honest
  placeholder. The API already returns the keys Phase 3 will fill (`state`,
  `last_check_in_at`, `next_check_in_due_at`), and never any grace-period timing.
- **Recipients** (DASH-2): name and relationship (opened in the browser), a status in words
  (`Ready to deliver` / `Nothing written yet`; anything unknown reads `Status unavailable`),
  item count, file count and size, an emergency-contact badge, and a link to the messages page.
- **Messages and files** (DASH-3): every item with its recipient, type and the ciphertext
  size of its files, linking to the right editor.
- **Storage** (DASH-4): the existing meter, plus one line explaining any gap between the
  per-item sizes and the quota figure (unfinished uploads and deleted files awaiting purge).
- **Security checklist** (DASH-5): "n of 4" with a word and an icon per check and a link to
  fix each unfinished one: Recovery Key saved, two-factor, emergency contact, devices reviewed.
- **Trusted devices** (DASH-6): the session list with revoke (the same component and rules as
  the Security page) and a "These are all my devices" button.

After a page reload the vault is locked. The dashboard then still shows check-in, storage,
score and devices, and replaces the two lists with counts and a link to unlock on the
Recipients page. No name or title is shown, and none is sent in the clear.

| Check | Result |
|---|---|
| Backend tests | **118 passed**, 1,334 assertions (108 before + 10 `DashboardTest`) |
| Frontend tests | **139 passed** (122 before + 6 `dashboardApi` + 11 `DashboardCards`) |
| `npx tsc --noEmit` / `npm run build` | clean / clean |
| `npm run lint` | 0 errors; the same 3 pre-existing warnings |
| `npm audit` | **0 vulnerabilities** after a DOMPurify patch (see §2) |
| Browser check, dev server, scratch SQLite | **20/20**, zero console errors |

## 2. Process

- Read the handoff, `AI_RULES.md`, the requirements, the API spec and the 2d log; confirmed the
  baseline (backend 108, frontend 122) before changing anything.
- Wrote **Decision #32** and the spec changes first (docs commit), then the backend, then the
  frontend, as the project rules require.
- Applied the new migration to the dev MySQL database after `artisan migrate --pretend`
  (one nullable column). Browser checks ran on a scratch SQLite file, not the owner's data.
- `npm audit` had gone from 0 to 1 high advisory since 2d (DOMPurify `SAFE_FOR_TEMPLATES`
  bypasses). The code never sets `SAFE_FOR_TEMPLATES`, so it was not exploitable here, but it
  is the sanitizer for user HTML, so it was patched (`npm audit fix`, commit `52586b8`).
  **Mistake and repair:** the patched release changes its types so `sanitize()` may return
  `null`; I committed and pushed the lockfile before noticing `tsc` and the build failed. The
  next commit (`a89a368`) made `sanitizeHtml` return an empty string in that case (fail
  closed — never the raw input). `main` was broken between those two commits only.

## 3. Decisions (`docs/19_Decision_Log.md`)

**#32 — Dashboard shape.** One aggregate of sealed data (names and titles stay ciphertext,
the browser opens them); recipient status is *derived* (`ready` = has a live item, else
`empty`) and Phase 3 adds delivery states; per-item storage counts completed, live attachment
ciphertext bytes only (the quota's unit); the security score is a four-item checklist, not a
weighted number; "devices reviewed" is an explicit act that lapses after
`legacyvault.devices_review_days` (90); a locked vault shows counts and a link rather than a
second unlock form; recent `integrity.check_failed` entries are *not* surfaced (they are
unverifiable client claims, Decision #31).

No promised security property is weakened: the aggregate adds only counts and byte sizes the
server already stores in the clear.

## 4. What was built

### Backend
- `GET /dashboard` — `DashboardController`, `BuildDashboardAction`, `DashboardDto`. Own rows
  only; the item query never selects the body; attachment totals are one grouped query.
- `POST /auth/sessions/reviewed` — `SessionActions::markReviewed`, audit event
  `session.devices_reviewed` (no metadata).
- Migration `2026_12_24_100000_add_devices_reviewed_at_to_users`; config
  `legacyvault.devices_review_days`.

### Frontend
- `features/dashboard/`: `dashboardApi.ts` (fetch, review, open names/titles with integrity
  reporting), `SecurityChecklist`, `RecipientsCard`, `ItemsCard`, the rebuilt `DashboardPage`.
- `features/security/DeviceList` extracted from the Security page so both pages share one
  revoke flow. Its CSS moved with it.
- en/ar strings in `dashboard.json` (key parity is enforced by the locale test). No plural
  keys: counts are written as "Items: 3" because the parity test needs identical key sets.

## 5. API example

```json
GET /api/v1/dashboard
{
  "checkin": { "state": "not_configured", "last_check_in_at": null, "next_check_in_due_at": null },
  "recipients": [{ "id": 7, "name_enc": "…", "relationship_enc": "…", "status": "ready",
                   "item_count": 1, "attachment_count": 2, "attachment_bytes": 1536,
                   "preferred_methods": ["email"], "is_emergency_contact": false }],
  "items": [{ "id": "3f0c…", "recipient_id": 7, "item_type": "file_bundle", "title_enc": "…",
              "content_key_wrapped": "…", "aad_version": 1, "position": 0,
              "attachment_count": 2, "attachment_bytes": 1536, "created_at": "…", "updated_at": "…" }],
  "storage": { "limit_bytes": 10485760, "used_bytes": 1536, "trashed_bytes": 0 },
  "security": { "passed": 2, "total": 4, "checks": [ … ] },
  "devices": [ … ]
}
```

## 6. Tests added

- `DashboardTest` (backend, 10): auth and active-account gate; empty account and placeholder
  shape; derived status, counts and per-item bytes with sealed names that open again (real
  crypto); unfinished and deleted files count towards the quota but not an item; deleted
  recipients/items are not listed; another account's data never appears; the checklist
  follows 2FA, emergency contact and review; a review lapses between day 89 and day 91 and
  can be renewed; the review is audited without metadata; the devices list equals
  `GET /auth/sessions`.
- `dashboardApi.test.ts` (6): opens names, relationships and titles with real WebCrypto; a
  tampered name, a name sealed for another account, an item re-pointed at another recipient
  and a tampered title each come back `null` and are reported by ID only; request shapes.
- `DashboardCards.test.tsx` (11): status and done/to-do are words; fix links; unknown status is
  neutral; unreadable names/titles are flagged; sizes use Western digits in Arabic; empty states.

## 7. Browser check (Playwright, scratchpad only, not in the repo)

Vite dev server → API on 8031 with a scratch SQLite database; both servers stopped afterwards.
**20/20**: empty account (1 of 4, set-up prompt, 10 MB meter, current device); a recipient
added through the UI appears decrypted with "Nothing written yet"; after a full reload the lists
say the vault is locked, show counts and leak no name or title, while score, storage and
devices still show; after unlocking and returning in-app the message title decrypts (Arabic
mixed with English) and the recipient reads "Ready to deliver", "Items: 1"; "These are all my
devices" lifts the score to 2 of 4; zero console errors.

Not re-run this time: the production build under the exact CSP header (done in 2d). Nothing
here adds inline script, inline style or `eval`; it is worth repeating at the 2f exit review.
Arabic/RTL was covered by unit tests and the mixed-script title, not by a screenshot pass.

## 8. Not done / deliberately left out

- Surfacing `integrity.check_failed` on the dashboard (Decision #32; revisit with the Phase 4
  audit-log viewer).
- Check-in dates and state (Phase 3).
- Delivery states for recipients (Phase 3); the status enum is built to take them.
- A per-file listing on the dashboard (it is on the item's own page).

## 9. Open questions, limitations, deferred work

- The dashboard reuses the existing integrity "surfaces" (`list`, `recipients`) rather than
  adding a `dashboard` surface, to avoid changing the Decision #31 allow-list for a label.
  A report from the dashboard therefore looks like one from a list.
- The dashboard query is always refetched on mount (`staleTime: 0`), because edits made
  elsewhere would otherwise appear up to 30 s late. It is one indexed read per table.
- "Devices reviewed" does not notice a *new* device appearing after a review; it only lapses
  by time. A "new device since review" rule is possible later.
- **Carried, unchanged:** Phase 3 must decide how a recipient's browser receives opened
  content (2d §9); row-lock concurrency is not load-tested (Phase 4); `ApiException`s are noise
  in `laravel.log`; Pint is not clean; the UI language resets on reload; account deletion must
  purge files first.

### Open questions for the owner

- None blocking.

## 10. Commits

| Commit | Subject |
|---|---|
| `1fa1ad2` | docs: resolve Phase 2e spec gaps (Decision #32) and specify GET /dashboard |
| `9c2ecb0` | feat: GET /dashboard aggregate and explicit device review for the security score |
| `f7cf5fd` | feat: dashboard with check-in placeholder, recipients, items, storage, security checklist and devices |
| `52586b8` | chore: bump dompurify to patched release (npm audit: 0 vulnerabilities) |
| `a89a368` | fix: sanitizeHtml fails closed when DOMPurify returns no fragment |
| (this commit) | docs: Phase 2e session log, roadmap and README — tagged `phase-2e` |
