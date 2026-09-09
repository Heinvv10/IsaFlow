# K-077 fix — mirrored documents were never extracted

**Trigger.** `imapMirrorService.ingestAttachment` wrote the attachment MIME
(`application/pdf`) into `captured_documents.file_type`. `captureRouterService`
looked that value up in a table keyed by extension (`pdf`, `jpeg`, …), missed,
fell back to `application/octet-stream`, and returned `null` before fetching any
bytes. The event was then marked `extracted` carrying no extraction — a silent
no-op that reads as a successful empty document.

**Before / after.**
- Mirror: `file_type` now carries the extension key, the same form the upload
  route and the WhatsApp service already store. An attachment whose MIME is not
  in the map is skipped and logged instead of ingested; if a message yields no
  ingestable attachment the scan logs `skipped_no_attachment`.
- Router: `fileTypeToMime` accepts either form (extension key or MIME, with the
  `image/jpg` alias and any `; charset=…` parameter stripped) and returns `null`
  when the value names no supported type. The misnamed `MIME_TO_EXT` is now
  `EXT_TO_MIME`, which is what it always was.
- Router: a genuinely unsupported type now ends the event at `failed` with
  `error = 'Unsupported file type: <value>'`, not `extracted`.

**Files.** `src/modules/accounting/services/capture/imapMirrorService.ts`,
`src/modules/accounting/services/capture/captureRouterService.ts`.

**Tests.** `tests/unit/services/capture/captureRouter-k077-mime-vs-extension.test.ts`
(8 unit), `tests/integration/capture-mirror-file-type.int.test.ts` (3 real DB:
the mirror write, a legacy MIME row re-extracting with a second company's
identical row untouched, and the honest failure). The existing
`captureRouterService.test.ts` case that pinned `extracted` for an unsupported
mime now asserts `failed` (22 pass). Mutation check: reverting both production
files takes the unit file to 6 failed / 2 passed and the integration file to
3 failed / 0 passed.

**Migration / rollback.** None. Revert is the two source files.

**Historical-data impact.** Every mirrored document already in the database
carries a MIME in `file_type`, has no extraction, and its event reads
`extracted`. The raw bytes survive, so re-running `routeEvent` backfills them —
the integration test proves that path. NOT run against production; sequence any
backfill deliberately, because re-extraction costs VLM calls and will surface
documents users have never seen in the review inbox. Read-only impact query:

```sql
SELECT cd.company_id, count(*) AS docs, min(cd.created_at) AS first, max(cd.created_at) AS last
FROM captured_documents cd
JOIN capture_events ce ON ce.captured_document_id = cd.id AND ce.company_id = cd.company_id
WHERE ce.channel = 'imap_mirror' AND cd.file_type LIKE '%/%'
GROUP BY cd.company_id;
```

**Limits.** No backfill is executed here. Other producers writing `file_type`
are unchanged; the router now tolerates both forms rather than enforcing one.
