# TikTok unified publisher fix

1. Restored the known-good TikTok upload/Studio interaction flow and kept the automatic Schedule plan (previous successful `scheduledFor` + 12 hours).
2. Caption verification now searches the visible editable controls for the exact caption text that was inserted. It no longer requires TikTok Studio's visual Description/Hashtags/Mention label boundaries to be present in a particular DOM arrangement.
3. `run-video-publisher-daily.bat` now starts `npm run videos:publish` exactly once. The unified `video-publisher/publish.ts` already invokes TikTok with the same selected Drive file and prepared MP4. The previous BAT invoked TikTok once standalone and then invoked the integrated publisher, which could schedule the same video twice.
4. TikTok remains isolated: a TikTok error is logged, while Facebook, YouTube, and Pinterest continue their own workflows.

Run the all-platform workflow with `run-video-publisher-daily.bat` or `npm run videos:publish`.
Run only TikTok with `run-tiktok-publisher.bat` or `npm run tiktok:publisher`.
Do not run both commands for the same video in the same cycle.
