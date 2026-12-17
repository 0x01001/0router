---
title: Phase 4 — Tầng 4: Redaction 2 lớp (AsyncLocalStorage & formatSafeErrorForLog)
status: completed
phase: 4
depends_on: [1, 3]
master: ./README.md
created: 2026-12-15
updated: 2026-12-16
---

# Phase 4: Tầng 4 — Redaction 2 lớp (`AsyncLocalStorage` & `formatSafeErrorForLog`)

> Thuộc [Master Plan: Hạn chế request từ `*.ngrok-free.dev`](./README.md).
> **Phụ thuộc:** [Phase 1](./01-baseline-security-patches.md) (`createNoOpLogger`, global `requestLogger`/`proxyFetch`/`requestDetailsRepo` redaction) và [Phase 3](./03-layer2-and-layer3-policy-guard.md) (nhận diện `isRestrictedIngress`).
>
> **Milestone lớn sau Phase 4:** Vì redaction áp dụng cho `isRestrictedIngress` ở cả `MODE=off`, `MODE=log` và `MODE=enforce`, sau khi xong Phase 4 bạn **có thể deploy `RESTRICTED_INGRESS_MODE=log` an toàn 100%** lên Staging/Production để thu thập dữ liệu thật từ `vnext-translate` (không rò rỉ prompt/response/secret/upstream error trong log) trong lúc tiếp tục triển khai [Phase 5A](./05a-layer3-cancellation-and-abort.md) & [Phase 5B](./05b-layer3-billing-and-inflight.md).

## 1. Mục tiêu & Phạm vi

Khép kín toàn bộ đường observability (`reqLogger`, `src/sse/utils/logger.js`, `open-sse/utils/debugLog.js`, `console.*`, `logStream`, `lastError` và SQLite `requestDetails`) cho mọi nhánh **`isRestrictedIngress`** (áp dụng ở cả `off`/`log`/`enforce`) bằng kiến trúc **Redaction 2 lớp**, trong khi **không ảnh hưởng** log debug/chi tiết của các request local chạy song song.

---

## 2. Chi tiết thay đổi

### 2.1. Lớp chắn hệ thống bằng Node `AsyncLocalStorage` — `open-sse/utils/restrictedLogContext.js` (tạo mới)
- [ ] **Tạo `open-sse/utils/restrictedLogContext.js`**:
  - Dùng `AsyncLocalStorage` (tuyệt đối không dùng cờ toàn cục để tránh race giữa request local và request `*.ngrok-free.dev` chạy song song):
    - `runWithRestrictedLogContext(fn)`
    - `isInRestrictedLogContext()`
  - Cung cấp helper dùng chung `formatSafeErrorForLog(errOrMsg, status)`:
    - Tự đọc `isInRestrictedLogContext()` (hoặc nhận cờ `isRestrictedIngress` tường minh).
    - Khi ở ngữ cảnh restricted: **chỉ** trả về chuỗi an toàn dạng `HTTP <status>` hoặc `err?.name` / `err?.code` — tuyệt đối không in body, HTML upstream, JSON parse snippet, `err.message` thô hay `stack`.
- [ ] **Bọc vòng đời request bằng `runWithRestrictedLogContext`**:
  - Đầu `handleChat` ([`src/sse/handlers/chat.js`](../../../src/sse/handlers/chat.js)) và `handleEmbeddings` ([`src/sse/handlers/embeddings.js`](../../../src/sse/handlers/embeddings.js)): khi `isRestrictedIngress === true` (đã tự tính từ `options?.restrictedIngress ?? matchesRestrictedIngress(request)` ở Phase 3, phủ cả trường hợp các route khác như `messages/route.js:34`, `responses/route.js:29` gọi `handleChat` không truyền `options` trong `MODE=log`), bọc toàn bộ quá trình xử lý trong `runWithRestrictedLogContext(() => ...)`.
- [ ] **Tích hợp vào `src/sse/utils/logger.js` & `open-sse/utils/debugLog.js` (quy tắc sink-redaction tường minh)**:
  - Tại [`src/sse/utils/logger.js:36-111`](../../../src/sse/utils/logger.js#L36-L111) (toàn bộ **9 hàm xuất log**: `line`, `errorLine`, `debug`, `info`, `warn`, `error`, `request`, `response`, `stream`) và [`open-sse/utils/debugLog.js:3-12`](../../../open-sse/utils/debugLog.js#L3-L12) (`dbg`):
    - Khi `isInRestrictedLogContext() === true`, áp dụng **contract sanitize tường minh**:
      1. **Tắt hoàn toàn `dbg(...)` và `log.debug(...)`** (ngăn mọi lệnh debug dump payload/body/header/raw chunk ở bất kỳ executor/helper gián tiếp nào).
      2. Trên 8 hàm còn lại của `logger.js` (`line`, `errorLine`, `info`, `warn`, `error`, `request`, `response`, `stream`): tự động cắt query string (`?key=...`, `?api_key=...`) khỏi mọi URL, mask `Bearer ...` / `Cookie:` / `x-api-key` / `x-goog-api-key` / `x-9r-*`, cắt bỏ toàn bộ stack trace từ dòng `\n    at ...` trở đi, và cắt trần độ dài mỗi dòng log.
    - Khi `isInRestrictedLogContext() === false` (request local): giữ nguyên 100% hành vi log hiện hành.

### 2.2. Tắt request logger ra đĩa & Lọc metadata-only trong `buildRequestDetail()`
- [ ] **`open-sse/handlers/chatCore.js:172`**:
  - Truyền `isRestrictedIngress` vào `handleChatCore`: khi `isRestrictedIngress === true`, dùng `createNoOpLogger()` (đã export từ `open-sse/utils/requestLogger.js:94` ở Phase 1) ngay tại [`open-sse/handlers/chatCore.js:172`](../../../open-sse/handlers/chatCore.js#L172) để ngăn ghi body, `translatedBody`, chunks, error payloads ra đĩa ngay cả khi `ENABLE_REQUEST_LOGS=true`.
- [ ] **`open-sse/handlers/chatCore/requestDetail.js:83-99`**:
  - Lọc **metadata-only allowlist tập trung** ngay trong [`buildRequestDetail(base, overrides = {})`](../../../open-sse/handlers/chatCore/requestDetail.js#L83-L99): tự kiểm tra **`isInRestrictedLogContext()`** (hoặc cờ `isRestrictedIngress` nếu truyền tường minh) và **áp allowlist SAU khi merge `overrides`** (ngăn bất kỳ caller nào ghi đè `response`/`providerResponse` qua `overrides`). Khi restricted, trước khi đưa vào buffer `saveRequestDetail`, chỉ giữ metadata (`id`, `provider`, `model`, `connectionId`, `timestamp`, `latency`, `tokens`, `status`, `endpoint`, `request: { model, stream }`) và đặt `providerRequest: null`, `providerResponse: null`, `response: { type, redacted: true }`.
  - Một điểm chặn này phủ trọn toàn bộ **5 điểm ghi**:
    - [`open-sse/handlers/chatCore.js:438`](../../../open-sse/handlers/chatCore.js#L438)
    - [`open-sse/handlers/chatCore/streamingHandler.js:106,145`](../../../open-sse/handlers/chatCore/streamingHandler.js#L145)
    - [`open-sse/handlers/chatCore/nonStreamingHandler.js:340`](../../../open-sse/handlers/chatCore/nonStreamingHandler.js#L340)
    - [`open-sse/handlers/chatCore/sseToJsonHandler.js:199,226,335`](../../../open-sse/handlers/chatCore/sseToJsonHandler.js#L199)

### 2.3. Chặn tường minh toàn bộ các đường `console.*`, `logStream`, `dbg`, `log.*` và `lastError`
Áp dụng `formatSafeErrorForLog` trực tiếp tại toàn bộ các call-site sau khi `isRestrictedIngress === true` / `isInRestrictedLogContext() === true`:

- [ ] **`open-sse/handlers/chatCore.js`** ([`L451-L453, L526-L529`](../../../open-sse/handlers/chatCore.js#L451)):
  - Thay raw `errMsg` (L526) và exception/stack (L451) bằng `formatSafeErrorForLog`; đồng thời làm sạch thông điệp lỗi trả về cho client tại `createErrorResult` (`L453, L529`) khi restricted.
- [ ] **`src/sse/services/auth.js`** ([`L181, L186, L334-L356`](../../../src/sse/services/auth.js#L181)):
  - Tại `getProviderCredentials` (**L181 & L186**): khi `isInRestrictedLogContext()` đúng, không log `earliestConn.lastError` lưu từ trước và trả `lastError` đã chuẩn hóa (`"Provider account locked"`) thay vì lộ lỗi của phiên trước.
  - Tại `markAccountUnavailable` (**L334–L356**): khi restricted, lưu vào `lastError` (L342) và in console (L356) chuỗi `Provider error [HTTP <status>]` thay vì 200 ký tự `errorText` thô (vẫn giữ `errorText` trong bộ nhớ cho `checkFallbackError`).
- [ ] **`open-sse/utils/streamHandler.js`** ([`L77, L82, L225`](../../../open-sse/utils/streamHandler.js#L77)):
  - Nhận diện thêm `ResponseAborted` ở L77.
  - Làm sạch `error.message`/stack trong `logStream` (**L82**) và `e?.message` trong `dbg` (**L225**) bằng `formatSafeErrorForLog`.
- [ ] **`open-sse/utils/stream.js`** ([`L586`](../../../open-sse/utils/stream.js#L586)):
  - Thay `console.log("Error in flush:", error)` bằng `formatSafeErrorForLog(error)` khi restricted.
- [ ] **`open-sse/executors/codex.js`** ([`L396, L401, L406, L411, L412`](../../../open-sse/executors/codex.js#L396)):
  - Thay upstream `peek.message`/`peek.matched` trong `args.log.warn`/`debug` và `dbg("CODEX", ...)` bằng phân loại lỗi đã chuẩn hóa khi restricted.
- [ ] **`open-sse/handlers/embeddingsCore.js`** ([`L75-L76, L93-L94, L134-L135`](../../../open-sse/handlers/embeddingsCore.js#L75)):
  - Làm sạch `error.message` (L75) và `errMsg` (L93, L134) trong `log.debug`, **lẫn thông điệp trả về client tại `createErrorResult` (`L76, L94, L135`)** bằng `formatSafeErrorForLog` khi restricted.
- [ ] **`open-sse/services/tokenRefresh.js`** ([`L286`](../../../open-sse/services/tokenRefresh.js#L286)):
  - Làm sạch `error.message` bằng `formatSafeErrorForLog(error)` trong `log.warn`.
- [ ] **`src/sse/handlers/chat.js`** ([`L290-L298, L398`](../../../src/sse/handlers/chat.js#L290)) & **`src/sse/handlers/embeddings.js`** ([`L138-L146, L189-L191`](../../../src/sse/handlers/embeddings.js#L138)):
  - Làm sạch `lastError` / `errorMsg` trong cả log account fallback, trạng thái all-rate-limited, **lẫn thông điệp lỗi trả về cho client trong `unavailableResponse`/`errorResponse` (`chat.js:291,298` & `embeddings.js:139,146`)** khi restricted.
- [ ] **`open-sse/services/combo.js`** ([`L492, L632, L652-L660, L875, L887`](../../../open-sse/services/combo.js#L632)):
  - Làm sạch toàn bộ log lỗi: `peekErr` (L492), exception `lastError` (L632), thông báo lỗi cuối `msg` (L652–660), và exception/parse error của fusion panel (L875, L887).
- [ ] **`open-sse/handlers/chatCore/streamingHandler.js`** ([`L75-L90, L117, L151`](../../../open-sse/handlers/chatCore/streamingHandler.js#L75-L90)):
  - Khi restricted: bỏ snippet HTML/text upstream `shortMsg` ở **cả log (`L81-82`) lẫn HTTP error response body trả về client (`L86`, chỉ trả `Upstream returned non-SSE response [${status}]`)**; đồng thời bọc `formatSafeErrorForLog` cho `console.error` ở `L117, L151`.
- [ ] **`open-sse/handlers/chatCore/nonStreamingHandler.js`** ([`L263, L278, L355`](../../../open-sse/handlers/chatCore/nonStreamingHandler.js#L263)) & **`open-sse/handlers/chatCore/sseToJsonHandler.js`** ([`L298, L382`](../../../open-sse/handlers/chatCore/sseToJsonHandler.js#L298)):
  - Làm sạch lỗi JSON parse (`nonStreamingHandler.js:263`), `console.error` (`nonStreamingHandler.js:278,355`) và exception nguyên bản (`sseToJsonHandler.js:298,382`) bằng `formatSafeErrorForLog`.
- [ ] **`open-sse/handlers/chatCore/requestDetail.js:130`** & **`open-sse/utils/usageTracking.js:447-464`**:
  - Khi `isInRestrictedLogContext() === true`: bỏ `console.log` trong `saveUsageStats` (`requestDetail.js:130` khi `!silent`) và trong `logUsage` (`usageTracking.js:447`, ngay cả khi `LOG_USAGE_VERBOSE=1`).

---

## 3. Danh sách file tạo mới / chỉnh sửa

**Tạo mới:**
- `open-sse/utils/restrictedLogContext.js`
- `tests/unit/restricted-ingress/layer4-redaction.test.js`

**Chỉnh sửa:**
- `src/sse/utils/logger.js`
- `open-sse/utils/debugLog.js`
- `open-sse/handlers/chatCore.js`
- `open-sse/handlers/chatCore/requestDetail.js`
- `open-sse/utils/usageTracking.js`
- `src/sse/services/auth.js`
- `open-sse/utils/streamHandler.js`
- `open-sse/utils/stream.js`
- `open-sse/executors/codex.js`
- `open-sse/handlers/embeddingsCore.js`
- `open-sse/services/tokenRefresh.js`
- `src/sse/handlers/chat.js`
- `src/sse/handlers/embeddings.js`
- `open-sse/services/combo.js`
- `open-sse/handlers/chatCore/streamingHandler.js`
- `open-sse/handlers/chatCore/nonStreamingHandler.js`
- `open-sse/handlers/chatCore/sseToJsonHandler.js`

---

## 4. Kế hoạch Test & Nghiệm thu Phase 4

Bật đầy đủ observability trong test: `ENABLE_REQUEST_LOGS=true` + `requestDetails` + `LOG_LEVEL=debug` + `NODE_ENV !== "production"`.
*(Lưu ý quan trọng tránh false-pass: cả [`src/sse/utils/logger.js:10`](../../../src/sse/utils/logger.js#L10), [`open-sse/utils/debugLog.js:3`](../../../open-sse/utils/debugLog.js#L3), và [`open-sse/utils/requestLogger.js:5`](../../../open-sse/utils/requestLogger.js#L5) đều đọc `process.env` 1 lần ở top-level lúc import — test `layer4-redaction.test.js` bắt buộc set đủ env trước `vi.resetModules()` + dynamic `import` hoặc chuyển sang đọc env động, để đối chứng dương local thực sự phát log `log.debug`/`dbg`/file log.)*

- [ ] **Cô lập `AsyncLocalStorage` với đối chứng dương cho request local chạy song song**:
  - Chạy đồng thời 1 request `*.ngrok-free.dev` và 1 request `http://localhost:20128/v1`: xác nhận log `dbg` & `logger.js` của request local **thực sự xuất hiện đầy đủ** (không bị tắt nhầm), trong khi request restricted được lọc sạch.
- [ ] **Kiểm thử đủ cả 9 hàm của `logger.js`** (`line`, `errorLine`, `debug`, `info`, `warn`, `error`, `request`, `response`, `stream`) và **`debugLog.js` (`dbg`)** trong ngữ cảnh restricted.
- [ ] **Phủ đủ mọi nhánh xử lý & điểm lỗi**:
  - Chat streaming, chat non-streaming, forced SSE (`sseToJsonHandler`), embeddings.
  - Route gọi `handleChat` không truyền `options` (`messages`/`responses` trong `MODE=log`) vẫn kích hoạt redaction đầy đủ.
  - Mọi điểm lỗi upstream/parse/flush/retry/exception & client-facing error response: `chatCore.js:438,451-453,526-529`, `auth.js:181,186,334-356`, `streamHandler.js:82,225`, `stream.js:586`, `codex.js:396,401,406,411,412`, `embeddingsCore.js:75-76,93-94,134-135`, `tokenRefresh.js:286`, `chat.js:290-298,398`, `embeddings.js:138-146,189-191`, `combo.js:492,632,652-660,875,887`, `streamingHandler.js:75-90,117,151`, `nonStreamingHandler.js:263,278,355`, `sseToJsonHandler.js:298,382`, `requestDetail.js:83-99,130` (xác nhận `buildRequestDetail` áp allowlist **sau** merge `overrides`), và `usageTracking.js:447` (`LOG_USAGE_VERBOSE=1`).
- [ ] **Tiêu chuẩn zero-leak**:
  - Kiểm tra cả `console.*`, `logStream`, file log trên đĩa lẫn SQLite `requestDetails`: **0** prompt / `messages` / `translatedBody` / `response.content` / `thinking` / HTML upstream / lỗi parse thô / stack / raw `errMsg` / `lastError` cũ hay mới / raw key / token / cookie / `?key=` (kể cả trong cảnh báo TLS của `proxyFetch.js:401`).
  - Xác nhận `tests/unit/custom-server-peer-headers.test.js:84` (`x-9r-real-ip`) tiếp tục pass.

**Lệnh nghiệm thu Phase 4:**
```bash
cd tests && npx vitest run \
  unit/restricted-ingress/layer4-redaction.test.js \
  unit/request-details-redaction.test.js \
  unit/custom-server-peer-headers.test.js
```
