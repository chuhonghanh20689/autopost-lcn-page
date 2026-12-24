# Facebook Group — Etsy Campaign Calendar

Daily flow remains `prepare-daily-batch.ts` → `post-daily.ts`. Facebook group selection, blocked-group handling, Playwright profile, post order and delays are unchanged.

## Required `.env` values

Copy the Etsy and Google OAuth credentials already used by LCN Site into the project root `.env`:

- `ETSY_API_KEYSTRING`
- `ETSY_API_SHARED_SECRET`
- `ETSY_REFRESH_TOKEN`
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REFRESH_TOKEN`
- `LISTINGS_SPREADSHEET_ID` — spreadsheet ID from the LCN Site Listing Management spreadsheet URL
- `CALENDAR_SPREADSHEET_ID` — spreadsheet ID from the Campaign Calendar spreadsheet URL

Optional range overrides:

- `LISTINGS_SHEET_RANGE` defaults to `'Trang tính1'!A:Z`
- `CALENDAR_SHEET_RANGE` defaults to `'Trang tính1'!A:Z`

The Listing Management tab must have `Listing ID` and `Section` headers. `Title` and `Status` are read when present; blank status is treated as active. The Campaign Calendar tab must have `Month` and `Sections` headers; sections in a month cell may be separated by commas, semicolons, pipes or line breaks.

## Selection and tracking

- Each Facebook group post receives four distinct active Etsy listings and eight images total.
- Two images are selected at random from the first three images in each listing's Etsy image order.
- Sections are processed in the order specified by the current month in Campaign Calendar. When all eligible listings in a section are consumed, selection moves to the next section; when the month's sections are exhausted, it advances to the next calendar month.
- The first listing URL is placed at the very beginning of the caption. Caption copy is built from the actual Etsy listing titles; it no longer uses the old Halloween/Gothic campaign prompt or a fixed section URL.
- Successful Facebook posts mark their four listing IDs as processed. Failed or blocked group posts do not consume those listings.
- `fbpost/data/etsy-campaign-tracker.json` stores month/listing/image usage. `fbpost/data/etsy-oauth-token.json` stores the rotating Etsy OAuth token pair. These files are local and ignored by Git.

Run the existing `fbpost/run-daily-page.bat` after configuring `.env`. The first run needs the two spreadsheet IDs copied from the actual LCN Site sheets; they are intentionally not guessed or hardcoded.
