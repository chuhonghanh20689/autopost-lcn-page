# LCN Video Publisher (local)

Công cụ quét Google Drive folder `autovideo`, đọc metadata Sheet nằm cạnh video, chọn video theo `createdTime` từ cũ đến mới và đăng cùng một video lên Facebook Page Love Coated Nail + YouTube, sau đó tạo Pinterest Video Pin. Trạng thái lưu local trong `data/posting-tracker.json`. Link Etsy trên Pinterest được chuẩn hóa sang Etsy Share & Save: `https://lovecoatednail.etsy.com/listing/{id}/{slug}`.

## Cơ chế hàng đợi và chống trùng

- Mỗi video được định danh bằng Google Drive file ID.
- Mỗi ngày (theo giờ Việt Nam) chỉ hoàn tất tối đa một video.
- Một video mới chỉ được coi là hoàn tất khi Facebook, YouTube và Pinterest đều đã được xử lý thành công (`PUBLISHED` hoặc Facebook `SUBMITTED`).
- Khi nâng cấp tracker v1/v2 lên v3, các video lịch sử đã có Facebook `PUBLISHED`/`SUBMITTED` và YouTube `PUBLISHED` sẽ được đánh dấu Pinterest `SKIPPED`, không đăng bù. Video mới được thêm sau đó vẫn có Pinterest `PENDING` và sẽ đăng cùng video lên cả ba nền tảng.
- Nếu Facebook xong nhưng YouTube lỗi, lần chạy tiếp theo chỉ thử YouTube. Pinterest chỉ chạy sau khi Facebook đã `PUBLISHED`/`SUBMITTED` và YouTube đã `PUBLISHED` (để lấy thumbnail công khai làm cover).
- `UNKNOWN` nghĩa là đã gửi thao tác nhưng không xác nhận được kết quả. Không tự retry trạng thái này vì có thể gây đăng trùng; kiểm tra Page rồi sửa trạng thái thủ công trong tracker.
- Có file lock để ngăn hai tiến trình chạy đồng thời.
- Video mới trong Drive được thêm vào tracker khi quét; metadata được đọc từ Google Sheet có header `title, description, cta, hashtag, url` ở hàng 1 và dữ liệu ở hàng 2.
- Sau lần khởi tạo đầu tiên, publisher dùng checkpoint là `createdTime` lớn nhất đã có trong tracker. Mỗi lần chạy, Drive API chỉ tìm video có `createdTime` mới hơn checkpoint; không mở lại nội dung tất cả folder. Folder cấp đầu chỉ được liệt kê để xác định video nào nằm trong thư mục `autovideo`. Các video PENDING/FAILED cũ được tra cứu riêng theo file ID, nên không cần quét lại toàn bộ folder kể cả khi chưa có video nào hoàn tất cả ba nền tảng.
- Các video cũ có trạng thái `PENDING` hoặc `FAILED` được tra cứu riêng theo Drive file ID và luôn được đưa lại vào hàng đợi theo `createdTime` tăng dần. Vì vậy video cũ lỗi không bị bỏ qua khi đã có video mới đăng thành công.
- Lần chạy đầu khi tracker còn trống sẽ thực hiện một lần quét khởi tạo toàn bộ folder để tạo tracker. Từ các lần sau mới dùng incremental scan.

## Cloudinary video text overlay

Typography refinement: numeric runs are rendered 8% larger and 2px higher than adjacent letters, each SVG text run has an explicit baseline, and label vertical padding is balanced at 10px top/bottom. The rounded background corner radius remains controlled by `CLOUDINARY_TEXT_CORNER_RADIUS`.

Before any platform is published, the publisher creates one MP4 with the same two configurable text labels used by LCN Social Automation. It uploads SVG labels and the source video to Cloudinary, applies the top label at `north` and bottom label at `south`, downloads the finished MP4, then sends that exact same processed file to Facebook, YouTube and Pinterest. If the Cloudinary step fails, publishing stops before any platform is posted; the original Drive file is not modified.

Copy `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, and the `CLOUDINARY_TEXT_*` values from the LCN Social Automation `.env` into this repo's `.env`. Do not share or commit the API secret. The example defaults mirror the social repo; replace the two text lines with the exact values currently configured in your social `.env` if they differ. The default top and bottom offsets are now 90px (instead of 22px) to keep both labels comfortably inside a 1080×1920 vertical video. Numeric glyphs are forced to lining figures with a small optical baseline correction. Set `CLOUDINARY_TEXT_OVERLAY_ENABLED=false` to disable the overlay and publish the original MP4.

## 1. Cài đặt

```bash
npm install
npx playwright install chromium
Copy-Item .env.example .env  # PowerShell
# hoặc copy .env.example .env trong CMD
```

Điền `.env`. Không gửi token hoặc mật khẩu cho người khác, không commit `.env`.

### Google Drive

OAuth refresh token phải có quyền đọc nội dung Drive và Google Sheets. Phạm vi tham khảo:
- `https://www.googleapis.com/auth/drive.readonly`
- `https://www.googleapis.com/auth/spreadsheets.readonly`

`GOOGLE_DRIVE_VIDEO_FOLDER_ID` mặc định đang trỏ tới folder `autovideo` đã cấu hình trước đó. Nếu folder khác, thay ID.

### YouTube

Bật YouTube Data API v3 trong Google Cloud. Tạo refresh token riêng với scope:
`https://www.googleapis.com/auth/youtube.upload`

Điền `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN`. Có thể dùng cùng OAuth Client ID/Secret Google nhưng refresh token phải được cấp scope YouTube. `YOUTUBE_PRIVACY_STATUS` mặc định `public`; nên thử `private` trước.

### Pinterest

Dùng cùng bộ `PINTEREST_APP_ID`, `PINTEREST_APP_SECRET`, `PINTEREST_ACCESS_TOKEN`, `PINTEREST_REFRESH_TOKEN` và `PINTEREST_TOKEN_EXPIRES_AT` từ file `.env` của repo `lcn-social-automation`. App phải ở `PINTEREST_ENV=production`. Đặt `PINTEREST_BOARD_ID` bằng ID board **LCN Products** và tạo section tên **Videos** trong board đó (không dùng section Photos). Token cần scope `pins:read,pins:write,boards:read`. Publisher tự refresh access token khi sắp hết hạn và cập nhật `.env`.

Pinterest lấy title/description/CTA/hashtag và link sản phẩm từ cùng Google Sheet metadata đang dùng cho YouTube/Facebook. Riêng link Pinterest tự chuyển Etsy listing URL sang Etsy Share & Save domain `lovecoatednail.etsy.com`, bỏ các UTM không cần thiết. Video được upload qua Pinterest Media API; thumbnail cover lấy từ YouTube public thumbnail của cùng video.

### Facebook

Project tái sử dụng Playwright persistent profile `fbpost/.browser-profile` đang có. Trước tiên chạy `npm run fb:login`, đăng nhập và xác minh thủ công nếu Facebook yêu cầu. Mở Page Love Coated Nail và lấy URL Page, điền `FB_PAGE_URL` trong `.env`.

Facebook UI thay đổi thường xuyên. Lần đầu hãy để `VIDEO_PUBLISH_DRY_RUN=true`, sau đó thử trên một video test với giám sát trình duyệt. Nếu composer hoặc nút đăng thay đổi, script sẽ dừng thay vì giả vờ đăng thành công.

## 2. Lệnh

```bash
npm run videos:scan       # Quét Drive và đồng bộ tracker, không đăng
npm run videos:status     # Xem tiến độ local
npm run videos:dry-run    # Xem video kế tiếp + metadata, không đăng
npm run videos:publish    # Đăng một video còn thiếu trong hàng đợi
```

`videos:publish` xử lý tối đa một video mỗi lần chạy. Đặt `VIDEO_PUBLISH_DRY_RUN=false` khi đã kiểm tra cấu hình.

## 3. Định dạng Google Sheet

Sheet cần có header ở hàng 1 và dữ liệu ở hàng 2:

| title | description | cta | hashtag | url |
|---|---|---|---|---|

Mỗi folder video nên có một file MP4 và một Google Sheet metadata. Hiện script đọc Google Sheet đầu tiên trong folder con.

## 4. Quy tắc nội dung

- YouTube title: tối đa 100 ký tự.
- YouTube description: tối đa 5.000 byte UTF-8. Nội dung ghép theo thứ tự URL (dòng đầu), description, CTA, hashtag.
- Facebook: dùng description, CTA, URL, hashtag làm caption; giới hạn kiểm tra mặc định 5.000 ký tự (có thể chỉnh `FB_MAX_CAPTION_CHARS`).
- Nếu vượt giới hạn, script báo lỗi và không tự cắt mất nội dung.

## 5. Lưu ý quan trọng

- Tracker local không tự đồng bộ giữa nhiều máy. Sao lưu `data/posting-tracker.json` khi đổi máy hoặc cài lại project.
- Không xóa `data/posting-tracker.json` nếu muốn giữ lịch sử đăng.
- Không đưa `data/posting-tracker.json` vào Git nếu không muốn chia sẻ lịch sử đăng; file đã được ignore.
- Nếu workflow bị tắt giữa lúc upload, kiểm tra trạng thái trên nền tảng trước khi đặt lại `UNKNOWN` thành `PENDING`.

## Preview before publishing

Run `npm run videos:preview` to scan Drive, select the next eligible video, render the Cloudinary text overlay, save a copy under `data/preview/`, and open it in the default Windows video player. This command does **not** publish to Facebook, YouTube or Pinterest and does **not** change the posting tracker. After checking the preview, run `npm run videos:publish` to publish normally.

`CLOUDINARY_TEXT_CORNER_RADIUS` controls rounded label backgrounds (default 14). Numeric glyphs receive a stronger optical baseline lift than the previous build.

Numeric typography: digit runs use `CLOUDINARY_TEXT_NUMBER_FONT` (default `Times New Roman`) at the exact same font size and alphabetic baseline as the Georgia text. SVG runs remain inline with no per-run x/y/dy positioning, preventing overlap.

Videos stored in Drive folders whose names start with `VIDPRO_` bypass Cloudinary text overlay in both preview and publishing. Other video folders continue to receive the configured two-line overlay.


## TikTok manual publisher (separate module)

TikTok runs independently from the Facebook/YouTube/Pinterest publisher.

1. For TikTok only, run `npm run tiktok:publisher` or double-click `run-tiktok-publisher.bat`. It automatically reads the TikTok tracker, chooses the next 12-hour slot, fills TikTok Schedule date/time, submits the schedule, and updates the tracker. There is no Y/N terminal prompt.
2. The tool scans the same Google Drive video folders and reads each folder's Google Sheet metadata.
3. It selects the next TikTok `PENDING` video, downloads the original MP4, opens TikTok Studio upload in Chrome, selects the file, and fills the caption from title, description, CTA, URL and hashtags.
4. Review the video, cover, privacy and caption yourself, then click TikTok's final **Post** button manually.
5. Return to the terminal and press Enter only after the post is successfully published. Type `N` if you did not publish it.

The TikTok tracker is separate: `data/tiktok-tracker.json`. It does not read or modify the Facebook/YouTube/Pinterest tracker. TikTok does not receive Cloudinary overlays; the original Drive video is uploaded.

### Desktop shortcut

Double-click `create-tiktok-desktop-shortcut.bat` once. It creates a desktop shortcut named **Love Coated Nail - TikTok Publisher**. After that, double-click the desktop shortcut whenever you want to prepare the next TikTok post; VS Code does not need to be open.

First-time setup: run `npm install` in the project folder, then run `create-tiktok-desktop-shortcut.bat`. On the first TikTok run, sign in to TikTok in the opened Chrome window. The login session is stored separately in `tiktok-publisher/.browser-profile`.

Safety: this module never clicks the final Post button. If TikTok changes its upload page and the caption field cannot be identified safely, the script stops and reports the issue rather than guessing.


## US proxy routing (YouTube only)

Set `US_PROXY_ENABLED=true` and fill `US_PROXY_PROTOCOL`, `US_PROXY_HOST`, `US_PROXY_PORT`, `US_PROXY_USERNAME`, and `US_PROXY_PASSWORD` in `.env`. The YouTube OAuth refresh and resumable upload requests use this HTTP(S) proxy. Google Drive/Sheets scanning, Facebook, and Pinterest keep their existing direct connection. The proxy credentials are read only from `.env` and must never be committed.

## TikTok through AdsPower

TikTok manual publisher attaches to an AdsPower profile that you open yourself. No paid AdsPower Local API, API Key, profile ID, or API plan is required. Configure the US proxy inside the AdsPower profile, open that profile manually, then run the TikTok publisher. It detects the running SunBrowser process, reads the actual ephemeral CDP port from that profile's `DevToolsActivePort` file (AdsPower launches Chromium with `--remote-debugging-port=0`), and attaches automatically. `ADSPOWER_CDP_PORT` is only an optional manual override; normally leave it blank. It uploads the next pending video and fills metadata, then waits for the user to click Post manually. It never clicks Post itself.

The AdsPower profile must be dedicated to the intended TikTok account and should remain on a consistent, legitimate connection. A US proxy does not guarantee US recommendations or viewers; it only routes the relevant network traffic. Do not use the screenshot's exposed proxy credentials; rotate them and enter the replacement values locally in `.env` and AdsPower.

### Verify the US proxy before uploading

After entering the replacement proxy credentials in `.env`, run `npm run proxy:test`. It checks the public egress IP through the same proxy agent used by YouTube and stops if the detected country is not `US`. Run this once before the first YouTube publish and whenever the proxy endpoint changes.


### TikTok + AdsPower without paid Local API

The TikTok publisher does not call AdsPower Local API and does not need an AdsPower API Key or paid Local API plan. Before launching the TikTok publisher, open AdsPower manually and start the existing Love Coated Nail TikTok profile with its US proxy configured inside AdsPower. The publisher detects the AdsPower SunBrowser process, reads the actual random CDP port from `<user-data-dir>\DevToolsActivePort`, verifies `/json/version`, and attaches through Playwright CDP. AdsPower uses `--remote-debugging-port=0`, so the value `0` is not itself the port and the AdsPower bridge host/port shown in the startup URL is not the CDP endpoint. Keep `ADSPOWER_CDP_PORT` blank for automatic detection; it is only a manual override if you already know the actual CDP port. The publisher does not create, start, or modify AdsPower profiles. It uploads and fills the caption, then waits for the user to click TikTok's final Post button. The Playwright connection is disconnected at the end; the manually launched AdsPower profile is intended to remain under the user's control.


## Incremental scan fix (2026-12-20)
The Drive incremental query uses `mimeType` / `name` filters only. It intentionally
does not use `fullText`, because Google Drive API does not support `orderBy`
when a full-text term is present. Results are sorted by `createdTime` oldest-first.
A 2-second overlap is applied at the checkpoint boundary to avoid missing files
with matching timestamps; already tracked files are deduplicated by Drive file ID.
Previously tracked PENDING/FAILED records are rechecked individually.

## Unified dry run (4 platforms)

Run `npm run videos:dry-run` to inspect the next shared video for Facebook, YouTube, Pinterest, and TikTok. TikTok reports its independent next 12-hour schedule slot from `data/tiktok-tracker.json`. This mode does not download/upload videos, schedule or publish posts, or write either tracker. It runs both dry-run checks even if one reports an error.


## Fully automated multi-platform run

- Double-click `run-video-publisher-daily.bat` to run TikTok scheduling first, then the existing Facebook + YouTube + Pinterest publisher.
- Double-click `run-tiktok-publisher.bat` or run `npm run tiktok:publisher` for TikTok only.
- Both are real publishing workflows, not dry runs. Open the intended AdsPower TikTok profile with the US proxy before running.
- TikTok's selected date/time comes from `data/tiktok-tracker.json`: the first slot is the next 09:00 or 21:00 local time; later slots are the last successful `scheduledFor` plus 12 hours.
- The accepted schedule is recorded in the tracker. An interrupted/ambiguous submission is marked `UNKNOWN` and is not automatically retried to prevent duplicate posts.
