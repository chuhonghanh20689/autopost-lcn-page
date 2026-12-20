# TikTok scheduling in the unified video publisher

The unified daily batch calls `npm run videos:publish` exactly once. The unified publisher selects one Drive video and invokes TikTok exactly once from `video-publisher/publish.ts`, alongside the existing Facebook, YouTube, and Pinterest workflows. Do not add a separate TikTok call before `videos:publish`, or the same video could be scheduled twice.

- TikTok uses the exact Drive video selected by the shared publisher and its prepared MP4.
- TikTok always uses Schedule (never immediate Post).
- The first schedule slot follows the local machine clock: next available 09:00 or 21:00.
- Every subsequent TikTok slot is the most recent successful `scheduledFor` value plus 12 hours. If a run was missed, the cadence advances by 12-hour increments to the next future slot.
- TikTok's independent tracking is stored in `data/tiktok-tracker.json`, including `scheduledFor` and the time the schedule action was accepted.
- The terminal does not ask for Y/N confirmation. An interrupted ambiguous submission is marked `UNKNOWN` and is not retried automatically, to avoid duplicate scheduling.
- A TikTok failure is recorded and the Facebook, YouTube, and Pinterest workflows continue independently.

Open the intended AdsPower TikTok profile with the US proxy before the Windows Task runs. If multiple AdsPower profiles are open, the TikTok step stops rather than choosing an account unattended; set `ADSPOWER_PROFILE_ID` in `.env` or leave only the intended profile open.

## Run modes

- `npm run videos:publish`: one unified real publishing run across TikTok, Facebook, YouTube, and Pinterest.
- `npm run tiktok:publisher`: TikTok-only real scheduling run.
- `npm run videos:dry-run`: inspect the queue and metadata without upload, scheduling, or tracker writes.
- `npm run tiktok:dry-run`: TikTok-only dry run.

The TikTok Description verification checks the actual text inside visible editable fields against the caption that was inserted. It does not depend on the visual placement of the `Description`, `Hashtags`, and `Mention` labels, which can vary in TikTok Studio.
