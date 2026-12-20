# TikTok standalone queue fix

- `npm run tiktok:publisher` now scans against a projection of `data/tiktok-tracker.json` and selects the oldest TikTok `PENDING`/`FAILED` item.
- It no longer selects the oldest item from `posting-tracker.json` and exits just because that one is already `SCHEDULED` on TikTok.
- TikTok tracker entries discovered during the Drive scan are synchronized before selection, so the standalone command can advance one TikTok video per run.
- Unified publishing still sets `TIKTOK_SHARED_DRIVE_FILE_ID`; in that mode TikTok handles the exact same video selected by the shared publisher. If that video is already scheduled, TikTok skips it and the other platforms continue.
- Existing scheduled/published/unknown/skipped TikTok entries are never retried automatically, preventing duplicate schedules.
