# LCN Video Publisher (local)

Công cụ quét Google Drive folder `autovideo`, đọc metadata Sheet nằm cạnh video, chọn video theo `createdTime` từ cũ đến mới và đăng cùng một video lên Facebook Page Love Coated Nail + YouTube. Trạng thái lưu local trong `data/posting-tracker.json`.

## Cơ chế hàng đợi và chống trùng

- Mỗi video được định danh bằng Google Drive file ID.
- Mỗi ngày (theo giờ Việt Nam) chỉ hoàn tất tối đa một video.
- Một video chỉ được coi là hoàn tất khi cả Facebook và YouTube đều `PUBLISHED`.
- Nếu Facebook xong nhưng YouTube lỗi, lần chạy tiếp theo chỉ thử YouTube.
- `UNKNOWN` nghĩa là đã gửi thao tác nhưng không xác nhận được kết quả. Không tự retry trạng thái này vì có thể gây đăng trùng; kiểm tra Page rồi sửa trạng thái thủ công trong tracker.
- Có file lock để ngăn hai tiến trình chạy đồng thời.
- Video mới trong Drive được thêm vào tracker khi quét; metadata được đọc từ Google Sheet có header `title, description, cta, hashtag, url` ở hàng 1 và dữ liệu ở hàng 2.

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
