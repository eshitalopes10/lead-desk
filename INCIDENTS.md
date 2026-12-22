## Bug #1: Late-night leads missing from daily summary

### Investigation
The daily digest calculates the previous day's date in India Standard Time (IST). The start boundary was constructed without an explicit timezone offset, making it dependent on the server's local timezone.

### Root Cause
The start of the digest window used `new Date(`${ymd}T00:00:00`)`, which interpreted midnight according to the server timezone. On a UTC server, this resulted in an incorrect start boundary and could exclude leads submitted during the IST day.

### Fix
Updated the start boundary to explicitly use the IST offset:

```javascript
const start = new Date(`${ymd}T00:00:00+05:30`);
```

The end boundary already specified `+05:30` and was left unchanged.

### Regression Test
Added a test in `test/leads.test.js` to verify the expected IST date boundaries under a UTC timezone.

### Verification
- Regression test passed after the fix.
- Test suite: 5 passed, 0 failed.
- Verified with `TZ=UTC`.

## Bug #2: “Leads today” counter resets on AWS Lambda

### Investigation
The dashboard counter was maintained using the in-memory variables `leadsToday` and `counterDay` inside `createApp()`. The `/api/stats` endpoint returned this local counter value.

### Root Cause
AWS Lambda may run multiple application instances. Each instance has its own memory, so the counter was not shared across instances and could reset when an instance restarted.

### Fix
Removed the in-memory counter and its increment/reset logic. Updated `/api/stats` to calculate the count directly from the SQLite `leads` table using the current IST date boundaries.

### Regression Test
Added a test in `test/leads.test.js` that starts multiple app instances sharing the same database, creates a lead through one instance, and checks the count through another.

### Verification
- Regression test failed before the fix (`0 !== 1`).
- Regression test passed after the fix.
- Test suite: 6 passed, 0 failed.

## Bug #3: Leads list is slow with a few hundred leads

### Investigation
The leads-list endpoint fetched all leads and then executed additional database queries for each lead to retrieve the owner name and notes count. This created an N+1 query pattern. The notes-count query also filtered by `notes.lead_id`, which had no index.

### Root Cause
Repeated database queries increased the work required to list leads. The missing index on `notes.lead_id` made notes-count lookups less efficient as the dataset grew.

### Fix
Replaced the per-lead owner and notes queries with a consolidated SQL query using a LEFT JOIN and a notes-count subquery. Added a new migration, `004_notes_lead_id_index.sql`, creating an index on `notes(lead_id)`.

### Regression Tests
Added tests verifying that the leads list includes correct owner names and notes counts, and that the notes table has the expected index.

### Verification
- Test suite: 8 passed, 0 failed.
- Existing migrations were not modified.

## Bug #4 — Sales managers could access leads from other teams

**Issue:** The lead access scope treated both admins and managers as unrestricted users. This allowed a sales manager to view accounts-team leads.

**Root cause:** `leadScope()` returned `1 = 1` for managers, bypassing team-level filtering.

**Regression test:** Added a test that creates a sales lead and an accounts lead, then verifies that a sales manager can only retrieve the sales lead. The test failed before the fix because two leads were returned instead of one.

**Fix:** Updated `leadScope()` so admins retain unrestricted access, while managers are filtered by their assigned team using `leads.team = ?`.

**Verification:** `npm test` — 9 tests passed, 0 failed.

## Bug #5 — Existing notes appeared empty after content migration

**Issue:** Historical notes appeared empty in the lead details API after the notes content migration.

**Root cause:** Migration `003_notes_content.sql` added a `content` column but used `WHERE content IS NOT NULL` while copying data from `body`. Existing rows had a NULL content value, so their note text was not copied.

**Regression test:** Added a test that inserts a historical note with text in `body` and NULL in `content`, then verifies that the lead details API returns the original note text. The test failed before the fix because the API returned NULL.

**Fix:** Updated the GET `/api/leads/:id` query to use `COALESCE(notes.content, notes.body) AS text`, falling back to the legacy body column when content is empty.

**Migration safety:** The already-applied migration `003_notes_content.sql` was not modified.

**Verification:** `npm test` — 10 tests passed, 0 failed.

## Bug #6 — Duplicate enquiry submissions created multiple leads and emails

**Issue:** Submitting the same enquiry multiple times with the same `submission_id` created duplicate lead records and sent multiple thank-you emails.

**Investigation:** The enquiry endpoint processed repeated submissions as new enquiries. The `submission_id` column did not enforce uniqueness, allowing duplicate records to be inserted.

**Root Cause:** The endpoint lacked idempotency handling, and the database had no unique constraint on non-null submission identifiers.

**Regression Test:** Added a test in `test/leads.test.js` that submits the same enquiry payload twice using the same `submission_id`. The test verifies that both requests return the same lead ID, only one lead record is created, and only one thank-you email is added to the outbox. The test failed before the fix because two lead records were created.

**Fix:** Added migration `005_unique_lead_submission_id.sql`, which creates a partial unique index on `leads(submission_id)` for non-null values. Updated the enquiry endpoint to handle duplicate submission IDs by returning the existing lead and skipping the duplicate thank-you email.

**Verification:**
- Regression test passed after the fix.
- `npm test` — 11 tests passed, 0 failed.
- Confirmed that duplicate submissions create only one lead and one outbox email.
