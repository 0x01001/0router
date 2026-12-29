# Tối ưu lưu trữ Request Audit — ảnh, audio, video chỉ giữ tên file

> Đã thay thế ngày 2026-12-29: audit chỉ lưu text user nhập và kết quả success/fail, không còn lưu body.

Trạng thái: kế hoạch, chưa triển khai. Phạm vi: lịch sử request/response của gateway, không thay đổi dữ liệu chuyển đến provider hoặc trả cho client.

## 1. Quy tắc lưu dữ liệu

- Giữ lịch sử văn bản sau khi che thông tin xác thực: prompt, code, tool calls/results, transcript, câu trả lời và sự kiện SSE trong giới hạn ingress hiện hành. Không tự động xóa theo tuổi hoặc số bản ghi.
- Với **ảnh, audio, video** ở cả hai chiều, mỗi đối tượng media chỉ còn `{"filename":"demo.mp4"}`. Không giữ bytes, Base64, data URI, URL, ID tải lại, thumbnail, hash, MIME hay kích thước của file. Không tải URL về để lấy tên. Không ghi media vào file tạm của audit, log lỗi hoặc backup mới.
- Lấy tên từ metadata tên file rõ ràng, multipart hoặc Content-Disposition; với URL chỉ lấy thành phần cuối nếu là tên file nhận diện được, bỏ query và fragment. Sau giải mã, bỏ đường dẫn Unix/Windows, ký tự điều khiển, giới hạn 255 byte UTF-8, che secret. Nếu thiếu tên, tên không an toàn hoặc chỉ có ID, lưu `{"filename":null}`. Không dùng tên này làm đường dẫn lưu trữ.
- Giữ thứ tự và số lượng file, kể cả trùng tên. Ví dụ: yêu cầu kèm ảnh vẫn giữ câu hỏi; chuyển giọng nói thành chữ giữ tên audio và transcript; tạo video giữ prompt nhưng không giữ link video.

## 2. Thứ tự triển khai

### Bước 1 — Loại media trước mọi thao tác ghi

- [ ] Tách quy tắc lọc dùng chung từ `src/lib/requestAudit.js`. Áp dụng trước khi cắt ngắn, nén, đưa vào hàng đợi hoặc ghi log. Dùng cùng quy tắc cho `request`, `providerRequest`, `providerResponse`, `response` trong `src/lib/db/repos/requestDetailsRepo.js`; kiểm tra cả đường ghi lỗi, import và export.
- [ ] Multipart: tận dụng dữ liệu handler đã parse hoặc đọc tuần tự header từng part, bỏ qua bytes file trong nhánh audit. Không gọi `file.arrayBuffer()` hay tạo thêm bản `formData()` chỉ để ghi lịch sử. Binary trực tiếp: chỉ lấy tên từ header, không thu thập chunk media.
- [ ] JSON đa phương thức: lọc theo cấu trúc từng loại nội dung, kể cả `image_url`, `input_audio`, `b64_json`, `inlineData`, `source.data`, URL video và kết quả tool lồng nhau. Giữ phần chữ nằm cạnh media. Không coi mọi trường `data` hay mọi URL trong code là media.
- [ ] SSE/NDJSON: ghép đúng ranh giới sự kiện và UTF-8 qua nhiều chunk, nhận diện cả delta media. Dùng cùng bộ lọc credential với JSON. Không ghi raw khi parse lỗi hoặc không xác định được nội dung an toàn; đánh dấu phần bị bỏ qua bằng mã lý do, không log payload.
- [ ] Giữ nguyên giới hạn Restricted Ingress, kể cả khi thiếu Content-Length. Không đọc hết upload trước guard. Với body hợp lệ dùng chung kết quả parse khi có thể; giới hạn bộ đệm theo byte cho từng phần và toàn bộ pending writes. Không sửa object được chuyển tiếp.

**Điều kiện chuyển bước:** test cả ba loại media qua đường chính và observability; nội dung client/provider không đổi. Có thể triển khai bước này độc lập, không cần đổi schema.

### Bước 2 — Giữ SQLite nhỏ, nén văn bản

- [ ] `src/lib/db/schema.js`, `migrations/` và `repos/`: giữ `requestId`, API key ID/name, timestamp, endpoint, status, HTTP status và index phục vụ truy vấn. Thêm phiên bản định dạng lưu trữ do server quản lý. Dùng cột hiện có cho JSON nhỏ đã lọc hoặc tham chiếu nội bộ tới văn bản nén; không suy diễn tham chiếu từ JSON do client gửi.
- [ ] Dữ liệu nhỏ chỉ có tên file lưu ngay trong SQLite. Với text lớn, dùng `node:zlib` Gzip bất đồng bộ dưới `DATA_DIR/audit/`, chia thư mục theo ngày. Đường dẫn chỉ tạo từ ID do server cấp và chiều request/response; không public thư mục. Đo ngưỡng lưu inline dựa trên dung lượng block thực tế, tránh tạo hai file nhỏ cho mỗi request.
- [ ] Với stream dài, thay `chunks.push` và `Buffer.concat` toàn response bằng pipeline lọc từng sự kiện rồi nén với backpressure. Hủy client phải hủy upstream, chốt một lần các sự kiện hoàn chỉnh và đánh dấu `client_cancel`.
- [x] Ưu tiên realtime: không chờ ghi audit trước dispatch hoặc khi đóng stream. Lưu bản ghi hoàn chỉnh ở nền; lỗi ghi, quá tải hoặc dừng tiến trình có thể làm thiếu lịch sử, không trả 503 vì audit.
- [ ] Response: hoàn tất file trước khi chuyển `pending` sang trạng thái cuối. Nếu lưu lỗi sau khi gửi dữ liệu, cảnh báo theo `requestId`, đánh dấu lỗi lưu riêng khi DB khả dụng; không làm hỏng stream hoặc gọi lại provider. Khi khởi động, đối chiếu file mồ côi và bản ghi bị gián đoạn sau khi xác nhận tiến trình sở hữu đã dừng.
- [ ] `src/app/api/usage/request-audit/route.js`: danh sách chỉ đọc metadata; chi tiết mới giải nén, giới hạn bộ nhớ khi đọc. Giữ xác thực dashboard, no-store, filter và pagination. File thiếu/hỏng phải báo rõ nội dung không khả dụng, không trả đường dẫn nội bộ.
- [ ] `requestDetailsRepo.js`: giữ thông tin chẩn đoán riêng; chỉ thay bản sao bằng liên kết khi có cùng `requestId` và dữ liệu đã lọc thực sự giống nhau. Không gộp các lần thử provider khác nhau. Giới hạn batch, retry có backoff, không requeue vô hạn trong RAM.
- [ ] Đo riêng `sql.js` vì ghi nền vẫn dùng chung event loop với gateway. Ưu tiên SQLite native trên Node để tách ghi audit sang worker.

### Bước 3 — Chỉ khử trùng lặp text khi số đo chứng minh có lợi

- [ ] So sánh Gzip đơn thuần với tách system prompt, tool definitions và message lặp trong phiên coding. Chỉ tính trên text đã lọc, không đọc hoặc hash media. Cô lập theo `apiKeyId`, không chia sẻ giữa các key.
- [ ] Chỉ bật nếu giảm thêm ít nhất 20% dung lượng thực cấp phát so với bước 2 trên bộ phiên lặp và đạt ngưỡng độ trễ. Nếu không đạt, giữ Gzip. Khi bật, kiểm tra khôi phục đúng thứ tự, nội dung trùng và ghi đồng thời; backup phải chứa mọi phần được tham chiếu.

## 3. Nâng cấp, backup và rollback

1. Phân biệt DB mới với DB đã chạy `fork/001-request-audit.js`. Đăng ký migration kế tiếp trong `migrations/fork/index.js`, không sửa migration đã chạy. Trigger `seal_requestAudit` chặn sửa request đã chốt; không dùng UPDATE hàng loạt hoặc tắt trigger trên DB đang phục vụ.
2. Trước chuyển đổi, chặn hiển thị media cũ bằng lọc khi đọc; loại bảng lịch sử thô khỏi backup cấu hình trong `src/lib/db/backup.js`. Backup audit riêng chỉ nhận dữ liệu đã lọc và file nén tương ứng. Kiểm thử restore độc lập.
3. Chạy dry-run đếm hàng, dung lượng nguồn, dung lượng đích và chỗ trống cần thiết. Khi được duyệt, dừng ghi, dựng DB đích sạch theo batch từ nguồn nhất quán gồm WAL, lọc cả `requestDetails`, giữ ID, timestamp, trạng thái, index và trigger. Đối chiếu số hàng, text đã lọc, tham chiếu và `integrity_check` trước chuyển đổi. Không tự xóa lịch sử lỗi parse; báo cáo ID cần xử lý.
4. Nếu kiểm tra lỗi, không chuyển DB. Sau chuyển đổi chỉ rollback sang bản đọc được định dạng mới và vẫn lọc media. Cách ly DB, WAL và backup cũ có thể chứa media; chỉ hủy khi chủ dữ liệu duyệt. Không coi việc lọc bản ghi mới là đã xóa media cũ hoặc đã thu hồi dung lượng.
5. Theo dõi tổng dung lượng DB, WAL, thư mục audit, backup và inode; cảnh báo khi còn dưới 20% và 5% dung lượng. Không tự động xóa. Lịch sử văn bản vẫn tăng theo lưu lượng.

## 4. Kiểm thử và tiêu chí nghiệm thu

Mở rộng `tests/unit/request-audit.test.js` và `tests/unit/request-audit-route.test.js`. Dùng `DATA_DIR` tạm và fixture tổng hợp, không dùng dữ liệu khách hàng. Từ `tests/` chạy `npx vitest run unit/request-audit.test.js unit/request-audit-route.test.js` cùng các test migration/storage được thêm ở bước 2.

| Ca kiểm thử | Điều kiện đạt |
|---|---|
| Ảnh PNG dạng multipart, Base64, URL ký; audio WAV upload và TTS; video MP4 stream và JSON | Mỗi media chỉ còn `filename`; không có marker bytes, Base64, token URL trong SQLite, file sau giải nén, log, backup hoặc chi tiết API. Client vẫn nhận đủ nội dung gốc. |
| Không tên, đường dẫn Windows/Unix, Unicode, nhiều file trùng tên | Tên an toàn hoặc `null`, giữ đúng thứ tự; không ghi file theo tên client. |
| Chat kèm media, transcript, tool result, SSE cắt giữa event, lỗi parse | Chữ hợp lệ còn nguyên sau masking; không lưu raw khi lỗi, không mất text ở event khác. |
| Disk full, cancel, crash giữa rename và commit, file thiếu, restart | Lỗi audit không cản dispatch hoặc đóng stream; không double-dispatch, không có pending vô chủ sau phục hồi. |
| DB mới, DB có trigger, restore và chạy lại migration | Không nhân đôi lịch sử, không mất ID; bản ghi đã chốt vẫn bất biến; phiên không hợp lệ không đọc được chi tiết. |

**Benchmark trước/sau:** cùng máy và driver, chạy 3 lần với 100 lượt chat context tăng dần, 10 stream đồng thời và mỗi loại media 1 MiB/20 MiB cùng tên. Ghi median của các lần đo: dung lượng cấp phát DB + WAL + file, peak RSS, p95 thời gian trước dispatch và thời gian tới byte đầu tiên. Đo backup riêng. Mục tiêu: phần lưu media không tăng theo số byte file; không giữ toàn stream trong RAM; tổng dung lượng bộ chat giảm so với baseline; p95 tăng không quá 10 ms với upstream nội bộ cố định. Đây là ngưỡng nghiệm thu đề xuất, chưa phải kết quả đo.
