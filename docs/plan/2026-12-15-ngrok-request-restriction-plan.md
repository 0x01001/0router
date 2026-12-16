---
title: 0router — Hạn chế và siết chặt request từ *.ngrok-free.dev
status: pending
created: 2026-12-15
reference: V-Bridge Desktop — chọn URL 9Router khi khởi động (Mục 3: Chống sử dụng ngoài app)
---

# Plan: Hạn chế request từ `*.ngrok-free.dev` trên `0router`

## 1. Context & Mục tiêu

Khi `0router` được mở ra public Internet thông qua tunnel ngrok (`*.ngrok-free.dev`) cho cả **V-Bridge Desktop** lẫn **Cloudflare Worker (`NINEROUTER_SUMMARY_URL`)**, toàn bộ bề mặt HTTP của `0router` (dashboard, các route `/api/*`, toàn bộ `/v1/*`, `/v1beta/*`, `/codex/*`, `/responses`, và nhánh `mimo-login` proxy) đều có thể bị chạm tới nếu không khóa theo nguồn ingress. Ngoài ra, nếu API key nhúng trong bản desktop bị trích xuất, kẻ lạm dụng có thể tận dụng key đó với coding agent / chat app ngoài để gọi các model đắt tiền, bật `tools`, gửi ảnh/file multimodal hoặc đẩy body khổng lồ qua tunnel.

**Nguyên tắc phạm vi bất biến (chỉ áp dụng cho `*.ngrok-free.dev`, tuyệt đối không ảnh hưởng `http://localhost:20128/v1`):**
- Mọi kiểm tra chặn route, bắt buộc API key, giới hạn kích thước body và siết payload **chỉ kích hoạt khi request khớp `*.ngrok-free.dev`** (hoặc mang `x-9r-ingress-token` do chính tunnel ngrok gắn ở biên nếu cấu hình).
- Nếu request **không** khớp `*.ngrok-free.dev` (đặc biệt là `http://localhost:20128/v1`, `http://127.0.0.1:20128/v1`, `http://[::1]:20128/v1`, kể cả các local tool / local proxy nội bộ gọi tới `localhost:20128`): thoát sớm ngay lập tức (`bypass`), **không** đọc/chặn `request.body`, **không** khóa route/model/tools/multimodal, **không** thay đổi hành vi auth hiện tại.
- **Không** dùng chế độ "chặn toàn bộ mọi proxied request" để tránh vô tình ảnh hưởng tới local proxy hoặc tunnel nội bộ khác gọi vào `http://localhost:20128/v1`.

**Giới hạn đã biết (kế thừa từ `plan.md` mục 3):**
- Trên public Internet, nếu hai client cùng đi tới `*.ngrok-free.dev` và gửi payload hợp lệ giống nhau bằng cùng bearer API key, server không thể phân biệt tuyệt đối đâu là binary desktop chính chủ.
- Trọng tâm triển khai là **khóa bề mặt & giảm giá trị lạm dụng với cấu hình tối giản** (chỉ giữ 2 ngưỡng kích thước thực sự cần thiết: `MAX_BODY_BYTES` và `MAX_EMBED_INPUTS`, không thêm các ngưỡng dễ gây chặn nhầm hoặc trùng lặp như `MAX_MESSAGES`, `MAX_TOTAL_CHARS`, `MAX_TOKENS`, `IP_RPM`/`KEY_RPM`), đồng thời:
  - **Không ảnh hưởng** endpoint local `http://localhost:20128/v1` (và `127.0.0.1` / `[::1]`).
  - **Không làm gián đoạn SSE streaming** trên `POST /v1/chat/completions`.
  - **Không làm hỏng client đang lưu hành** nhờ chế độ triển khai theo giai đoạn (`off` → `log` → `enforce`).

---

## 2. Kiến trúc phòng thủ theo tầng

| Tầng | Phạm vi | Biện pháp triển khai | Giới hạn & lưu ý vận hành |
|---|---|---|---|
| **Tầng 0: Ngrok Edge (tùy chọn)** | Tunnel `*.ngrok-free.dev` | - Dùng **ngrok Traffic Policy** (nếu gói hỗ trợ) để chặn sớm route ngoài `/v1/chat/completions` và `/v1/embeddings`, và **ghi đè header biên** (`x-9r-ingress-token: <secret>`) chống giả mạo từ client.<br>- **Không** chạy ngrok với `--host-header=rewrite` làm mất host gốc nếu không bật ingress token. | Ngrok free tier có giới hạn rule/băng thông. Không dùng subdomain ngrok cấp lại được làm fallback vĩnh viễn. |
| **Tầng 1: HTTP Ingress Wrapper** | `custom-server.js` | - Chuẩn hóa & chốt `x-9r-forwarded-host` (chỉ tin `x-forwarded-host` khi TCP socket là loopback proxy và có `viaProxy`) và xóa header giả mạo client gửi trực tiếp.<br>- Xác thực `x-9r-ingress-token` (nếu cấu hình) và đóng dấu nội bộ không thể giả mạo từ client. | Production chạy qua `custom-server.js` (`npm start`). Với `next dev` (không nạp `custom-server.js`), vẫn khớp `Host`/`X-Forwarded-Host` theo `*.ngrok-free.dev`. |
| **Tầng 2: Edge Middleware** | `src/proxy.js`, `src/dashboardGuard.js` | - Đặt cổng kiểm tra **ngay đầu `src/proxy.js`** (trước cả nhánh `mimo-login` và `dashboardProxy`).<br>- Khi request khớp `*.ngrok-free.dev`:<br>&nbsp;&nbsp;1. Chỉ cho phép đúng **`POST /v1/chat/completions`** và **`POST /v1/embeddings`** (`RESTRICTED_INGRESS_ALLOW_EMBEDDINGS=true` mặc định vì Worker `NINEROUTER_SUMMARY_URL` dùng chung tunnel; `OPTIONS` chỉ khi bật CORS); trả `403`/`404` cho toàn bộ dashboard (`/`, `/login`, `/dashboard/*`), `/api/*`, `/v1/messages`, `/v1/responses`, `/v1/models`, `/v1/images/*`, `/v1/audio/*`, `/v1/videos/*`, `/v1/search`, `/v1/web/fetch`, `/v1beta/*`, `/codex/*`, `/responses`, `/systemone`, `/v1/v1/*`.<br>&nbsp;&nbsp;2. **Luôn bắt buộc API key hợp lệ** (không bypass theo `isLocalRequest`, kể cả khi `requireApiKey=false`). | Chạy trước `next.config.mjs` rewrites nên chặn được cả đường đi tắt `/api/v1/*`, `/v1/v1/*`, `/codex/*`, `/responses`, `/systemone`. |
| **Tầng 3: Payload & Model Guard** | `src/lib/security/restrictedIngress.js` (mới), `src/app/api/v1/chat/completions/route.js`, `src/sse/handlers/chat.js`, `src/app/api/v1/embeddings/route.js`, `src/sse/handlers/embeddings.js` | - **Giới hạn kích thước body trước khi `JSON.parse`**: mặc định **`768 KiB`** (`RESTRICTED_INGRESS_MAX_BODY_BYTES=786432`), cắt stream ngay và trả `413` (chặn DoS bộ nhớ dù `next.config.mjs` đặt `proxyClientMaxBodySize = "128mb"`).<br>- **Khóa tập model/combo & tách quyền theo key**: bắt buộc key `restricted` (`enforceKeyAccess` + `checkKeyLimits` per-key) để tách biệt key Desktop với key Worker Summary và key Public Site Chat; kèm allowlist model/combo tùy chọn ở tầng ingress.<br>- **Siết cấu trúc payload**:<br>&nbsp;&nbsp;• `/v1/chat/completions`: từ chối `tools`, `tool_choice`, `functions`, `function_call`, `parallel_tool_calls`, `modalities`, `audio`, `web_search_options`, `prediction`, `store`, `n > 1`; **chỉ chấp nhận `messages[].content` là `string` thuần** (từ chối toàn bộ array content blocks / multimodal và data URI base64 dài); cho phép `response_format` (`json_object` của Summary).<br>&nbsp;&nbsp;• `/v1/embeddings`: chỉ chấp nhận `input` là `string` hoặc `string[]` với tối đa **`64`** phần tử (`RESTRICTED_INGRESS_MAX_EMBED_INPUTS=64`). | Chỉ kích hoạt trên request khớp `*.ngrok-free.dev`. Không buffer SSE response stream. |
| **Tầng 4: Giám sát & Redaction** | `src/sse/utils/logger.js`, `src/lib/db/repos/requestDetailsRepo.js` | - Log tổng hợp theo nhóm quyết định (`allowed` / `blocked_route` / `blocked_auth` / `blocked_body_size` / `blocked_payload` / `blocked_model` / `unrestricted_key_denied`), model, byte, status, masked keyId.<br>- Redact triệt để mọi header bí mật mới trong `requestDetailsRepo.js`. | Tuyệt đối **không** log prompt, nội dung `messages`, API key thô, token bí mật hay URL đầy đủ có query key. |

---

## 2.5. Đối chiếu thực tế với mã nguồn `vnext-translate`

Rà soát toàn bộ caller gọi 9Router trong `D:\project\tool\vnext-translate` (cả Desktop lẫn Cloudflare Worker `NINEROUTER_SUMMARY_URL` đều đi qua `*.ngrok-free.dev`):

| Luồng gọi 9Router | File nguồn (`vnext-translate`) | Route & kiểu payload | Kích thước body tối đa | Ghi chú |
|---|---|---|---|---|
| **Desktop — Live Record** | `src-tauri/src/commands/ninerouter_translation.rs:317-318, 1024-1039, 1495-1516` | `POST /v1/chat/completions` (`stream: true`, `content: string`, header `X-9Router-Token-Saver: off`) | ~101–128 KiB (32 KiB source + 16 KiB context + 16 KiB filler + 2×16 KiB prev + prompt) | 2 messages; fallback `output_truncated` dùng `max_tokens` tới `8192` |
| **Desktop — Speaker Retranslation** | `src-tauri/src/commands/ninerouter_translation.rs:671-714` | `POST /v1/chat/completions` (`stream: false`, `content: string`, `NINEROUTER_SUMMARY_MODEL`) | ~50–64 KiB | 2 messages; `max_tokens` tới `8192` |
| **Desktop — Quick Translate** | `src-tauri/src/quick_translate.rs:13, 93-99`; tham chiếu `server/src/desktop_proxy.rs:10` | `POST /v1/chat/completions` (`stream: true`, `content: string`) | 150 KB source + JSON escape ≈ ~200–300 KiB (`desktop_proxy.rs` đặt trần **`768 KiB`**) | 2 messages; `max_tokens` tới `65536` |
| **Worker — Meeting AI Summary** | `server/src/record_ai.rs:246-274, 935-944`; `server/wrangler.toml:23-25` | `POST /v1/chat/completions` (`stream: true`, `content: string`, **`response_format: {"type":"json_object"}`**) | `input_budget ≈ 236 KB` + JSON escape ≈ ~350–512 KiB | 2 messages; `max_tokens = 60000` |
| **Worker — Project AI Chat** | `server/src/project_chat.rs:36, 133-135, 238-281`; `server/wrangler.toml:27-29` | `POST /v1/chat/completions` (`stream: true`, `content: string`) | `input_budget ≈ 119 KB` + JSON escape ≈ ~160–200 KiB | Tối đa 14 messages; `max_tokens = 8000` |
| **Worker — Public Site Chat** | `server/src/public_chat.rs:26-34, 78-98, 156-160` | `POST /v1/chat/completions` (`stream: true`, `content: string`, key riêng `NINEROUTER_PUBLIC_API_KEY`) | ~22–28 KiB | Tối đa 41 messages; `max_tokens = 1000` |
| **Worker — Qdrant Embeddings** | `server/src/embedding.rs:12, 49-58, 88-98`; `server/src/search_index.rs:24-28` | **`POST /v1/embeddings`** (`input: string[<=64]`, model `model-embedding`) | Thực tế ~96 KiB/part (`PART_CHUNKS=16`), trần 64 chunks ≈ ~384 KiB | `MAX_BATCH = 64` |

**Lý do chỉ giữ 2 ngưỡng kích thước (`MAX_BODY_BYTES=786432` và `MAX_EMBED_INPUTS=64`):**
- Bỏ `MAX_TOTAL_CHARS`: `768 KiB` UTF-8 đã chặn cứng tổng số ký tự (1 ký tự ≥ 1 byte), không cần tham số trùng lặp.
- Bỏ `MAX_TOKENS`: Quick Translate (`65536`) và Summary (`60000`) vốn đã ở mức trần của đa số model upstream → kiểm soát chi phí bằng hạn mức token/USD per-key (`checkKeyLimits`) hiệu quả hơn.
- Bỏ `MAX_MESSAGES`: Public Site Chat cần tới 41 messages nên giới hạn số lượng ít giá trị bằng việc cấm `tools`/multimodal/`content` dạng array và khóa model.
- Bỏ `IP_RPM` / `KEY_RPM`: tránh nguy cơ tự chặn `429` khi nhiều người họp đồng thời sau 1 NAT văn phòng và dùng chung 1 `NINEROUTER_API_KEY`; kiểm soát lạm dụng bằng per-key quota trên dashboard `0router` (có thể bổ sung rate limit ở biên ngrok/Cloudflare sau nếu cần).

**Ma trận phân quyền bắt buộc bằng 3 API key `restricted` trên `0router`** (qua `enforceKeyAccess` + `RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY=true`):
- **Key Desktop (`NINEROUTER_API_KEY`)**: `restricted: true`, `allow` chỉ gồm các model/combo dịch (`translate`, `translate-fallback`, và `NINEROUTER_SUMMARY_MODEL` cho speaker retranslation) — **không** cấp `model-embedding` và `ai-chat` (nên dù bị trích xuất từ binary vẫn bị `403` trên `/v1/embeddings` và `ai-chat`).
- **Key Worker (`NINEROUTER_SUMMARY_API_KEY`)**: `restricted: true`, `allow` gồm `ai-summary`, `ai-chat`, `model-embedding` (thêm `translate`/`translate-fallback` nếu vẫn giữ deprecated `/v1/desktop/translate`).
- **Key Public Site Chat (`NINEROUTER_PUBLIC_API_KEY`)**: `restricted: true`, `allow` chỉ gồm `ai-chat` kèm hạn mức sử dụng riêng.

---

## 3. Chi tiết thay đổi đề xuất

### 3.1. Module chính sách dùng chung — `src/lib/security/restrictedIngress.js` (mới)

Tập trung toàn bộ logic nhận diện domain/ingress, parse cấu hình env, kiểm tra route, đọc body có trần byte và kiểm tra cấu trúc payload vào một module độc lập, dễ unit test.

- [ ] **Chuẩn hóa & nhận diện chặt theo `*.ngrok-free.dev` (`isRestrictedIngressRequest(request)`)**:
  - Đọc danh sách hậu tố/domain từ env `RESTRICTED_INGRESS_DOMAINS` (mặc định chỉ có: `.ngrok-free.dev`).
  - Helper `normalizeHost(raw)`: lowercase, trim, bỏ port (`:443` / `:20128`), bỏ dấu chấm FQDN ở cuối (`abc.ngrok-free.dev.` → `abc.ngrok-free.dev`), xử lý ngoặc IPv6.
  - Quy tắc khớp:
    - Entry bắt đầu bằng `.` (mặc định `.ngrok-free.dev`): chỉ khớp subdomain thực sự (`host.endsWith(".ngrok-free.dev") && host.length > ".ngrok-free.dev".length`), tuyệt đối **không** khớp `localhost`, `127.0.0.1`, `::1`, hay chuỗi lừa như `evil-ngrok-free.dev`.
    - Entry không bắt đầu bằng `.`: khớp chính xác hostname.
  - Nguồn kiểm tra (vừa bắt chặt `*.ngrok-free.dev`, vừa bảo toàn tuyệt đối `http://localhost:20128/v1`):
    1. Kiểm tra `Host` header so với `RESTRICTED_INGRESS_DOMAINS`.
    2. Kiểm tra `x-9r-forwarded-host` (do `custom-server.js` đóng dấu từ `x-forwarded-host` khi qua loopback proxy; hoặc `x-forwarded-host` khi chạy `next dev`) — bắt được cả trường hợp `ngrok http --host-header=rewrite` đổi `Host` thành `localhost:20128`.
    3. Tùy chọn: nếu cấu hình `RESTRICTED_INGRESS_TOKEN` trên ngrok Traffic Policy, kiểm tra cờ nội bộ `x-9r-restricted-ingress === "1"` kèm `hasTrustedPeerHeaders(request)`.
  - **Bảo đảm không ảnh hưởng `http://localhost:20128/v1`**: request tới `localhost:20128` / `127.0.0.1:20128` / `[::1]:20128` (kể cả qua local proxy nội bộ không mang `*.ngrok-free.dev`) luôn trả `false` ngay lập tức.
- [ ] **Chế độ vận hành (`RESTRICTED_INGRESS_MODE`)**:
  - `off`: tắt hoàn toàn.
  - `log`: đánh giá đầy đủ tất cả rule và ghi log `[INGRESS][SHADOW]` khi một request *sẽ bị chặn*, nhưng **vẫn cho đi qua** (dùng để kiểm thử staging / theo dõi trước khi bật chặn thật).
  - `enforce` (mặc định): thực thi chặn thật với mã HTTP chuẩn OpenAI-compatible (`400`/`401`/`403`/`404`/`413`).
- [ ] **Allowlist route (`isAllowedRestrictedRoute(method, pathname)`)**:
  - Mặc định cho phép đúng 2 route:
    - `POST /v1/chat/completions` (exact match, không chấp nhận `/v1/chat/completions/...` hay `/v1/v1/chat/completions`).
    - `POST /v1/embeddings` (exact match, bật mặc định qua `RESTRICTED_INGRESS_ALLOW_EMBEDDINGS=true`; có thể đổi `false` nếu sau này tách Worker sang domain riêng).
    - `OPTIONS` trên các route cho phép chỉ khi `RESTRICTED_INGRESS_ALLOW_CORS=true` (mặc định `false`).
  - Mọi path khác (dashboard, `/api/*`, `/v1/messages`, `/v1/responses`, `/v1/models`, `/v1/images/*`, `/v1/audio/*`, `/v1/videos/*`, `/v1/search`, `/v1/web/fetch`, `/v1beta/*`, `/codex/*`, `/responses`, `/systemone`, `/fe/*`, `/pass*`, `/__mimo_login/*`) → từ chối `403` (JSON OpenAI-compatible cho API) hoặc `404` (cho trang HTML/dashboard).
- [ ] **Đọc body có trần kích thước (`readJsonBodyWithLimit(request, maxBytes)`)**:
  - Kiểm tra sớm `Content-Length` (nếu hợp lệ và `> maxBytes` → trả `413 Payload Too Large` ngay không đọc body).
  - Đọc `request.body.getReader()` theo từng chunk và cộng dồn số byte thực tế (phòng `Transfer-Encoding: chunked` hoặc `Content-Length` gian lận); vượt `maxBytes` lập tức `reader.cancel()` và trả `413`.
  - Sau đó `JSON.parse` UTF-8; JSON lỗi trả `400 Invalid JSON body`.
  - Trần mặc định: **`RESTRICTED_INGRESS_MAX_BODY_BYTES=786432` (768 KiB)**.
- [ ] **Kiểm tra cấu trúc payload chat (`validateRestrictedChatPayload(body)`)**:
  - Yêu cầu `body` là plain object và `Array.isArray(body.messages) && body.messages.length >= 1`.
  - Cấm hoàn toàn các trường ngoài dịch/chat văn bản thuần: `tools`, `tool_choice`, `functions`, `function_call`, `parallel_tool_calls`, `modalities`, `audio`, `web_search_options`, `prediction`, `store`; từ chối `body.n !== undefined && body.n !== 1`.
  - Cho phép `response_format` hợp lệ (phục vụ `{"type":"json_object"}` của Summary) và các trường chuẩn (`model`, `messages`, `stream`, `temperature`, `max_tokens`, `max_completion_tokens`, ...).
  - Quét **toàn bộ** `body.messages`:
    - Chỉ chấp nhận `role` thuộc `{"system", "developer", "user", "assistant"}` (từ chối `tool`, `function`).
    - Từ chối nếu message có `tool_calls`, `function_call`, `tool_call_id`, `images`, `attachments`, `experimental_attachments`, `image_url`, `image`, `audio_url`, `audio`.
    - **Chỉ chấp nhận `typeof message.content === "string"`** (từ chối mọi `Array` content blocks như `image_url`, `input_image`, `input_audio`, `file`, `document`, `tool_use`, `tool_result`, và `null`/object lạ).
    - Chặn data URI base64 dung lượng lớn trong chuỗi (`/data:(?:image|audio|video|application\/pdf)[^,\s]{0,64};base64,[A-Za-z0-9+/=\s]{256,}/i`) — không chặn nhầm chuỗi kỹ thuật ngắn như `data:image/png`.
- [ ] **Kiểm tra cấu trúc payload embeddings (`validateRestrictedEmbeddingsPayload(body, config)`)**:
  - Yêu cầu `body` là plain object, có `model` là chuỗi không rỗng.
  - `body.input` phải là `string` không rỗng hoặc `Array<string>` với `1 <= body.input.length <= RESTRICTED_INGRESS_MAX_EMBED_INPUTS` (mặc định **`64`**), mọi phần tử là `string`, không chứa data URI base64 dài.
- [ ] **Khóa tập model/combo ở tầng ingress (`RESTRICTED_INGRESS_ALLOWED_MODELS`, tùy chọn)**:
  - Nếu env `RESTRICTED_INGRESS_ALLOWED_MODELS` được khai báo, kiểm tra `model` gửi lên (case-insensitive, sau `stripModelContextMarker`) phải nằm trong danh sách — song song với `enforceKeyAccess` per-key trong DB.
  - Mặc định `RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY=true`: từ chối `403` mọi API key chưa bật chế độ `restricted` trong dashboard `0router`.

---

### 3.2. Chuẩn hóa & chống giả mạo header ở `custom-server.js`

Hiện tại [`custom-server.js`](file:///D:/project/tool/0router/custom-server.js#L52-L74) chỉ lấy `x-forwarded-for`/`x-real-ip` để đóng dấu `x-9r-real-ip`, `x-9r-via-proxy`, `x-9r-peer-token`.

- [ ] Mở rộng `wrapped(req, res)` trong `custom-server.js`:
  - Xóa sớm các header nội bộ do client có thể tự gửi: `x-9r-forwarded-host`, `x-9r-restricted-ingress`.
  - Khi `isLoopbackProxy && viaProxy`: đọc `x-forwarded-host` (phần tử đầu tiên nếu có nhiều dấu phẩy), trim và gán vào `req.headers["x-9r-forwarded-host"]`.
  - Nếu `process.env.RESTRICTED_INGRESS_TOKEN` được cấu hình: so sánh `req.headers["x-9r-ingress-token"]` bằng `crypto.timingSafeEqual`; nếu khớp, đặt `req.headers["x-9r-restricted-ingress"] = "1"`. Luôn `delete req.headers["x-9r-ingress-token"]` sau khi kiểm tra.
  - Giữ nguyên hoàn toàn hành vi cho kết nối local trực tiếp (`isLoopbackProxy && !viaProxy`).

---

### 3.3. Khóa bề mặt route & bắt buộc auth tại `src/proxy.js` và `src/dashboardGuard.js`

Hiện tại [`src/proxy.js`](file:///D:/project/tool/0router/src/proxy.js#L13-L69) chạy nhánh `mimo-login` trước rồi mới gọi `dashboardProxy(request)` ([`src/dashboardGuard.js`](file:///D:/project/tool/0router/src/dashboardGuard.js#L211-L288)).

- [ ] **Trong `src/proxy.js`**:
  - Gọi `enforceRestrictedIngressProxy(request)` ngay đầu hàm `proxy(request)` (trước dòng 22 — trước cả `9r_mimo_login` check).
  - Nếu request khớp `*.ngrok-free.dev`:
    1. Kiểm tra `isAllowedRestrictedRoute(request.method, pathname)`:
       - Ở chế độ `log`: ghi log `[INGRESS][SHADOW] blocked_route` và cho đi tiếp flow cũ.
       - Ở chế độ `enforce`: trả ngay `403` (JSON OpenAI-compatible cho API) hoặc `404` (cho dashboard/HTML) — không redirect `/login`, không lộ thông tin dashboard.
    2. Nếu `request.method === "OPTIONS"` và `ALLOW_CORS=true`: trả preflight response.
    3. Bắt buộc xác thực API key (`extractApiKey` + `validateApiKey`, **không** cho phép `isLocalRequest` hay `x-9r-cli-token` bypass): thiếu/sai key → trả `401` (`x-should-retry: false`).
    4. Cho đi tiếp tới route handler (`NextResponse.next()`).
- [ ] **Trong `src/dashboardGuard.js`**:
  - Giữ nguyên toàn bộ hành vi local và non-restricted hiện tại; chỉ đảm bảo trong `isLocalRequest(request)` nếu request khớp restricted ingress (`*.ngrok-free.dev` / `x-9r-restricted-ingress === "1"`) thì luôn trả `false` (phòng trường hợp chạy `next dev` không có `custom-server.js`).

---

### 3.4. Siết kích thước body, payload & model tại `chat/completions` và `embeddings`

Hiện tại [`src/app/api/v1/chat/completions/route.js`](file:///D:/project/tool/0router/src/app/api/v1/chat/completions/route.js#L29-L34) gọi thẳng `handleChat(request)` ([`src/sse/handlers/chat.js`](file:///D:/project/tool/0router/src/sse/handlers/chat.js#L40-L108)), và [`src/app/api/v1/embeddings/route.js`](file:///D:/project/tool/0router/src/app/api/v1/embeddings/route.js#L19-L21) gọi thẳng `handleEmbeddings(request)` ([`src/sse/handlers/embeddings.js`](file:///D:/project/tool/0router/src/sse/handlers/embeddings.js#L34-L83)).

- [ ] **Trong `src/app/api/v1/chat/completions/route.js` & `src/sse/handlers/chat.js`**:
  - Nếu `isRestrictedIngressRequest(request)`:
    1. Đọc body bằng `readJsonBodyWithLimit(request, maxBodyBytes)` (`768 KiB`) trước `JSON.parse` (trả `413` ở chế độ `enforce`).
    2. Gọi `validateRestrictedChatPayload(body)` kiểm tra `messages` dạng `string` thuần, cấm `tools`/multimodal/`n > 1`.
    3. Nếu chế độ `enforce` và vi phạm → log và trả `400`/`413` dạng `errorResponse(...)`; nếu `log` → ghi `[INGRESS][SHADOW]` và tiếp tục.
    4. Truyền `{ preParsedBody: body, restrictedIngress: true }` vào `handleChat(request, null, options)` để không đọc lại body stream lần 2.
  - Nếu **không** phải restricted ingress (`http://localhost:20128/v1`, ...): giữ nguyên 100% luồng cũ `return await handleChat(request)`.
  - Trong `handleChat(request, clientRawRequest = null, options = null)`: dùng `options.preParsedBody` nếu có; khi `options?.restrictedIngress === true` thì bắt buộc API key hợp lệ (kể cả khi `settings.requireApiKey === false`), kiểm tra `keyAccess?.restricted === true` (khi `REQUIRE_RESTRICTED_KEY=true`), kiểm tra `ALLOWED_MODELS` (nếu cấu hình), rồi đi qua `enforceKeyAccess` và giữ nguyên SSE stream từ `handleChatCore`.
- [ ] **Trong `src/app/api/v1/embeddings/route.js` & `src/sse/handlers/embeddings.js`**:
  - Áp dụng đúng cùng pattern: khi `isRestrictedIngressRequest(request)` thì dùng `readJsonBodyWithLimit` (`768 KiB`) + `validateRestrictedEmbeddingsPayload` (`<= 64` inputs) và truyền `{ preParsedBody: body, restrictedIngress: true }` vào `handleEmbeddings(request, options)`.
  - Khi không phải restricted ingress: giữ nguyên 100% luồng cũ `return await handleEmbeddings(request)`.
  - Trong `handleEmbeddings`: bắt buộc API key hợp lệ, bắt buộc `keyAccess?.restricted === true`, kiểm tra `ALLOWED_MODELS` (nếu có) rồi tới `enforceKeyAccess(keyAccess, modelStr)` (nhờ đó key Desktop không có `model-embedding` luôn bị `403`).

---

### 3.5. Giám sát & Redaction an toàn

- [ ] **`src/lib/db/repos/requestDetailsRepo.js` (`sanitizeHeaders`, dòng 48-56)**:
  - Bổ sung vào `sensitiveKeys` các mẫu header mới (`"secret"`, `"x-9r-ingress"`) để không bao giờ lưu thông tin ingress vào SQLite `requestDetails` hoặc đẩy lên cloud sync.
- [ ] **Logging có cấu trúc trong `src/lib/security/restrictedIngress.js`**:
  - Dùng `src/sse/utils/logger.js` với tag `[INGRESS]`.
  - Chỉ ghi metadata: `mode`, `action`, `reason` (`route_denied`, `auth_failed`, `body_too_large`, `tools_forbidden`, `multimodal_forbidden`, `invalid_payload`, `embed_batch_too_large`, `model_not_allowed`, `unrestricted_key_denied`), `method`, `pathname` (không kèm query), `host`, `bytes`, `model`, `maskedKey`.
  - Tuyệt đối không ghi `messages`, prompt, response text, raw API key hay cookie.

### 3.6. Ngoài phạm vi đợt này (có thể bổ sung sau nếu cần)
- Rate limiting theo IP/key trong `0router` (tránh tự `429` cho NAT văn phòng; nếu cần có thể cấu hình ở ngrok Traffic Policy / Cloudflare Edge sau khi có số liệu thực tế).
- Lớp friction HMAC ký request từ client desktop (cần thay đổi cả bản build desktop).

---

## 4. Cấu hình biến môi trường (`.env.example`)

Bổ sung mục cấu hình tối giản vào [`.env.example`](file:///D:/project/tool/0router/.env.example):

```env
# Restricted public ingress policy (scoped strictly to *.ngrok-free.dev; never affects http://localhost:20128/v1)
# Mode: off | log | enforce (recommend starting with "log" on staging, then "enforce")
# RESTRICTED_INGRESS_MODE=enforce
# Comma-separated hostnames or leading-dot suffixes to restrict (default: .ngrok-free.dev only)
# RESTRICTED_INGRESS_DOMAINS=.ngrok-free.dev
# Optional: shared secret injected/overwritten by ngrok Traffic Policy (x-9r-ingress-token)
# RESTRICTED_INGRESS_TOKEN=
# Optional: allowlist of models/combos permitted through restricted ingress (comma-separated)
# RESTRICTED_INGRESS_ALLOWED_MODELS=
# Require API keys used via restricted ingress to have per-key "restricted" access enabled
# RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY=true
# Allow CORS OPTIONS preflight on allowed routes (false for desktop Rust reqwest & Cloudflare Worker)
# RESTRICTED_INGRESS_ALLOW_CORS=false
# Allow POST /v1/embeddings (default true: Worker NINEROUTER_SUMMARY_URL shares *.ngrok-free.dev for Qdrant; set false if desktop-only)
# RESTRICTED_INGRESS_ALLOW_EMBEDDINGS=true

# Size & batch caps calibrated against vnext-translate
# 768 KiB matches desktop_proxy.rs MAX_TRANSLATE_BODY (covers Quick Translate 150 KB, Record ~101 KB, Summary ~236 KB + JSON escaping, Embeddings batch <= 64)
# RESTRICTED_INGRESS_MAX_BODY_BYTES=786432
# Matches embedding.rs MAX_BATCH = 64
# RESTRICTED_INGRESS_MAX_EMBED_INPUTS=64
```

---

## 5. File chính sẽ tạo / sửa & phần giữ nguyên

**Tạo mới:**
- `src/lib/security/restrictedIngress.js` — cấu hình env, nhận diện `*.ngrok-free.dev`, route allowlist, đọc body giới hạn byte, validator payload chat & embeddings, structured logger.
- `tests/unit/restricted-ingress.test.js` — unit & integration tests cho tất cả tầng.

**Chỉnh sửa:**
- `custom-server.js` — chuẩn hóa `x-9r-forwarded-host`, xác thực và strip `x-9r-ingress-token`, đóng dấu `x-9r-restricted-ingress`, dọn header giả mạo.
- `src/proxy.js` — chạy cổng chặn restricted ingress ngay đầu `proxy(request)` trước `mimo-login` và `dashboardProxy`.
- `src/dashboardGuard.js` — đảm bảo `isLocalRequest` trả `false` khi request thuộc restricted ingress (kể cả trong `next dev`).
- `src/app/api/v1/chat/completions/route.js` — kiểm tra kích thước body, payload chat cho restricted ingress và truyền `preParsedBody`.
- `src/sse/handlers/chat.js` — hỗ trợ `options.preParsedBody`, bắt buộc API key + `REQUIRE_RESTRICTED_KEY` + `ALLOWED_MODELS` khi `options.restrictedIngress === true`.
- `src/app/api/v1/embeddings/route.js` — kiểm tra kích thước body, payload embeddings cho restricted ingress và truyền `preParsedBody`.
- `src/sse/handlers/embeddings.js` — hỗ trợ `options.preParsedBody`, bắt buộc API key + `REQUIRE_RESTRICTED_KEY` + `ALLOWED_MODELS` khi `options.restrictedIngress === true`.
- `src/lib/db/repos/requestDetailsRepo.js` — mở rộng `sanitizeHeaders` cho các header bí mật mới.
- `.env.example` — tài liệu hóa biến môi trường.

**Giữ nguyên (không ảnh hưởng):**
- Toàn bộ hành vi local (`http://localhost:20128/v1`, `127.0.0.1`, `[::1]`).
- Logic streaming SSE trong `open-sse/handlers/chatCore.js`, combo routing & account fallback.
- Cơ chế `enforceKeyAccess` / `checkKeyLimits` hiện có trong `src/sse/services/keyAccess.js`.

---

## 6. Kế hoạch Test (Vitest)

Tạo `tests/unit/restricted-ingress.test.js` (theo mẫu [`tests/unit/dashboard-guard.test.js`](file:///D:/project/tool/0router/tests/unit/dashboard-guard.test.js) và [`tests/unit/custom-server-peer-headers.test.js`](file:///D:/project/tool/0router/tests/unit/custom-server-peer-headers.test.js)):

- [ ] **Nhận diện ingress & chống bypass**:
  - `Host: demo.ngrok-free.dev` (có/không port, chữ hoa, dấu chấm FQDN `demo.ngrok-free.dev.`) → restricted.
  - `Host: localhost:20128` kèm `x-9r-forwarded-host: demo.ngrok-free.dev` + `x-9r-via-proxy: 1` (mô phỏng `--host-header=rewrite`) → vẫn restricted.
  - `Host: evil-ngrok-free.dev` → không match nhầm `.ngrok-free.dev`.
  - Kết nối trực tiếp `localhost:20128` (kể cả qua local proxy nội bộ `Host: localhost:20128` + `X-Forwarded-For: 127.0.0.1`) → **không** bị restricted.
  - Client tự gửi `x-9r-restricted-ingress: 1` hoặc `x-9r-forwarded-host` trực tiếp qua `custom-server.js` → bị strip/ghi đè đúng; `x-9r-ingress-token` hợp lệ → đóng dấu `x-9r-restricted-ingress: 1` và xóa token gốc trước khi tới handler.
- [ ] **Khóa bề mặt route tại `src/proxy.js`**:
  - Trên `demo.ngrok-free.dev`:
    - `POST /v1/chat/completions` & `POST /v1/embeddings` kèm Bearer API key hợp lệ → cho qua (`NextResponse.next()`).
    - Thiếu/sai API key (kể cả khi `requireApiKey=false`) → `401`.
    - `GET /`, `GET /dashboard`, `GET /login`, `GET /api/settings`, `GET /api/keys`, `GET /api/health`, `POST /v1/messages`, `POST /v1/responses`, `GET /v1/models`, `POST /v1/images/generations`, `POST /v1/audio/speech`, `POST /v1/search`, `POST /v1/web/fetch`, `POST /v1beta/models/x`, `POST /codex/x`, `POST /responses`, `POST /v1/v1/chat/completions`, `GET /fe/service/login` (kèm cookie `9r_mimo_login`) → tất cả đều bị chặn (`403`/`404`).
    - `POST /v1/embeddings` bị chặn `403` khi `ALLOW_EMBEDDINGS=false`; `OPTIONS` bị chặn khi `ALLOW_CORS=false`.
  - Trên `http://localhost:20128` (và `127.0.0.1:20128`, `[::1]:20128`):
    - Mọi route (`/v1/chat/completions`, `/v1/messages`, `/v1/responses`, `/v1/models`, `/dashboard`, ...) pass nguyên trạng.
    - Request tới `http://localhost:20128/v1/chat/completions` kèm `tools`, ảnh base64, body > 768 KiB, `n: 2`, model bất kỳ → pass bình thường.
- [ ] **Giới hạn body & kiểm tra payload**:
  - Body vượt `768 KiB` qua `Content-Length` hoặc chunked stream (không có `Content-Length`) → `413` và huỷ đọc stream.
  - Payload chuẩn của `vnext-translate` (Record, Quick Translate 150 KB + `max_tokens: 65536`, Summary có `response_format: { type: "json_object" }`, Public Chat 41 messages, văn bản kỹ thuật chứa chuỗi ngắn `data:image/png`) → pass và truyền `preParsedBody` vào `handleChat`.
  - Chứa `tools`, `tool_choice`, `functions`, `function_call`, `parallel_tool_calls`, `modalities`, `audio`, `web_search_options`, `prediction`, `store`, `n: 2` → `400`.
  - `messages[].content` là `Array` (kể cả `{ type: "text" }` hoặc `image_url`, `input_audio`, `file`), hoặc có `attachments`/`images`, hoặc `role: "tool"`, hoặc data URI base64 dài (`>= 256` chars base64) ở bất kỳ message nào → `400`.
  - `POST /v1/embeddings`: `input` string hoặc `string[]` ≤ 64 → pass; `input.length > 64`, phần tử không phải string, hoặc body > `768 KiB` → `400`/`413`.
- [ ] **Khóa model, phân quyền key, chế độ `log` & redaction**:
  - Key unrestricted gọi qua `*.ngrok-free.dev` khi `REQUIRE_RESTRICTED_KEY=true` → `403`.
  - Key Desktop (chỉ allow model dịch) gọi `POST /v1/embeddings` (`model-embedding`) hoặc `ai-chat` → `403`.
  - Model ngoài `RESTRICTED_INGRESS_ALLOWED_MODELS` (kể cả có hậu tố `[1m]`) → `403`.
  - Key hết hạn / vượt limit → vẫn trả `401`/`429` từ `checkKeyLimits`.
  - Khi `RESTRICTED_INGRESS_MODE=log`: request vi phạm vẫn đi qua và ghi log `[INGRESS][SHADOW]`.
  - `requestDetailsRepo.sanitizeHeaders` loại bỏ `x-9r-ingress-token`, `authorization`, `x-9r-peer-token`.

---

## 7. Nghiệm thu & Lộ trình triển khai (Verification)

1. **Chạy unit tests & kiểm tra không regression**:
   - `cd tests; npx vitest run unit/restricted-ingress.test.js unit/dashboard-guard.test.js unit/custom-server-peer-headers.test.js unit/local-request-peer-trust-3294.test.js unit/key-access.test.js unit/key-access-handlers.test.js unit/request-details-redaction.test.js`
2. **Giai đoạn 1 — Staging với `RESTRICTED_INGRESS_MODE=log`**:
   - Chạy `0router` qua `npm start` (`custom-server.js`) và tunnel `*.ngrok-free.dev`.
   - Kiểm thử đầy đủ Desktop (Record + Quick Translate + Speaker Retranslation, SSE streaming, hủy giữa chừng, combo fallback) và Cloudflare Worker (Meeting AI Summary, Project AI Chat, Public Site Chat, Qdrant Embeddings); rà soát log `[INGRESS][SHADOW]` đảm bảo không có false positive.
3. **Giai đoạn 2 — Bật `RESTRICTED_INGRESS_MODE=enforce` trên staging**:
   - Xác nhận qua `https://<sub >.ngrok-free.dev`:
     - Desktop + Worker Summary + Project Chat + Public Chat + Embeddings hợp lệ → `200` mượt.
     - Key Desktop gọi `/v1/embeddings` hoặc `ai-chat` → `403`.
     - `GET /dashboard`, `GET /v1/models`, `POST /v1/messages`, `POST /v1/responses`, payload có `tools` / `content` dạng array / data URI ảnh base64 dài / body > 768 KiB / embeddings > 64 inputs / thiếu key / key unrestricted → bị chặn đúng mã HTTP.
   - Xác nhận qua `http://localhost:20128`:
     - Dashboard, `/v1/models`, `/v1/messages`, `/v1/chat/completions` có `tools` + ảnh + body > 768 KiB → hoạt động bình thường không bị giới hạn.
4. **Giai đoạn 3 — Production**:
   - Cấu hình đúng 3 API key `restricted: true` kèm allowlist model và hạn mức sử dụng trên dashboard `0router`.
   - Bật `RESTRICTED_INGRESS_MODE=enforce` (và `RESTRICTED_INGRESS_TOKEN` trên ngrok Traffic Policy nếu dùng).
   - Theo dõi log `[INGRESS]` trong 24–48 giờ đầu.

---

## 8. Rủi ro & Lưu ý vận hành

- **Chạy bằng `next start` / `next dev` thay vì `custom-server.js`**: không có `x-9r-peer-token` nên không xác thực được `x-9r-ingress-token`. Production nên chạy qua `custom-server.js`.
- **Không giới hạn RPM trong `0router`**: tránh hoàn toàn lỗi `429` nhầm khi nhiều người họp đồng thời sau 1 NAT văn phòng, nhưng cần đặt **hạn mức token/USD per-key** (`checkKeyLimits`) trên dashboard `0router` cho cả 3 key (đặc biệt là `NINEROUTER_API_KEY` của Desktop và `NINEROUTER_PUBLIC_API_KEY` của Public Site Chat) để khống chế chi phí nếu key bị lộ.
- **Cấu hình `ngrok --host-header=rewrite`**: plan đã xử lý bằng cách kiểm tra thêm `x-9r-forwarded-host` (chỉ đóng dấu khi qua loopback proxy và khớp `*.ngrok-free.dev`) và tùy chọn `RESTRICTED_INGRESS_TOKEN`, vẫn giữ nguyên hoàn toàn `http://localhost:20128/v1`.
- **Giới hạn bản chất public Internet**: nếu dùng chung một API key cố định cho mọi máy desktop, bất kỳ ai trích xuất được key đó vẫn có thể gửi request dịch văn bản thuần hợp lệ qua `*.ngrok-free.dev` trong phạm vi model dịch và hạn mức của key.
