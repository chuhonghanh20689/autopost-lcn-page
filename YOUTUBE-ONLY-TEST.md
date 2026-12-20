# YouTube-only test

This adds isolated YouTube-only commands to the existing repo. It does not call Facebook or Pinterest.

1. Run `npm run proxy:test` and confirm the egress country is United States.
2. Run `npm run videos:youtube:dry-run` to inspect the next pending YouTube video without publishing.
3. If the selected video and metadata are correct, run `npm run videos:youtube:publish`. This uploads only to YouTube.

Publishing requires `US_PROXY_ENABLED=true` and the existing `US_PROXY_PROTOCOL`, `US_PROXY_HOST`, `US_PROXY_PORT`, `US_PROXY_USERNAME`, `US_PROXY_PASSWORD` values, plus YouTube OAuth credentials. Drive scanning/download continues to use the existing Google Drive connection; YouTube OAuth and resumable upload use the configured US proxy.

The script only selects entries whose YouTube tracker status is `PENDING`. It does not automatically retry `FAILED` or `UNKNOWN` entries, to reduce duplicate-upload risk. VidPro videos are not modified with Cloudinary overlay.
