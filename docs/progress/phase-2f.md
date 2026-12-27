# Phase 2f — Export/import and Phase 2 exit review: session log

Date: 2026-12-27 · Scope: `docs/17_Roadmap.md` sub-phase 2f (VAULT-10, Flow 9, the Phase 2
exit review). Phase 3 was not started.

## 1. Outcome

A new **Backup** page (`/backup`, en/ar):

- **Download a backup:** after the password is re-entered, the browser reads the vault,
  checks that every entry decrypts, and saves one sealed `.lvbackup` file.
- **Restore from a backup:** pick a file, give the password or Recovery Key that was current
  when it was made, see what is inside, confirm. Everything is added to the current account,
  re-encrypted under its own keys. Nothing existing is changed.

Spec gaps were settled first as **Decision #33**; `06` §21–22, `08`, `02` Flow 9 and `05`
§7/§17 were updated to match.

## 2. What was built

| Area | Change |
|---|---|
| API | `POST /backup/export` (password step-up, replaces the unshipped `GET`), `POST /backup/import` (preflight + audit), `POST /backup/import/attachments` (batch declaration, ≤ 100) |
| Limits | `backup` 10/hour/user; `backup-declare` 30/hour/user |
| Audit | `backup.exported`, `backup.export_failed`, `backup.import_started` (counts and sizes) |
| Format | `crypto/backup.ts`: versioned container, Backup Key by HKDF, header bound as AAD, 64 MiB cap |
| Client | `features/backup/`: strict manifest schema, one decrypt-and-validate pass shared by both directions, export, import, `429` back-off |
| Reuse | `sendChunks()` split out of `uploadAttachment()`; `lib/saveBlob.ts` |

No migration.

## 3. Verification

| Check | Result |
|---|---|
| Backend tests | 126 pass (was 118) |
| Frontend tests | 157 pass (was 139) |
| `tsc`, production build | clean |
| Lint | 0 errors (3 old warnings) |
| Browser, production build under the exact `14` §1a headers, scratch SQLite | 12/12, no CSP violations |

The browser run filled account A through the UI (recipient, message, file collection with a
1.2 MB two-chunk file), exported, restored into a new account B with A's **Recovery Key**,
previewed and downloaded there (byte-identical), and checked Arabic/RTL and a 375 px width.
The static files were served by a small Node server that reads the headers out of `14` §1a —
not by Apache, so `.htaccess` itself is still to be verified at deployment (Phase 4).

A 2d preview test turned out to be flaky under CPU load: it expected two damage reports in a
fixed order although the entries are opened concurrently. The assertion is now
order-independent; no product code changed. The backup tests also got a longer timeout,
since most run Argon2id at full cost.

## 4. Phase 2 exit review

### Raw-dump check (`18_Threat_Model.md` scenario 1)

After the browser run, the SQLite database, the attachment directory, the new part of
`laravel.log` plus the server output, and the exported file were searched for unique markers
placed in every sensitive field (recipient name and relationship, message title and body,
collection title, filename, file bytes, MIME type), both passwords and the Recovery Key — in
UTF-8, lower case, UTF-16, hex and base64.

- **Result: no hit anywhere.** A first version of the search skipped forms shorter than
  8 bytes, so the recipient name and message title had not been looked for as plain text.
  It was corrected, given a control that plants every marker and requires it to be found,
  and rerun on the same files.
- Control: recipient and account email **were** found in the database (documented exposure),
  so the search was reading real data. Neither appears in the export file, the attachment
  files or the log.
- Both accounts had all three wrapped key copies, with no extra rows after the import.
- The database is SQLite, not the production MySQL; the columns and what is written to them
  are the same.

The review found that scenario 1 listed less plaintext than the schema holds (entry counts,
types and order, delivery methods, timestamps, ciphertext lengths, session and device
records). Nothing changed in the code; `18` now says so.

### Exit criteria and requirements

- Build a multi-recipient legacy, preview it accurately: met (2a–2e suites and browser runs).
- Unreadable from a raw database dump: met, above.
- VAULT-1…2, 4…10, DASH-1…6 (1 a placeholder), CHECKIN-8 (placeholder), NFR-3: shipped.
- **VAULT-3 is not met as written** — see §5.

## 5. Open questions for the owner

- **VAULT-3** says a user can create a "legacy" — a *named* collection of recipients and
  content. No document models that name and nothing implements it: each account has exactly
  one unnamed vault. Either amend the requirement ("the account's vault is the legacy") or
  add a name (and decide whether it is encrypted and whether there can be more than one).
  This should be settled before Phase 3 starts (`AI_RULES.md` #15).

## 6. Limitations and deferred work

- A restore that fails part-way keeps what it wrote, and since files are uploaded last, some
  messages or collections may lack their files. There is no resume, and running it again
  duplicates. No rollback, because deleting recipients needs the password and leaves them in
  Recently deleted.
- The whole file is held in memory while it is checked (≤ 64 MiB).
- Export reads one request per item; a large vault meets the 120/min limit and waits.
- Restoring does not bring back the emergency contact or account settings (by design).
- A wrong backup-file password is a client-side failure and is not audit-logged: the server
  never sees the file.
- `backup-declare` lets a signed-in user declare far more files per hour than the ordinary
  20; the storage quota still bounds storage (Decision #33).
- **Carried, unchanged:** recipient content delivery design (2d §9), concurrency load test,
  `ApiException` log noise, Pint, language reset on reload, account deletion must purge files.
