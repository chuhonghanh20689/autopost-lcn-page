# Etsy Facebook monthly campaign plan

- At the start of each calendar month, the scheduler selects the matching row in Campaign Calendar using the Vietnam local month (January = row 1, ... December = row 12). Legacy tracker month/section cursors are not used to choose the current section.
- It reads Listing Management counts for the sections in that month's Calendar row.
- Each section receives a consecutive block of days. The minimum allocation is `ceil(listing count / 25)` days so every listing can be used once as the lead product. Remaining days are distributed proportionally to section listing counts using largest-remainder rounding. Total allocations equal the number of days in the month.
- On each day, only the section assigned to that day is synced from Etsy. Local image files are reused when the Etsy image URLs are unchanged; only new/changed images are downloaded.
- Each Facebook post contains four distinct listings from that one section and eight local images (two of the first three images per listing). The first listing is the lead product. Successful posts mark only that first listing as featured; the other three are supporting products and do not consume their lead turn.
- During extra allocated days after every listing has had its first lead exposure, the section continues posting with varied lead order/image pairings. Captions are deterministic from the section and selected listing titles; no external caption-generation API is called.
- The monthly plan is saved to `fbpost/data/etsy-monthly-plan.json`. A new Vietnam month creates a new plan and starts from that month's first Calendar section. The local image library is retained across months.

The scheduler uses the actual current date. If testing mid-month, it will select the section assigned to that day in the monthly plan, not necessarily the first section of the month.
