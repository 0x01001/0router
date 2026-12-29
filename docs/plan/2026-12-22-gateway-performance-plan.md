# Kế hoạch tối ưu 9Router — từ SQLite tới byte cuối của response

**Trạng thái:** đề xuất dựa trên mã nguồn, đã chỉnh ngày 2026-12-22 theo review độc lập và review bảo mật; chưa benchmark end-to-end hoặc sửa runtime. Số ghi "review đo" là đo từng hàm trên một máy (Node 26, `node:sqlite`), chỉ dùng để xếp ưu tiên, không thay baseline. Mục tiêu là giảm thời gian gateway tự tiêu tốn trước khi gọi provider, giữ nhịp SSE ổn định và ngăn lịch sử lớn làm chậm các request mới. Không chọn thư viện hoặc đổi DB trước khi có số đo.

**Phạm vi, chốt ngày 2026-12-22:** ưu tiên bảo mật và hiệu năng. Độ chính xác của số token, chi phí và hạn mức theo key không thuộc các đợt dưới đây; các lỗi đã tìm thấy nằm ở mục 6 để làm sau nếu cần. Các PR trong kế hoạch này không được làm những số đó sai thêm, trừ sai số nêu rõ ở đợt 1b.

## 1. P0 — Đo đúng phần gateway kiểm soát

- [ ] Chạy bản production với `DATA_DIR` và HOME tạm, fixture tổng hợp, provider HTTP trên loopback. Không dùng DB, log, API key hay endpoint thật. Chỉ bind `127.0.0.1`, đặt `INITIAL_PASSWORD` và `JWT_SECRET` riêng cho lượt đo, tắt cloud sync và tunnel. Tạo API key của gateway ngay trong DB tạm, gồm key không hạn mức và key có hạn mức: request không gửi key thì không có audit (`src/lib/requestAudit.js:21-22`), còn key không có trong bảng `apiKeys` thì worker audit vẫn báo thành công nhưng ghi 0 dòng (`src/lib/db/repos/auditWriter.js:16,25`). Ghi commit, CPU, RAM, runtime, driver thực chọn, cấu hình proxy, audit, request details và kích thước DB. Tách lần đầu mở DB/load translator khỏi lượt đã nóng.
- [ ] Tại route `src/app/api/v1/*`, `src/sse/handlers/chat.js`, `open-sse/handlers/chatCore.js`, executor và nơi ghi stream, dùng đồng hồ đơn điệu. Đánh dấu nhận request → đọc xong body → xác thực/chọn tài khoản → dịch xong → gửi từng attempt → nhận headers → event hữu ích đầu tiên từ upstream → enqueue event hữu ích đầu tiên ra client → EOF/cancel → giải phóng tài nguyên. Ghi riêng thời gian chờ khóa, refresh và backoff; tránh tính lồng các khoảng con.
- [ ] Client đo riêng TTFB, TTFT (delta nội dung hoặc tool đầu tiên, không tính heartbeat/role rỗng), khoảng cách giữa event và thời gian hoàn tất JSON. Không trừ timestamp của hai tiến trình. Với SSE, đo độ trễ chuyển tiếp bằng hai mốc cùng gateway; với JSON đo thêm từ EOF upstream tới khi response sẵn sàng. Không lấy hiệu hai percentile làm percentile chi phí.
- [ ] Đếm query/read/write mỗi request, thời gian thực thi SQL, số dòng trả về, bytes serialize, thời gian queue, lỗi busy, WAL, CPU, RSS, heap, external memory, GC, event-loop delay, số socket và stream đang mở. Nhãn chỉ gồm nhóm route/provider, driver, stream, kết quả; không lưu nội dung, credential, URL thô hay ID có số lượng giá trị lớn vào metric. Chỉ xuất metric ra file hoặc log của lượt benchmark, không mở endpoint công khai. Đo cả khi tắt instrumentation để biết chi phí của phép đo.

### Bộ tải cần xây dựng

Xây kịch bản end-to-end riêng. Không dùng `tests/unit/db-benchmark.test.js` làm đối chứng: test so SQLite với `lowdb`, nhưng gói này đã bị gỡ nên test không nạp được (`tests/__baseline__/known-fails.txt:34-36`). Không cài lại `lowdb` chỉ để chạy test này.

| Kịch bản | Dữ liệu và biến cần cô lập | Kết quả phải thu |
|---|---|---|
| Đường ngắn | Chat JSON 2 KiB, 1 account, không retry; mock chờ 50 ms cố định | Thời gian trước dispatch, SQL/request, JSON p95, RPS thành công |
| Dịch định dạng | Chat, Messages và Responses; cùng định dạng so với dịch chéo; tool result 256 KiB, RTK bật/tắt | CPU, số bản sao body, kết quả tool và token |
| Stream | 200 event cách nhau 10 ms, sau đó thử stream dài 10.000 event; client nhanh, đọc chậm và hủy giữa chừng | TTFT, p99 khoảng cách event, RSS đỉnh, thời gian dọn dẹp |
| Lỗi | 429 có Retry-After, 401 cần refresh, timeout trước headers, lỗi giữa stream, hết account | Số attempt thực, thời gian chờ, số lần chốt usage và release |
| DB và dashboard | 10 nghìn rồi 1 triệu dòng usage/audit, trải đều cả trong kỳ hiện tại; key không hạn mức và key có hạn mức ngày/tháng/không reset; 1/100 account; 0/1/10 tab xem thống kê cùng lúc với chat | Query plan, CPU, thời gian kiểm tra hạn mức trước dispatch, độ trễ chat khi mở dashboard, độ mới dữ liệu |
| Ngoài chat | Embeddings theo batch, ảnh JSON, audio multipart, TTS/video binary trong giới hạn ingress | Bytes đọc lại, bộ nhớ, thời gian tới byte đầu, nội dung client nhận |

- [ ] Bắt đầu với concurrency 1 và 16; thử 64 khi bộ nhớ cho phép. Gateway chỉ giữ tối đa 32 audit cùng lúc và bỏ phần dư (`src/lib/requestAudit.js:8,24-27`), nên báo riêng số audit bị bỏ ở mức 64. Làm nóng 30 giây, đo 2 phút/lượt, xen kẽ bản gốc và bản mới ít nhất 3 cặp với cùng seed. Báo số mẫu, p50/p95/p99 từng lượt và độ dao động; tăng thời gian nếu ít mẫu, không kết luận p99 từ vài chục request. Chạy riêng tải cố định để thấy queue thay vì chỉ đo client gửi tuần tự.
- [ ] Lưu bảng trước/sau theo từng kịch bản và driver, tách lỗi/cancel khỏi request thành công nhưng báo đủ tỷ lệ. So `better-sqlite3`, `node:sqlite`, `bun:sqlite` và `sql.js` trên runtime hỗ trợ; đánh dấu chưa đo thay vì suy rộng.

### Ngưỡng quyết định đề xuất

Chốt lại sau baseline, trước khi sửa. Với workload đích, nhắm giảm ≥20% p95 trước dispatch hoặc ≥25% RSS tăng thêm khi stream dài, tùy thay đổi. Với dashboard đông người xem, nhắm giảm ≥50% số lần tính lại cùng thống kê. Chỉ giữ cải tiến vượt nhiễu giữa các lượt. Không chấp nhận p95 đường còn lại tăng >5% ngoài nhiễu, lỗi mới, mất event, sai attribution/chi phí hoặc tăng attempt ngoài chính sách. Nếu thời gian chủ yếu ở provider, báo riêng thay vì hứa giảm tương ứng TTFT toàn tuyến.

Không đổi bảo mật lấy tốc độ: xác thực, hạn mức, che dữ liệu nhạy cảm, chặn SSRF và hành vi enforce phải giữ nguyên hoặc chặt hơn. Ngược lại, kiểm tra bảo mật thêm vào đường trước dispatch chỉ được dùng thao tác O(1) trong bộ nhớ, không thêm truy vấn SQL cho mỗi request.

## 2. P1 — Loại công việc thừa và điểm nghẽn trước dispatch

### 2.0. ⚠️ P0 — Request nhỏ làm treo cả gateway, làm đầu tiên

Nhiều chỗ xử lý dữ liệu do client gửi có thời gian tăng theo bình phương hoặc lập phương kích thước. Node chỉ có một event loop nên mọi request khác đều phải chờ. Ai có API key hợp lệ đều khai thác được. Với RTK, DeepSeek web và Qoder còn có đường gián tiếp: trang web hoặc file độc mà agent của người dùng đọc qua tool, rồi client gửi lại trong lịch sử ở mọi lượt sau.

**Chuỗi dài:**

| Chỗ | Đầu vào | Đo được | Cách sửa |
|---|---|---|---|
| `src/lib/auditPayload.js:41-42`, chạy trước mọi kiểm tra trong route, kể cả enforce | Tên file dài | 32 KB: 3–5 giây | `const cps = [...n.slice(0, 255)];` |
| `open-sse/rtk/filters/ls.js:6` | Kết quả tool dạng `ls` có dòng toàn dấu cách | 64 KB: 7 giây | `\s+(Jan\|…` thành `\s(Jan\|…` |
| `open-sse/rtk/index.js:10` | Kết quả tool lặp `\x1b]` | 64 KB: 1 giây | `/\x1b\][^\x07\x1b]*(?:\x07\|\x1b\\)/g` |
| `open-sse/executors/deepseek-web.js:564`, `open-sse/translator/deepseekWebTools.js:188` | Text lặp `![a](` | 8 KB: 2,4 giây, gấp đôi độ dài thì gấp 8 lần | `/!\[[^[\]\n]*\]\([^()\n]*\)/g` |
| `open-sse/shared/qoder/attachments.js:31` | Text lặp `data:` | 64 KB: 1,3 giây | `/data:[^;:\s]+;base64,[A-Za-z0-9+/=\s]+/g` |
| `open-sse/config/providerModels.js:185`, `open-sse/services/claudeThinkingStore.js:29`, `open-sse/utils/claudeCloaking.js:260` | Trường `model` dài | 32 KB: 1,8 giây (đo ở dòng đầu) | Ở đầu `getModelInfo` (`src/sse/services/model.js:38`), trả `{ provider: null, model: null }` khi `model` không phải chuỗi hoặc dài hơn 512 ký tự |

Không đặt trần tên model ở `src/sse/handlers/chat.js:115`: route ảnh và embeddings không đi qua đó mà vẫn tới regex đầu tiên qua `src/sse/services/quotaLocks.js:56`. Review đã thử vị trí mới: chat, ảnh, embeddings và TTS đều trả 400, tên 512 ký tự vẫn qua.

**Nhiều phần tử nhỏ,** ở provider dạng Claude, Gemini, Antigravity và Vertex; enforce không bị vì chặn `tools` và role `tool`:

| Chỗ | Đầu vào | Đo được | Cách sửa |
|---|---|---|---|
| `open-sse/translator/formats/claude.js:147-168` | 20.000 message liền nhau cùng role, 1 MB | 9 giây | `push` từng block vào message trước; cuối cùng mới đưa `tool_result` lên đầu, một lần cho mỗi message đã gộp |
| `open-sse/translator/formats/claude.js:331-332` | 27.000 message `system`, 844 KB | 0,8 giây | Chỉ sao chép message trước ở lần gộp đầu, sau đó `push` |
| `open-sse/translator/formats/gemini.js:186,191` | Schema tool có `allOf` 8.000 mục, 0,5 MB | 7 giây | `Object.assign(merged.properties ??= Object.create(null), item.properties)`; dùng `Set` thay `includes` |

RTK nhận tới 10 MB cho mỗi kết quả tool và bật mặc định. Chuyển audit sang worker không chữa được lỗi đầu tiên, vì khi đó worker treo và audit ngừng ghi.

- [ ] Sửa mọi chỗ ở hai bảng trên trong một PR. Các cách sửa đã được so với bản cũ trên hàng nghìn đầu vào hợp lệ. Khác biệt chấp nhận: chuỗi OSC hỏng được giữ lại thay vì bị xóa; ảnh markdown có ngoặc lồng nhau không bị lược khỏi prompt; Qoder không còn xóa nhầm chữ nằm giữa một `data:` và ảnh phía sau.
- [ ] Các file audit chưa được commit, nên phải sửa trước khi commit hoặc phát hành tính năng audit. Các chỗ còn lại đã có trong bản đang chạy.
- [ ] **Điều kiện nhận PR: thêm test chống treo cho cả lớp lỗi, không chỉ các chỗ đã liệt kê.** Mỗi lượt review đều tìm thêm chỗ mới nên danh sách trên có thể chưa đủ. Yêu cầu:
  - Test phải báo lỗi trên code cũ ở từng dòng của cả hai bảng, rồi mới được tính là đạt trên code mới.
  - Chạy từng bước dịch, bộ lọc RTK, hàm dựng prompt của executor và audit; chạy thêm qua `handleChatCore` với `fetch` giả theo từng dạng provider và loại client, vì có đoạn chỉ chạy ở đường đó. `fetch` giả phải trả 200 và lặp lại chính đầu vào, cả stream lẫn không stream, để chạy tới phần đọc câu trả lời và tool call.
  - Gọi thêm các handler không qua `handleChatCore` (ảnh, embeddings, TTS, STT, search) với chuỗi dài ở `model` và ở trường nội dung chính.
  - Đầu vào gồm: chuỗi dài lặp đúng phần mở đầu của regex (`![a](`, `data:`, `\x1b]`), không chỉ lặp một ký tự; hàng chục nghìn message, block, tool, mục schema; hai danh sách cùng tăng; schema lồng sâu.
  - So thời gian giữa N và 4N, không được tăng quá 8 lần; bỏ qua khi lượt lớn dưới 20 ms. Chỗ nào vượt thì sửa trong cùng PR.
- [ ] Phạm vi đã quét: mọi regex viết trực tiếp trong 1.034 file của `open-sse/` và `src/`, trừ giao diện dashboard; vòng lặp ở các bước dịch và phần lớn executor. Chưa quét: regex tạo lúc chạy (`new RegExp`), perplexity-web và phần dựng prompt của Qoder. `open-sse/rtk/autodetect.js:25` chậm nhưng an toàn vì chỉ xét 1.024 ký tự đầu.
- [ ] Kiro có cùng lỗi nhưng nhẹ hơn, 4 MB mất 3,5 giây: `open-sse/translator/request/openai-to-kiro.js:266`, `open-sse/translator/request/claude-to-kiro.js:195`, `open-sse/translator/concerns/kiroConversation.js:147,155,356`. Sửa cùng PR nếu test trên báo vượt.
- [ ] Việc theo sau, mức P2 vì dữ liệu đến từ provider hoặc MCP server: `open-sse/handlers/chatCore/nonStreamingHandler.js:193` (8 KB dòng trống mất 0,2 giây) và `src/lib/mcp/stdioSseBridge.js:18-19` (đổi `\s*` thành `[ \t]*`).

### 2.1. Dashboard: tách số liệu trực tiếp khỏi tổng lịch sử

`src/app/api/usage/stream/route.js:12-51` gọi `getUsageStats()` cho từng kết nối khi mở và khi nhận `update`. Khi đã có cache, một lần cập nhật có thể gửi hai frame chứa toàn bộ thống kê. `src/shared/components/UsageStats.js:268-300` chỉ cần một phần dữ liệu trực tiếp và đã lấy tổng theo kỳ qua REST. Chi phí tính lại có thể tăng theo số tab ngay cả khi lưu lượng chat không đổi.

- [ ] Cho UI chọn chế độ `?live=1`, giữ nguyên chế độ mặc định cho client cũ. Dùng dữ liệu pending và bộ đệm request gần nhất trong `src/lib/db/repos/usageRepo.js:216-257,420-440`. Trả đúng bốn trường UI đọc từ stream: `activeRequests`, `recentRequests`, `errorProvider` và `pending` (`UsageStats.js:295-298`). `getActiveRequests()` hiện chưa trả `pending`, phải bổ sung; thiếu trường này thì bảng theo model và account mất dấu request đang chạy. Giữ nguồn tính tổng theo kỳ ở REST, kiểm tra khi đổi kỳ và sau reconnect.
- [ ] Mỗi đợt cập nhật chỉ gửi một snapshot mới nhất cho client live. Nếu tính snapshot vẫn tốn CPU, dùng chung kết quả trong cùng lượt phát và cùng phạm vi quyền. Khi client chậm chỉ thay snapshot dashboard chưa gửi; **không áp dụng bỏ frame cho SSE sinh nội dung**.
- [ ] Dọn listener và heartbeat khi gửi đầu tiên thất bại, cancel trong lúc await hoặc disconnect. Test 10 tab live: không gọi `getUsageStats()` từ luồng live, active, recent, error và pending khớp UI cũ; listener về mức ban đầu sau đóng. Token cache trong các bảng tổng lấy từ REST nên kiểm ở đó, không kiểm qua luồng live: bảng request gần đây không hiển thị trường này. Kiểm tra client cũ chạy đồng thời.
- [ ] Luồng hiện chỉ kiểm quyền lúc mở, nên phiên hết hạn hoặc vừa bật lại `requireLogin` vẫn nhận dữ liệu có tên account. Kiểm lại quyền ở nhịp heartbeat 25 giây, chấp nhận cả CLI token như `src/dashboardGuard.js:240`, và đóng luồng khi không còn hợp lệ; việc này không thêm chi phí cho từng `update`. Đăng xuất chỉ xóa cookie chứ không thu hồi JWT (`src/app/api/auth/logout/route.js`), nên cách này không phát hiện được đăng xuất; thu hồi phiên nằm ngoài kế hoạch này. Giới hạn số luồng dashboard mở cùng lúc, trả 429 khi vượt; `EventSource` không tự nối lại sau 429 nên UI phải chuyển sang số liệu REST.

### 2.2. Routing: chỉ đo khóa chọn account, chưa tách khóa

`src/sse/services/auth.js:82-267` dùng một khóa chung khi chọn account, nhưng trong khóa chỉ có SQLite đồng bộ và xử lý bộ nhớ. Phần gọi mạng nằm ngoài khóa: `recoverRateLimitLocks` (`auth.js:65,70`) và `checkAndRefreshToken` (`src/sse/handlers/chat.js:581`). Vì vậy provider chậm không giữ provider khác. Review đo khoảng 0,3 ms mỗi lượt chọn với 100 account mỗi provider. Tách khóa theo provider không giảm thời gian vì SQL đồng bộ vẫn chặn event loop, lại thêm rủi ro sai vòng xoay.

- [ ] Ở đợt 0, đo thời gian chờ và giữ khóa với 1/100 account, concurrency 16 và 64. Không mở PR tách khóa nếu số đo không cho thấy chờ chéo thật.
- [ ] Nếu lượt chọn vẫn tốn thời gian, giảm số lần đọc và parse account/settings trong khóa trước. Giữ đọc trạng thái mới nhất, kiểm tra khả dụng, chọn và ghi vòng xoay trong cùng vùng bảo vệ.

### 2.3. Upstream: giải phóng body khi retry, ngừng việc khi client rời đi

`open-sse/executors/base.js:126,184-195` có nhánh bỏ response trước khi thử lại mà không giải phóng body; review xác nhận sau 502 rồi 200, kết nối của response 502 vẫn mở. `src/sse/handlers/chat.js:188` chỉ chuyển tín hiệu hủy ở chế độ enforce. `open-sse/utils/streamHandler.js:235-296` đã xử lý disconnect/stall khi stream; cần nối cả giai đoạn trước headers.

**Đợt 1 — giải phóng body khi retry, độc lập với abort**

- [ ] Sau khi đọc thông tin cần cho quyết định retry, cancel body bị bỏ trước backoff hoặc chuyển URL; không tiêu thụ mất lỗi cuối phải trả client. Kiểm tra riêng hai vòng retry nằm ngoài `tryRetry`: `open-sse/executors/codex.js:422` và `open-sse/executors/commandcode.js:57`, cùng response 401 bị thay bằng response retry ở `open-sse/handlers/chatCore.js:578-582`. Không replay sau khi đã gửi nội dung; giữ nguyên giới hạn retry, Retry-After và quy tắc billing.
- [ ] Đo số kết nối mới, thời gian chờ socket và mức tái sử dụng theo direct/proxy. Chỉ điều chỉnh pool trong đường fetch hiện tại nếu thấy handshake lặp hoặc chờ pool; cô lập theo origin, proxy và cấu hình TLS. Không tạo dispatcher mỗi request, trừ tải ảnh vì ghim IP cần dispatcher riêng (2.6), và không bật retry ở nhiều tầng.
- [ ] Test 502 rồi 200: body đầu được giải phóng. Test 502 cuối: status và lỗi vẫn đúng.

**Đợt 1 — không làm mất refresh token khi hủy, bắt buộc xong trước bước nối abort của đợt 1b**

⚠️ **Lỗi có sẵn ở enforce, plan sẽ lan ra mọi request nếu không sửa trước.** Khi upstream trả 401, `open-sse/handlers/chatCore.js:545-561` refresh xong thì kiểm tra hủy rồi mới gọi `onCredentialsRefreshed`. Đo bằng probe: client hủy đúng lúc đang refresh thì token mới không được lưu. Với provider xoay refresh token, token cũ đã bị dùng nên account mất đăng nhập. `open-sse/handlers/embeddingsCore.js:130-150` có cùng thứ tự.

- [ ] Lưu credential mới ngay khi refresh trả về, trước mọi kiểm tra hủy, ở cả chat và embeddings. Test client hủy trong lúc refresh: DB có token mới, không dispatch lại, request sau dùng được account đó.

**Đợt 1b — nối abort cho request thường**

Khi client rời đi trước headers hoặc ở request JSON, request thường vẫn chạy tới khi provider trả xong, giữ socket và bộ nhớ cho một kết quả không ai nhận.

**Đã chốt ngày 2026-12-22:** client hủy sau dispatch thì vẫn ghi một dòng usage ước tính và trừ vào hạn mức của key. Làm theo cách đơn giản nhất và chấp nhận sai số ở mục 6.

- [ ] Trong cùng PR nối abort, mở cho request thường các chốt ghi usage hiện chỉ chạy ở enforce: `open-sse/handlers/chatCore.js:448`, `chatCore/nonStreamingHandler.js:247`, `chatCore/sseToJsonHandler.js:326,446`, `chatCore/streamingHandler.js:113,145` và nhánh ước tính tại `open-sse/utils/stream.js:121`. Dùng nguyên `recordStage2ClientCancelUsage` và `finalizeOnDisconnect`, không viết thêm quy tắc tính. Nếu bỏ bước này, request JSON bị hủy sẽ từ một dòng usage thành 0 dòng.
- [ ] Không truyền `isEnforceRestricted = true` cho request thường để mở chốt: cờ này còn đổi passthrough, định dạng, cách ghi log và lỗi. Thêm điều kiện riêng cho việc ghi usage khi hủy, và chỉ ghi `client_cancel` khi có tín hiệu hủy thật từ client, là `clientSignal` đã hủy hoặc client hủy body của response (`chatCore/streamingHandler.js:145`), trừ `FUSION_PANEL_CANCELLED` do gateway tự bỏ panel (`src/sse/handlers/chat.js:308`): khi `clientSignal` là null, `isClientAbortError` coi mọi `AbortError` là client hủy (`open-sse/utils/abortUtils.js:28-32`).
- [ ] Nối abort: truyền tín hiệu tới chọn account, dispatch, chờ retry và vòng fallback. Trước dispatch thì dừng ngay. Sau dispatch thì hủy upstream. Phối hợp với timeout hiện có, phân biệt client cancel với lỗi provider và với việc combo tự bỏ ứng viên (`combo_discard`). Giữ timeout khi tải ảnh từ xa: `fetchImageAsBase64` tắt timeout nếu được truyền signal (`open-sse/translator/concerns/image.js:88-89`), nên phải ghép signal của client với timeout bằng `combineSignals`; nếu không, một máy chủ ảnh chậm sẽ giữ request vô thời hạn.
- [ ] Sửa các chỗ làm mất tín hiệu: `src/app/api/v1/responses/compact/route.js:33-37` và `src/app/api/v1beta/models/[...path]/route.js:105-109` tạo `Request` mới không có `signal`; `checkAndRefreshToken` và `getProjectIdForConnection` (`chat.js:581,585`) không nhận tín hiệu. Hủy một waiter chỉ làm waiter đó thôi chờ, không hủy refresh hay tra project ID dùng chung với request khác.
- [ ] Ngoài phạm vi PR này, ghi thành việc theo sau: các vòng chờ không hủy được ở `open-sse/executors/muse-web.js:63`, `chatgpt-web/chatHttp.js:22`, `uc-web.js:280`, `veoaifree-web.js:152`, `open-sse/handlers/sttCore.js:144` và `open-sse/services/projectId.js:248,264`.
- [ ] Test abort trước headers, trong backoff 429, giữa stream và khi đổi account, cho cả JSON và stream ở request thường. Không dispatch thêm, không ghi cooldown do client hủy, release đúng một lần. Mỗi lượt hủy sau dispatch có đúng một dòng usage. Combo tự bỏ ứng viên không bị ghi là `client_cancel`. Đợt này chỉ gồm chat; enforce giữ nguyên hành vi.

### 2.4. Kiểm hạn mức và ước tính token đang chặn event loop

Mỗi request của key có hạn mức chạy `SUM(cost)` và `SUM(promptTokens + completionTokens)` trên `usageHistory` trước dispatch (`src/lib/db/repos/apiKeysRepo.js:110-119`, gọi từ `src/sse/services/keyAccess.js:85`). Index `idx_uh_key_ts(apiKey, timestamp)` không chứa các cột cần cộng. Review đo với 1 triệu dòng, một nửa thuộc key đang xét: không reset 153 ms, theo tháng 108 ms, theo ngày 2 ms. SQL chạy đồng bộ nên thời gian này chặn mọi request và stream đang mở, không riêng request đó.

- [ ] Thêm bảng tổng theo ngày UTC `(apiKey, dateKey) → cost, tokens`, với `dateKey = substr(timestamp, 1, 10)`. Không dùng `localtime` của SQLite: image Alpine không có `tzdata` (`Dockerfile:99`), nên khi đặt `TZ=Asia/Ho_Chi_Minh` thì SQLite vẫn tính theo UTC còn Node tính theo giờ Việt Nam, và key dùng không giới hạn trong 7 giờ đầu mỗi ngày.
- [ ] Khi kiểm hạn mức, gọi `start` là đầu kỳ theo `limitPeriodBounds` (`src/shared/utils/keyLimits.js:10-19`), `B` là mốc 00:00 UTC đầu tiên không trước `start`. Tổng = bảng tổng với `dateKey >= ngày của B`, cộng `usageHistory` với `timestamp >= start AND timestamp < B`. Kỳ không reset chỉ đọc bảng tổng. Đã thử 8.000 lượt so với truy vấn cũ trên năm múi giờ, gồm nơi có giờ mùa hè: không lệch lượt nào. Review đo với 1 triệu dòng: chậm nhất 0,29 ms, so với 90–153 ms của truy vấn cũ ở kỳ không reset. Không chọn index phủ vì vẫn mất 28–50 ms và tăng theo số dòng. Ngưỡng nhận: ≤2 ms ở 1 triệu dòng usage.
- [ ] Cập nhật bảng bằng trigger `AFTER INSERT ON usageHistory WHEN NEW.apiKey IS NOT NULL`, không UPSERT thêm trong `saveRequestUsage` vì sẽ đếm đôi. Trigger nằm trong DB nên code cũ sau khi quay lui và đường nhập dữ liệu cũ (`src/lib/db/migrate.js:181`) vẫn cập nhật bảng. Nếu cập nhật trong code, quay lui rồi nâng cấp lại sẽ thiếu dữ liệu, vì migration đã chạy không chạy lại (`migrate.js:66-68`). Trigger lỗi sẽ chặn luôn lệnh ghi usage, nên thay giá trị NULL của chi phí và token bằng 0.
- [ ] Migration tạo bảng, dựng lại từ `usageHistory` bằng `INSERT … SELECT … GROUP BY` với cùng biểu thức ngày và cùng điều kiện key, rồi tạo trigger, tất cả trong một transaction. Review đo dựng lại 1 triệu dòng mất 0,9 giây lúc khởi động. Test trên cả bốn driver và trong image Docker có đặt `TZ`: tổng khớp truy vấn cũ sau nâng cấp, sau chuỗi nâng cấp → chạy code cũ có ghi usage → nâng cấp lại, và sau replay journal của `sql.js`.
- [ ] Không cache tổng theo thời gian vì key có thể vượt hạn mức trong lúc cache còn hiệu lực. Test kết quả bằng truy vấn cũ (cho phép sai số làm tròn của chi phí) ở ranh giới ngày/tuần/tháng, khi đổi hạn mức hoặc kỳ reset, khi usage trùng bị bỏ qua, với cả hạn mức theo tiền và theo token.
- [ ] PR riêng: hàm ước tính token không được stringify toàn body. `estimateInputTokens` (`open-sse/utils/usageTracking.js:366-380`) chạy trên event loop mỗi khi stream có `finish_reason` mà chưa có usage (`open-sse/utils/stream.js:313-318,505-508`). Đo thử: body 30 MB chặn 48 ms, và request thường nhận body tới 128 MB (`next.config.mjs:10`). Chỉ cộng độ dài các chuỗi text, bỏ qua base64 và tính mỗi media một mức cố định; không cần chính xác hơn. Test: body có ảnh lớn không còn chặn event loop; body không có media cho kết quả cùng cỡ với cách cũ. Giữ nguyên cách tính ở enforce.

### 2.5. Fallback: không để lượt trước sửa body của lượt sau

Đây là lỗi mất nội dung có sẵn. `src/sse/handlers/chat.js:597` chỉ sao chép nông `{ ...body, model }`, combo truyền cùng một `body` cho mọi model (`open-sse/services/combo.js:498-499`), còn `stripUnsupportedModalities` sửa thẳng nội dung message (`open-sse/handlers/chatCore.js:220`). Review tái hiện ở mức `handleChatCore`: sau khi `deepseek-chat` lỗi, `gpt-4o` nhận dòng thay thế thay cho ảnh. Chưa chạy qua combo đầy đủ.

- [ ] Sửa bằng PR riêng, trước mọi tối ưu clone ở mục 4.1. Mỗi attempt không được sửa body gốc, gồm lọc media, tải ảnh từ xa, sửa tool ID, chuẩn hóa Claude và RTK. Ưu tiên chỉ sao chép nhánh bị sửa; nếu clone toàn body thì đo CPU và RAM với body có ảnh lớn.
- [ ] Khi body gốc không còn bị sửa, mỗi attempt sẽ tải lại ảnh từ xa. Giữ kết quả tải trong phạm vi một request để không tải lặp, và giới hạn số ảnh cùng tổng dung lượng tải cho mỗi request, gồm cả đường tải song song riêng ở `open-sse/executors/codex.js:338-358`. Không cache giữa các request. Giữ kiểm tra IP công khai và chặn redirect hiện có; ghim IP phải sửa trước theo mục 2.6.
- [ ] Test qua combo đầy đủ, từ model không đọc ảnh sang model đọc ảnh, với ảnh ở lượt hiện tại và ở lượt cũ; test thêm khi đổi account trong cùng model. Body gửi ở attempt sau phải giống khi gọi thẳng model đó.

### 2.6. ⚠️ P1 — Ghim IP khi tải ảnh từ xa không có tác dụng (SSRF)

`open-sse/translator/concerns/image.js:92-98` tạo dispatcher đã ghim IP, nhưng `open-sse/utils/proxyFetch.js:394-395` ghi đè nó, nhánh hạ TLS ở dòng 404-405 cũng vậy. Probe trên loopback: request thành công mà hàm phân giải đã ghim được gọi 0 lần. Ngoài ra `image.js:20-35` coi `::` là IP công khai, trong khi địa chỉ này nối vào loopback. Ai gọi được `/v1` ở request thường và kiểm soát một tên miền có thể đổi DNS giữa hai lần phân giải để gửi GET tới loopback, LAN hoặc metadata, với Codex hoặc model cần ảnh base64. Chỉ nội dung là ảnh mới đọc ngược lại được. Enforce không tải ảnh từ xa nên không bị.

- [ ] `proxyFetch.js:394`: khi không có proxy, dùng `options.dispatcher` nếu được truyền. Dòng 398: không hạ TLS khi có dispatcher riêng. `image.js` là nơi duy nhất truyền dispatcher qua đường này.
- [ ] `image.js:43`: kiểm từng địa chỉ trả về bằng `assertPublicUrl` (`src/shared/utils/ssrfGuard.js:162`), địa chỉ IPv6 đặt trong ngoặc vuông. `image.js:93`: trả mọi IP đã kiểm, không chỉ IP đầu, nếu không host có địa chỉ đầu bị hỏng sẽ mất ảnh.
- [ ] Test: đổi DNS giữa hai lần phân giải, `::`, IPv4-mapped, chứng chỉ tự ký, host nhiều địa chỉ. Ghi vào `CHANGELOG.md`: ảnh từ máy chủ dùng chứng chỉ tự ký sẽ không tải được nữa. Giới hạn còn lại: khi có `HTTP(S)_PROXY`, proxy tự phân giải DNS nên không ghim được.

### 2.7. ⚠️ P1 — Body lớn làm cạn bộ nhớ, kể cả khi client không có key

`next.config.mjs:10` cho mỗi body tới 128 MB, còn `custom-server.js:819-824` chuyển thẳng request thường mà không giới hạn tổng. Review đo: 4 request 120 MB có key làm sập tiến trình có heap 1 GB, 24 request làm sập heap 4 GB. Cơ chế đã được xác nhận trên server tối giản: 12 body 30 MB làm sập heap 256 MB.

Request không có key cũng chiếm được bộ nhớ, vì Next chờ nhận hết body rồi mới trả 401 (`finalize()` trong `next-server.js`, bản đang cài). Review đo 8 upload 40 MB không key, giữ dở dang, làm RSS tăng từ 149 lên 454 MB. Nếu cổng mở ra LAN hoặc qua tunnel, ai kết nối được cũng làm được, nên coi mục này là P0 với cách triển khai đó.

- [ ] Trong `custom-server.js`, từ chối request từ xa không có quyền trước khi nhận body, với body trên 1 MB hoặc chunked. "Từ xa" là khi có `x-9r-via-proxy` **hoặc** `x-9r-real-ip` không phải loopback. Không được chỉ xét IP: khi đứng sau proxy cùng máy, IP lấy từ phần tử đầu của `X-Forwarded-For` (`custom-server.js:183-191`) mà client tự đặt được. Review thử với IP giả `127.0.0.1`: 2 kết nối không key đủ làm mọi request 2 MB của chủ máy nhận 503.
- [ ] Cách kiểm quyền: gọi nội bộ một `GET` không body tới `/v1/chat/completions` (hoặc `/api/keys` cho đường dashboard). Chỉ cho qua khi nhận đúng 405 (hoặc 200), mọi kết quả khác đều từ chối. Chỉ chép header xác thực, cookie và tham số `key` trên URL; không chép `Content-Length` hay `Transfer-Encoding`. `X-Forwarded-For` của lời gọi này lấy từ `x-9r-real-ip`, vì header gốc đã bị xóa ở dòng 195 và để trống thì luôn được qua. Trả 401 khi lời gọi nhận 401/403; khi nó quá hạn hoặc hỏng thì trả 503, để client không tưởng key sai. Bắt sự kiện `error` và đặt timeout ngắn. Kết quả chỉ dùng để từ chối: request gốc vẫn đi qua `src/dashboardGuard.js` như cũ.
- [ ] Đường `Upgrade: h2c` phải qua cùng bước kiểm tra trước `custom-server.js:900`, vì `handleH2cDowngrade` (dòng 650) gom đủ body tới 16 MB rồi mới chuyển tiếp. Không đạt thì gọi `closeUpgradeSocket` với 401. Review đo 24 kết nối không key làm RSS tăng từ 237 lên 583 MB; sau khi vá thì giữ nguyên 236 MB.
- [ ] Sau bước trên mới tính ngân sách: cộng `Content-Length` của các body trên 1 MB đang chạy, body chunked tính bằng trần cấu hình cho tới khi `req` phát `end`, rồi thay bằng số byte thật đã nhận; nếu giữ mức trần tới lúc trả lời xong, vài request chunked nhỏ đang stream đã chiếm hết ngân sách. Trả 503 kèm `Retry-After` khi đã có request khác trong ngân sách và tổng vượt 1/4 giới hạn heap. Bỏ qua nếu `res.destroyed` trước khi cộng, và trừ lại ở `res.once("close")`; thiếu bước đầu thì client ngắt trong lúc chờ kiểm quyền có thể làm bộ đếm kẹt. Không tính body từ 1 MB trở xuống. Thiếu bước kiểm quyền hoặc ngưỡng 1 MB thì người không có key giữ kết nối dở dang là khóa được mọi request lớn của chủ máy. Đọc bỏ body một lúc ngắn trước khi đóng, nếu không client có thể nhận `EPIPE` thay cho 503.
- [ ] Giữ nguyên phần xác định IP client và lọc `X-Forwarded-For`. Request nhỏ chỉ thêm một phép so sánh. Chốt tỷ lệ 1/4 sau khi đo ở đợt 0.
- [ ] Test với `custom-server.js` thật: không key, key sai và `X-Forwarded-For: 127.0.0.1` giả đều bị từ chối trước khi gửi hết body, h2c không key, `?key=` hợp lệ vẫn qua, client ngắt giữa chừng, chunked, bộ đếm về 0, request nhỏ vẫn chạy khi hết ngân sách, 200 kết nối không key không làm chủ máy nhận 503.
- [ ] Giới hạn còn lại: khi hết ngân sách, request trên 1 MB của người có key khác cũng nhận 503; kết nối không key từ 1 MB trở xuống vẫn giữ được bộ nhớ; máy có heap rất nhỏ phải hạ `NINEROUTER_PROXY_CLIENT_MAX_BODY_SIZE`.

### 2.8. ⚠️ P1 — Lách được giới hạn nhập sai mật khẩu dashboard

Ai tới được trang đăng nhập đều khai thác được lỗi đầu tiên, kể cả khi kết nối thẳng.

- **Gửi dồn cùng lúc.** `src/app/api/auth/login/route.js` kiểm khóa ở dòng 24 nhưng tới dòng 96 mới ghi lượt sai, sau `bcrypt.compare`, nên mọi request đến cùng lúc đều được thử. Probe: gửi dồn 60 mật khẩu từ một IP, mật khẩu đúng ở lượt 60 vẫn được nhận; thử tuần tự thì lượt 31 đã bị khóa.
- **Đổi IP giả.** `src/lib/auth/loginLimiter.js:49-55` khóa theo `x-9r-real-ip`. Sau proxy cùng máy, giá trị này lấy từ `X-Real-IP` hoặc phần tử đầu của `X-Forwarded-For` (`custom-server.js:183-191`), client tự đặt được nếu proxy chỉ nối thêm IP như cấu hình nginx `$proxy_add_x_forwarded_for`. Probe 40 lượt sai: client bình thường bị chặn 35, client giả header không bị chặn lần nào. Chưa kiểm ngrok, cloudflared và Tailscale.
- **Khóa nhầm chủ máy.** Người ở xa gửi `X-Forwarded-For: 127.0.0.1` qua proxy sẽ dùng chung giỏ với chủ máy. Review đo: sau 5 lượt sai như vậy, đăng nhập tại máy nhận 429.

Cách sửa, review đã thử gộp cả ba ở mức hàm:

- [ ] Kiểm khóa và ghi trước một lượt sai trong cùng một bước, không có `await` ở giữa, ngay trước khi so mật khẩu (`login/route.js:55`). Đúng mật khẩu thì xóa giỏ của IP đó như `recordSuccess` hiện nay. Cách này cũng chặn việc dồn nhiều phép `bcrypt` để chiếm CPU.
- [ ] Request có `x-9r-via-proxy` dùng khóa riêng dạng `proxy:<ip>`, không chung với request tại máy.
- [ ] Thêm giỏ chung cho request qua proxy, ngưỡng 50 lượt, chỉ ở route đăng nhập bằng mật khẩu. Riêng ở giỏ chung, đăng nhập đúng chỉ trừ lại lượt của mình, không xóa cả giỏ. Không áp dụng cho SAML: `src/app/api/auth/saml/acs/route.js:40,45,64` tính cả request rỗng là lượt sai, nên giỏ chung sẽ cho người lạ khóa SSO của mọi người. Không đổi cách lấy IP, vì mỗi loại proxy đặt IP thật ở một chỗ khác nhau.
- [ ] Test: gửi dồn 100 lượt với mật khẩu đúng nằm sau ngưỡng, đổi IP giả liên tục, chủ máy đăng nhập được khi bị giả `127.0.0.1` và khi giỏ chung đang khóa, POST SAML rỗng không ảnh hưởng người khác.
- [ ] Hệ quả phụ: kẻ tấn công có thể làm giỏ chung bị khóa, khiến đăng nhập bằng mật khẩu từ xa tạm ngừng; phiên đang mở và đăng nhập tại máy không bị ảnh hưởng.

## 3. P2 — SQLite, usage và ghi nền

Nguồn dữ liệu cần đo là `DATA_DIR/db/data.sqlite` theo `src/lib/db/paths.js` và `src/lib/usageDb.js`, không phải benchmark trên `db.json`. `src/lib/db/driver.js:84` có chuỗi driver dự phòng; native đã có WAL/NORMAL và schema có index. Không đổi độ bền ghi hoặc thêm index hàng loạt.

### 3.1. Đọc thống kê

- [ ] Lấy SQL thực từ `src/lib/db/repos/usageRepo.js:587-630,732,756`. So `EXPLAIN QUERY PLAN` trên DB nhỏ/lớn cùng phân bố dữ liệu. Ghi scan, sort tạm, số dòng chuyển sang JS, thời gian SQL và thời gian xử lý JS riêng.
- [ ] Thay đọc từng dòng hai ngày để tìm lần dùng mới nhất bằng `MAX(timestamp)` theo đúng nhóm. Lợi ích chính nằm ở phần JS vì số dòng trả về giảm mạnh; riêng SQL, review đo chỉ giảm từ 77 xuống 61 ms với 66.666 dòng, nên phải đo tổng SQL và JS. Với biểu đồ, thử `GROUP BY` theo khoảng thời gian và `SUM` các trường cần thiết; giữ điều kiện khoảng trên timestamp gốc để tận dụng index. Chỉ gộp truy vấn hôm nay và 24 giờ nếu giữ đúng ranh giới riêng của hai kỳ.
- [ ] Đối chiếu kết quả cũ/mới trên DB rỗng, nửa đêm, chuyển giờ mùa hè, nhiều key cùng tên, token cache và chi phí làm tròn. Dữ liệu trả về JS nên tăng theo số nhóm/ô biểu đồ, không theo số request. Với WAL, đọc không chặn writer; rủi ro là SQL đồng bộ chặn event loop. Nếu tổng thời gian chặn event loop tăng, giữ phương án cũ.

### 3.2. Ghi usage và audit

- [ ] Đo thời gian đọc–sửa–ghi JSON tổng theo ngày ở `usageRepo.js:278-335` khi số model/key tăng. Tách phần chuẩn hóa không phụ thuộc DB ra ngoài transaction; giữ cả hai cách chống ghi trùng ở `usageRepo.js:281-303`: theo call ID (chỉ enforce có, `open-sse/handlers/chatCore/streamingHandler.js:181`) và theo timestamp cùng bộ giá trị (request thường). Lịch sử và tổng vẫn nằm trong cùng commit. Chỉ xem xét đổi cấu trúc tổng nếu chi phí ghi lại JSON vẫn chiếm phần lớn thời gian ghi.
- [ ] `src/lib/requestAudit.js` đã giới hạn capture; `src/lib/db/repos/auditWriter.js:53` đã dùng worker cho Node native. Đo bytes đang chờ từ capture đến phản hồi worker, độ trễ, số lần ghi lỗi và chi phí sao chép qua `postMessage`. Đo thêm thời gian chặn event loop của `captureRequest` (chạy trước dispatch, `src/lib/requestAudit.js:31`) và `capture.finish()` (`requestAudit.js:44-50`): review đo body 3,5 MiB làm thời gian đọc body tăng từ 4,1 lên 16,8 ms, và `finish()` của stream 3 MiB chặn 81 ms. Nếu vượt ngưỡng, chuyển parse và lọc sang worker; dữ liệu chưa lọc chỉ được nằm trong bộ nhớ, không ghi ra đĩa hay log. Kiểm tra giới hạn tổng theo byte và số phần tử trước khi thêm hàng đợi mới. Bun và `sql.js` dùng kết nối hiện có; không mở bản sao DB trong RAM để ghi cạnh tranh.
- [ ] Đồng bộ với [kế hoạch lưu Request Audit](2026-12-21-request-audit-storage-plan.md): lọc trước khi lưu, không nhân bản media, không chờ audit để dispatch/đóng stream. Không `await` là chưa đủ, vì phần parse đồng bộ vẫn chiếm event loop. Khi quá tải, báo số audit bị thiếu theo chính sách hiện hành; không áp dụng cơ chế bỏ ghi cho usage, quota hay billing. Không tự xóa lịch sử.
- [ ] ⚠️ **Bảo mật, làm ở đợt 1.** Một key có thể mở 32 stream chậm để chiếm hết chỗ audit, làm request của key khác không được ghi. Dành 2 trong 32 chỗ cho key chưa có audit nào đang chạy. Không đặt trần cứng theo key, vì người dùng chỉ có một key sẽ mất nhiều audit; với cách này họ chỉ mất tối đa 2 chỗ. Cách này chỉ đỡ một phần: khi một key giữ 30 chỗ, các key khác chung nhau 2 chỗ. Cảnh báo ghi số lượng bị bỏ theo key ID, không ghi key thô.
- [ ] ⚠️ **P1, làm ở đợt 1: một key có thể làm đầy đĩa.** Request bị từ chối vẫn được ghi audit đủ body, còn trigger trong `src/lib/db/migrations/fork/001-request-audit.js:9` cấm xóa. Review đo 60 request thiếu `model` làm DB tăng 129 MB trong 1,7 giây; khi đầy đĩa, refresh token mới và usage cũng không ghi được. Đầu `saveCompletedAudit` (`src/lib/db/repos/auditWriter.js:53`), đọc `statfsSync` của thư mục DB và bỏ ghi audit khi dung lượng trống thấp hơn mức nhỏ hơn giữa 5% và 5 GB, kèm cảnh báo; tốn 2–3 µs, nằm ngoài đường trước dispatch và không xóa lịch sử. Giới hạn còn lại: kẻ tấn công vẫn đẩy được đĩa tới ngưỡng, và từ đó mọi key đều mất audit.
- [ ] ⚠️ **P1, cùng PR trên: `sql.js` không mở lại được DB khi audit quá lớn, dù đĩa còn trống.** Checkpoint lỗi khi DB vượt 2 GB (`src/lib/db/adapters/sqljsAdapter.js:162-182`), còn journal vượt khoảng 512 MB thì không đọc được (`sqljsAdapter.js:50`). Review tái hiện sau 700 bản ghi 3,9 MB: gateway không khởi động lại được. Chỉ ảnh hưởng máy không có driver native, ví dụ Node 20 thiếu `better-sqlite3`, và không cần kẻ tấn công. Trước `src/lib/db/repos/auditWriter.js:62`, bỏ ghi audit khi driver là `sql.js` và `page_count * page_size` vượt 512 MB, kèm cảnh báo.
- [ ] Mô phỏng worker thoát, DB busy, hết đĩa, request trùng ID và rollback. Sau restart đối chiếu tổng với lịch sử, kiểm tra replay journal của `sql.js`, không nhân đôi usage hay gọi lại provider vì audit lỗi. Ghi nhận cả WAL và bộ nhớ khi ghi liên tục rồi dừng tải.

### 3.3. P3 — Trang lịch sử sâu, chỉ làm khi có số đo

`src/app/api/usage/request-audit/route.js:57` và `src/lib/db/repos/requestDetailsRepo.js:272` dùng đếm và phân trang offset. Danh sách details còn phải xử lý nội dung body.

- [ ] So trang đầu và trang sâu theo filter phổ biến. Thêm chế độ chỉ lấy metadata cho details, lấy body theo ID khi mở chi tiết. Đường lấy body phải yêu cầu phiên dashboard thật như `request-audit/route.js`; khi `requireLogin` tắt hoặc chỉ có CLI token, body vẫn bị che như `request-details/route.js` đang làm. Không thay đổi mặc định của API đang dùng.
- [ ] Nếu offset đắt, thêm cursor theo `(timestamp, ID duy nhất)` giảm dần; lấy `limit + 1` để xác định còn trang, bỏ COUNT khi UI không cần tổng. Ràng buộc cursor với bộ lọc và thứ tự. Kiểm tra cùng timestamp, chèn xen kẽ, trang cuối và quyền truy cập.
- [ ] Chỉ thêm index khớp filter và thứ tự nếu kế hoạch truy vấn cùng benchmark chứng minh lợi ích sau khi tính chi phí INSERT, WAL và dung lượng. Dùng migration mới, thử cả DB mới và nâng cấp từ bản cũ; không sửa migration đã phát hành.

### 3.4. Quyền file của DB và bản sao lưu — làm ở đợt 1

⚠️ **Bảo mật, lỗi có sẵn:** `src/lib/db/paths.js:16` và `src/lib/db/backup.js:26,34` không đặt quyền khi tạo thư mục và file. Đo trên thư mục tạm với umask mặc định 022: `db/` và `db/backups/` là `755`, còn `data.sqlite`, `-wal`, `-shm` và bản sao lưu là `644`. Các file này chứa credential của provider và API key, nên user khác trên cùng máy đọc được.

- [ ] Đặt `0700` cho `db/`, `db/backups/` và từng thư mục sao lưu; `0600` cho file DB và bản sao lưu, gồm cả file tạm của `sql.js` (`src/lib/db/adapters/sqljsAdapter.js:176`). Áp dụng cả với bản cài đã có, một lần lúc khởi động nên không ảnh hưởng tốc độ request. Đặt `0600` cho cả các file JSON cũ trong `LEGACY_FILES` (`src/lib/db/paths.js:8-13`): chúng nằm ngoài `db/`, được giữ lại sau migration và `db.json` có credential. Không đổi quyền của `DATA_DIR` vì thư mục đó có thể dùng chung.
- [ ] Nếu đổi quyền thất bại (volume Docker thuộc user khác, hệ file không hỗ trợ), ghi cảnh báo rồi chạy tiếp, không chặn khởi động. Test cài mới, bản cài có sẵn quyền `644`, CLI đọc DB cùng user, và lỗi `chmod`.

## 4. P2 — Request, chuyển đổi và response

### 4.1. Đọc và dịch request

- [ ] `src/app/api/v1/chat/completions/route.js:30-37` → `src/sse/handlers/chat.js:81-94,131-184,436,594`: đếm số lần đọc JSON và settings trên chat đơn, combo và fallback, gồm cả lần đọc settings ở mỗi lượt chọn account (`src/sse/services/auth.js:208`). Tận dụng body đã parse sau ingress guard; không đọc upload lần hai để audit. Chỉ dùng lại settings bất biến trong một request. Không cache quyết định auth, token, quota, cooldown hay account khả dụng giữa các lần thử.
- [ ] `open-sse/handlers/chatCore.js:207,260` và `open-sse/translator/index.js:110,208` đã hỗ trợ passthrough và dịch trực tiếp. Đo CPU từng nhánh trước khi thêm cặp dịch. Chỉ tối ưu clone/stringify sau khi mục 2.5 đã xong, và giữ nguyên điều kiện không attempt nào sửa body gốc. Giữ thứ tự RTK riêng của Cursor và chế độ bỏ qua nén khi lỗi.
- [ ] So request gửi tới mock theo từng attempt, gồm tool ID, thinking, media và input lỗi. Với restricted ingress ở enforce, chỉ `/v1/chat/completions` và `/v1/embeddings` (mặc định bật, có thể tắt) được phép (`restricted-ingress-core.cjs:715-717`). Ở hai route này, request vượt giới hạn có hoặc không có Content-Length phải bị từ chối trước dispatch. Với `/v1/messages` và `/v1/responses`, kiểm tra enforce từ chối ngay theo route; phần so request gửi tới mock chỉ chạy ở request thường. Không giả định mọi route đều đi qua chat.

### 4.2. SSE tới client và SSE chuyển thành JSON

- [ ] `open-sse/handlers/chatCore/streamingHandler.js:47,138`: benchmark passthrough so với transform. Kiểm tra khi client đọc chậm, luồng đọc upstream phải theo khả năng tiêu thụ downstream. Giới hạn bộ đệm theo byte, theo dõi queue và dừng reader khi cancel. `open-sse/utils/stream.js:186-190` quét lại cả bộ đệm ở mỗi chunk; review đo một dòng SSE 8 MB chia chunk 16 KB tốn 470 ms CPU, nên chỉ tách dòng khi `text.includes("\n")` đúng với chunk mới (còn 3–6 ms). Đừng dùng `buffer.indexOf` từ vị trí cũ, vì gần như không nhanh hơn. Không gom event để tăng throughput nếu làm chậm token đầu hoặc làm đổi thứ tự.
- [ ] `open-sse/handlers/chatCore/sseToJsonHandler.js:123,352` và `nonStreamingHandler.js:268` có nhánh giữ toàn bộ SSE dạng text. Dùng cách đọc tăng dần như nhánh Responses tại `sseToJsonHandler.js:214` khi tương thích, nhưng không sao chép nguyên cách tách event: `open-sse/transformer/streamToJsonConverter.js` cắt theo `\n\n` nên không tách được event dùng CRLF. Chỉ giữ phần event chưa đủ và trạng thái tạo JSON cuối; không giữ song song toàn bộ raw SSE. Không thay đường JSON native tại `nonStreamingHandler.js:295` nếu không có lợi.
- [ ] Giải mã UTF-8 liên tục, xử lý CRLF, nhiều event trong một chunk, nhiều dòng data, tool arguments phân mảnh, usage cuối và stream bị cắt. So JSON cuối theo nội dung, mã lỗi, finish reason và thứ tự tool. RAM cho JSON vẫn phụ thuộc kích thước kết quả; so hai stream có cùng kết quả nhưng số frame khác nhau để đo overhead.
- [ ] Với audio/video binary, kiểm tra chuyển tiếp từng chunk không qua parser SSE và không tạo bản sao chỉ để log. Đối chiếu byte nhận ở client với fixture, header nội dung và hủy giữa upload/download.

## 5. Thứ tự giao việc, kiểm thử và quay lui

| Đợt | Phạm vi thay đổi độc lập | Điều kiện chuyển tiếp |
|---|---|---|
| 0 | Đo và tạo fixture, chưa đổi hành vi; gồm key có hạn mức, số audit bị bỏ, thời gian audit chặn event loop và thời gian giữ khóa account | Có báo cáo trước thay đổi, tách được thời gian provider và gateway |
| 1 | Mười ba PR riêng. Làm ngay, không chờ báo cáo đợt 0: request nhỏ làm treo gateway (2.0), giới hạn nhập sai mật khẩu (2.8), chặn body lớn (2.7), ghim IP khi tải ảnh (2.6) và chặn audit làm đầy đĩa (3.2). Sau đó song song được. Bảo mật: quyền file DB (3.4), giữ refresh token khi hủy (2.3), giữ chỗ audit cho key khác (3.2). Hiệu năng: bảng tổng hạn mức (2.4), ước tính token không stringify body (2.4), giải phóng body khi retry (2.3). Cả hai: dashboard live kèm kiểm lại quyền và giới hạn số luồng (2.1). Đúng đắn: giữ nguyên body qua fallback (2.5) | Mỗi PR qua kiểm thử cạnh tranh và so lại một kịch bản mục tiêu cùng đường ngắn; PR bảng tổng có thử nâng cấp và restore |
| 1b | Nối abort cho request thường (2.3), sau khi PR giữ refresh token đã vào | Hủy trong lúc refresh không làm mất token; không dispatch thêm sau khi hủy; mỗi lượt hủy sau dispatch có một dòng usage |
| 2 | Chọn SQL thống kê, ghi nền, parse request hoặc SSE → JSON theo số đo còn lại | Từng PR có kết quả tương đương và giảm chi phí đo được; không gộp đổi parser với đổi billing |
| 3 | Cursor/index hoặc đổi cấu trúc tổng nếu còn cần | Có thử nâng cấp, restore và đo chi phí ghi; dừng nếu không vượt nhiễu |

Từ `tests/`, chọn nhóm liên quan sau mỗi thay đổi, bổ sung các ca còn thiếu nêu ở từng mục. Đặt `DATA_DIR` và `HOME` vào thư mục tạm. Không chạy test gọi provider thật. Không chạy cả bộ `npx vitest run` khi máy có mạng: `tests/unit/mimo-free.live.test.js` không có cờ chặn, nó gọi máy chủ thật và gửi mã băm tạo từ tên máy, CPU và username.

```sh
npx vitest run unit/db-concurrent.test.js unit/db-driver-chain.test.js unit/db-migration-chain.test.js unit/usage-api-key-attribution.test.js
npx vitest run unit/request-audit-route.test.js unit/audit-persistence.test.js unit/audit-payload.test.js
npx vitest run unit/claude-forced-sse-json.test.js unit/nonstream-sse-error.test.js unit/stream-tool-call-id.test.js translator/golden-response-stream.test.js
npx vitest run unit/base-executor-retry.test.js unit/request-audit.test.js unit/restricted-ingress
```

Các test trên đang đạt nhưng chưa kiểm phần thay đổi của đợt 1 và 1b. Mỗi PR phải thêm test của mình trước khi sửa code:

- [ ] Dashboard live: `src/app/api/usage/stream/route.js` hiện chưa có test nào; thêm test cho chế độ live, client cũ và dọn listener.
- [ ] Fallback giữ nguyên body gốc (2.5), và bảng tổng hạn mức khớp truy vấn cũ, kể cả sau quay lui rồi nâng cấp lại (2.4).
- [ ] Hủy ở request thường, cả JSON và stream: upstream dừng, release đúng một lần, có một dòng usage (2.3). Test hủy hiện có chủ yếu cho enforce.
- [ ] Bảo mật: test chống treo ở mục 2.0, body lớn không có key, nhập sai mật khẩu dồn cùng lúc và với IP giả, đổi DNS khi tải ảnh, nhiều body lớn cùng lúc, đĩa sắp đầy, DB `sql.js` quá lớn, hủy trong lúc refresh token, quyền file DB và bản sao lưu, tải ảnh từ máy chủ không trả lời, luồng live sau khi hết phiên, một key chiếm hết chỗ audit (2.0, 2.1, 2.3, 2.5, 2.6, 2.7, 2.8, 3.2, 3.4).

Phát hành và quay lui:

- [ ] Thử từng thay đổi trên một instance nội bộ trước khi mở rộng. Chạy hỗn hợp dashboard, chat và hủy stream ít nhất 30 phút; so cùng lưu lượng, kiểm tra heap sau khi rút tải, listener, socket và queue. Đối chiếu số dòng usage với số attempt thành công hoặc bị client hủy; đối chiếu số audit với số request có key trừ số bị bỏ do đầy chỗ. Không nhân bản request thật sang provider để so sánh.
- [ ] Nếu sai số liệu, mất nội dung, sai quyền hoặc vượt ngưỡng mục 1, dừng phát hành. Chuyển UI về stream cũ hoặc hoàn nguyên đúng PR. Mọi PR đổi schema phải tăng `SCHEMA_VERSION` (`src/lib/db/schema.js:6`), nếu không bản sao lưu tự động không chạy; bản sao lưu lỗi chỉ in cảnh báo rồi migration vẫn tiếp tục (`src/lib/db/migrate.js:237-248`), nên phải tự sao lưu và kiểm tra trước khi nâng cấp. Sao lưu nhất quán gồm WAL trước migration, thử restore trên bản tách biệt; bản sao lưu thủ công cũng phải theo quyền ở mục 3.4; ưu tiên quay lại code đọc được cả schema mới. Không ghi đè DB đã nhận usage mới bằng snapshot cũ.
- [ ] Mỗi PR đính kèm bảng: commit, driver, fixture, concurrency, số mẫu, p95/p99, RPS thành công, RSS đỉnh, SQL/request, lỗi, sai khác nội dung và quyết định giữ/bỏ. Không thêm Redis, đổi hệ quản trị DB hoặc cache câu trả lời của người dùng khi các phép đo chưa chứng minh nhu cầu.

## 6. Hoãn — độ chính xác của token, chi phí và hạn mức

Không thuộc đợt nào ở trên và không chặn phát hành. ⚠️ Nên làm trước khi cấp key có hạn mức cho người không tin cậy: lúc đó hạn mức là lớp chặn lạm dụng, mà các lỗi dưới đây cho phép vượt qua. Đợt 1b chấp nhận sai số ở ba mục đánh dấu (1b).

- **Usage thật bị số ước tính đè** tại `stream.js:313-318` và `505-508`: số ước tính kèm token đệm chỉ dùng cho chunk gửi client, không gán vào `usage` hoặc `state.usage`. Usage thật đến sau luôn thay số ước tính. Khi provider không gửi usage hoặc gửi toàn số 0, ước tính bằng hàm mới ở mục 2.4, không cộng 2000 token đệm, ở cả `finalizeStream`, `chatCore/nonStreamingHandler.js:357` và `chatCore/sseToJsonHandler.js:227,378`. Các chỗ không phải stream hiện chỉ ước tính ở enforce (`chatCore/requestDetail.js:225`), nên request thường với `stream:false` ghi 0 dòng và không bao giờ trừ hạn mức; `deepseek-web`, `gemini-web`, `muse-web` rơi vào trường hợp này. Quyết định có ghi hay không theo R1-R5; vì vậy không được chỉ xóa điều kiện `totalContentLength > 0` ở `stream.js:140`, nếu không stream 200 chỉ có event lỗi cũng bị tính input. Sửa cả `open-sse/executors/cursor.js:41`, nơi tự gọi `estimateUsage` và cũng bị cộng token đệm. Test cả passthrough và dịch: `finish_reason` rồi chunk usage 1200/9 phải ghi đúng 1200/9, với body nhỏ và body có ảnh 3 MB. Test `stream:false` không có usage: đúng một dòng, có cờ ước tính trong `meta`, hạn mức tăng. Số usage ghi từ bản này sẽ thấp hơn trước, nên ghi rõ trong `CHANGELOG.md` và không sửa lịch sử cũ.
- **Ghi usage sai key:** kiểm hạn mức đọc key từ bốn nguồn (`src/sse/services/keyAccess.js:53-70`), ghi usage chỉ đọc hai (`src/sse/services/auth.js:521-535`). Dùng `extractClientApiKey` để xác định key khi ghi usage ở mọi handler `/v1`, không đổi điều kiện xác thực hiện có. Test đủ bốn cách gửi key, gồm chat qua `/v1beta` là nơi SDK Gemini gửi `x-goog-api-key`: usage gắn đúng key và hạn mức tăng. Với `x-goog-api-key` và `?key=`, chỉ ghi khi key có trong `apiKeys`; nếu không, Google key thật của client sẽ nằm dạng thô trong `usageHistory` và bản sao lưu.
- **Vượt hạn mức bằng request song song:** với key có hạn mức, dùng lại `acquireInflightSlot` (`src/lib/security/restrictedIngress/inflightLimiter.js`) để giới hạn số request đang chạy. Mỗi request HTTP lấy chỗ một lần ở handler ngoài cùng, theo thứ tự: đọc bản ghi key, lấy chỗ, rồi mới tính tổng đã dùng; không đặt trong `getKeyAccessContext` vì hàm này còn chạy ở `/v1/models` và combo lồng (`chat.js:447`). Giữ chỗ tới khi usage ghi xong, và trả chỗ ở mọi kết thúc: thành công, lỗi, bypass, hủy hoặc không có usage. Khi `request.signal` hủy, cancel luôn body đang giữ chỗ: nếu client rời đi trước khi Response được trả, Next không đọc cũng không cancel body nên chỗ bị giữ mãi. Đợt 1b đã truyền `signal` ở các route cần thiết. Chờ ghi usage tối đa 30 giây như enforce; nếu sót một đường, key sẽ bị 429 tới khi khởi động lại. Lấy `limit` từ bản ghi key vừa đọc, không truy vấn lại. Không dùng nguyên `wrapResponseWithInflightRelease` cho request thường: hàm này chờ ghi usage xong mới trả JSON hoặc đóng stream, tối đa 30 giây khi DB treo. Ở request thường, response phải đi ngay, chỉ việc trả chỗ mới chờ ghi xong. Đếm riêng với enforce, gồm cả bộ đếm ghi DB bị treo (`inflightLimiter.js:58`), vì dùng chung sẽ ăn vào suất của enforce. Mặc định 32 để không chặn client chạy nhiều agent song song, cho phép cấu hình; khi vượt trả 429 cho phép thử lại, khác với lỗi hết hạn mức. Key không có hạn mức không đi qua bước này. Đây là thao tác trên `Map`, không thêm SQL, và chỉ đúng trong một tiến trình. Test nhiều request song song khi key sát ngưỡng: số request vượt hạn mức không quá số chỗ đã cấu hình.
- **Stream đứt hoặc stall (R3):** nhánh stall và nhánh lỗi ở `open-sse/utils/streamHandler.js:167-201,246-252` chỉ đóng stream, không chốt usage. Client có thể ngừng đọc tới khi stall rồi đọc tiếp phần đã đệm. Probe: nhận 920 KB mà ghi 0 dòng. Gọi chốt usage ở cả hai nhánh này.
- **Hủy stream cùng định dạng (R3, 1b):** ở chế độ passthrough, `totalContentLength` chỉ cộng delta kiểu OpenAI (`stream.js:293-303`), bỏ qua Claude, Gemini và Responses. Probe: client Claude nhận 31 KB rồi hủy chỉ bị ghi 1 token output. Đếm output cho cả bốn định dạng.
- **Hủy sau khi provider đã từ chối (R1, 1b):** chốt hiện có đặt `fetchStarted` trước khi dispatch (`chatCore.js:482`) và không phân biệt provider đã từ chối. Probe: provider trả 503, client hủy lúc chờ thử lại thì bị ghi 100.018 token input.
- **Hủy khi `stream:false` (1b):** `recordStage2ClientCancelUsage` luôn ghi output bằng 0 (`chatCore/requestDetail.js:261`), còn `chatCore/sseToJsonHandler.js:352` và `chatCore/nonStreamingHandler.js:268` đọc bằng `.text()` nên mất phần đã nhận khi client hủy. Khi provider trả SSE, đọc từng chunk và giữ nội dung lẫn usage đã nhận để ghi đúng R3.
- **Bỏ sót usage của `response.incomplete`.** Khi output chạm trần `max_output_tokens`, stream Responses kết thúc bằng event này, nhưng `usageTracking.js:276`, `open-sse/transformer/streamToJsonConverter.js:32` và tập event kết thúc ở `open-sse/utils/responsesStreamHelpers.js:6-11` đều bỏ qua. Probe: usage thật 5.000/30.000 chỉ ghi khoảng 2.015/2, hoặc 0 dòng nếu toàn bộ là reasoning ẩn. Sau khi sửa, gateway thôi chèn `response.failed` giả sau event này. Test có và không có chữ hiển thị.
- **Gộp nhầm dòng usage giống nhau:** gán `usageCallId` do server sinh cho mọi dòng usage chat của request thường. Hiện request thường chống trùng theo timestamp và bộ giá trị; usage ước tính của các request giống nhau thì trùng hoàn toàn. Probe: 5 lượt hủy cùng mili giây chỉ còn 1 dòng, còn khi có `usageCallId` thì đủ 5 dòng. Mỗi attempt chỉ có một ID, mọi đường ghi của attempt đó dùng chung để không đếm đôi. Không nhận giá trị này từ header của client. Đo chi phí INSERT vì index `idx_uh_call_id` sẽ có thêm dòng.
- **Mất cờ ước tính:** ghi cờ ước tính vào `meta` của dòng usage, vì `normalizeUsage` và `canonicalizeUsage` đều bỏ trường `estimated` (`usageTracking.js:118-147,204-217`). Đo độ lệch giữa số ước tính và usage thật với tiếng Anh, tiếng Việt, reasoning ẩn và lượt gọi tool, rồi chọn hệ số không thấp hơn thực tế một cách có hệ thống. Nếu client hủy ngay sau `finish_reason` để né reasoning ẩn làm lệch nhiều, mở việc riêng để đọc nốt chunk usage; code hiện hủy upstream sau 500 ms (`streamHandler.js:72-75`) nên chưa làm được ngay.
- **Endpoint không ghi usage:** TTS, STT, video, search, fetch và nhánh TTS của Gemini native (`src/app/api/v1beta/models/[...path]/route.js:91-93`) kiểm hạn mức nhưng không ghi usage, nên không làm hạn mức tăng. Ghi rõ giới hạn này trong tài liệu hạn mức key.

**Quy tắc ghi usage cho mỗi attempt, dùng khi làm mục này.** Xét từ trên xuống, dừng ở dòng khớp đầu tiên:

| | Tình huống | Ghi gì |
|---|---|---|
| R1 | Chưa dispatch, hoặc provider trả status lỗi | 0 dòng |
| R2 | Provider đã gửi usage cuối, không phải toàn số 0 | 1 dòng, số thật |
| R3 | Có nội dung, và một trong ba: kết thúc bình thường; client hủy; nội dung đã tới client (stream đã đẩy một phần, hoặc JSON trả 200 kèm nội dung) dù provider gửi event lỗi, đứt kết nối, stall hay đóng mà không có dấu kết thúc | 1 dòng, phần còn thiếu dùng số ước tính |
| R4 | Client chưa nhận nội dung nào, và provider gửi event lỗi, tự đứt kết nối (không phải do client hủy), stall, trả body rỗng, hoặc đóng stream khi mới có role hay `[DONE]`; hoặc gateway tự bỏ attempt chưa kết thúc | 0 dòng |
| R5 | Chưa có nội dung; provider kết thúc bình thường, hoặc client hủy khi đang chờ header hay sau 2xx | 1 dòng; input thật nếu đã nhận, không thì ước tính |

- **Nội dung** là text, thinking hoặc tham số tool.
- **Usage cuối** là `message_delta`, `response.completed`, `response.done`, `response.incomplete`, `usageMetadata` cuối, trường `usage` của JSON không stream, hoặc chunk usage OpenAI đến cùng hay sau `finish_reason`.
- **Kết thúc bình thường** là `finish_reason`, `stop_reason`, `finishReason`, `response.completed`, `response.incomplete`, hoặc JSON hợp lệ đã đọc hết.
- **Input nhận trước usage cuối** (gồm cache đọc và cache ghi, như trong `message_start` hoặc `promptTokenCount`) là số thật. Nếu tổng lớn hơn 0 thì giữ nguyên cả phần chia cache, không so với số ước tính; chỉ ước tính input khi chưa nhận số nào. Lấy số lớn hơn sẽ tính cache hai lần: `message_start` báo 5 input và 100.000 cache đọc thì bị ghi khoảng 200.000 token, chi phí gấp khoảng 10 lần.
- **Output nhận trước usage cuối** chỉ là số giữ chỗ: lấy số lớn hơn giữa nó và số ước tính theo nội dung đã nhận.
- Mỗi attempt có tối đa một dòng. Lượt client hủy mang trạng thái `client_cancel`; lượt đứt, lỗi hay stall ở R3 mang trạng thái riêng. Gateway tự bỏ attempt gồm `combo_discard` và panel fusion bị hủy bằng `FUSION_PANEL_CANCELLED` (`open-sse/services/combo.js:594,871`); attempt đã kết thúc trước khi bị bỏ thì giữ kết quả R2, R3 hoặc R5.

**Cần chủ dự án chốt khi làm:** có áp R1, R3 (đứt, stall) và R4 cho enforce không, vì enforce hiện cũng có các lỗi này.
