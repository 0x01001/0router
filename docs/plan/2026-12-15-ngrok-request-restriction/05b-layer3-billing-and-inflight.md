---
title: Phase 5B — Tầng 3B (phần 2): Deferred Billing (usageCommitter), 4 mốc client_cancel, Gemini Embeddings & MAX_INFLIGHT_PER_KEY
status: completed
phase: 5b
depends_on: [1, 3, 5a]
master: ./README.md
created: 2026-12-15
updated: 2026-12-16
---

# Phase 5B: Tầng 3B (phần 2) — Deferred Billing (`usageCommitter`), 4 mốc `client_cancel`, Gemini Embeddings & `MAX_INFLIGHT_PER_KEY`

> Thuộc [Master Plan: Hạn chế request từ `*.ngrok-free.dev`](./README.md).
> **Phụ thuộc:** [Phase 1](./01-baseline-security-patches.md) (`usageRepo.js` hỗ trợ `usageCallId`, `status`, `throwOnError`), [Phase 3](./03-layer2-and-layer3-policy-guard.md), và [Phase 5A](./05a-layer3-cancellation-and-abort.md) (`clientSignal`, `isClientAbortError`, `FUSION_PANEL_CANCELLED`).
>
> **Milestone sau Phase 5B:** Hoàn tất 100% tính năng — đủ điều kiện tiến hành **Bước 3 & Bước 4 Cutover `RESTRICTED_INGRESS_MODE=enforce`** trong [Master Plan §5.3](./README.md#53-lộ-trình-cutover-an-toàn-staging--production).

## 1. Mục tiêu & Phạm vi

Đảm bảo đo đếm usage, hạn mức `checkKeyLimits` và kiểm soát đồng thời chính xác tuyệt đối trên SQLite thực tế cho mọi nhánh streaming, non-streaming, forced SSE→JSON, combo failover, nested combo, fusion đa lượt và client disconnect — chống né đo đếm lẫn chống tính phí nhầm ứng viên rỗng bị loại.

**Nguyên tắc phạm vi tuyệt đối:**
- Toàn bộ cơ chế trong Phase 5B **CHỈ kích hoạt khi `isRestrictedIngress && mode === "enforce"` (`isEnforceRestricted === true`)**.
- Bảo toàn 100% hành vi & hợp đồng `http://localhost:20128/v1` (bao gồm [`tests/unit/embedding-usage-persistence.test.js:70-90`](../../../tests/unit/embedding-usage-persistence.test.js#L70-L90) không ghi usage ước tính cho embeddings local).

---

## 2. Chi tiết thay đổi

### 2.1. `usageCommitter` — Tách tính toán usage khỏi thời điểm commit DB cho toàn bộ các nhánh combo
Bối cảnh kỹ thuật: `peekStreamForContent` chạy `stream.js:509` (`flush()` → `finalizeStream()` → `saveUsageStats()`) *trước khi* `emptyFailover.js:185` quyết định rỗng và `combo.js:547` gọi `cancel()`; tương tự `nonStreamingHandler.js` và [`open-sse/handlers/chatCore/sseToJsonHandler.js:215,331`](../../../open-sse/handlers/chatCore/sseToJsonHandler.js#L215) chạy trước khi `combo.js:507-515` quyết định fallback; đồng thời **fusion ([`open-sse/services/combo.js:864-907`](../../../open-sse/services/combo.js#L864-L907))** thực hiện nhiều lượt gọi upstream trong 1 HTTP request (nhiều panel + 1 judge hoặc gọi lại model duy nhất thành công).

- [ ] **Thiết kế `createUsageCommitter` tại `open-sse/utils/usageCommitter.js` (tạo mới, giữ mảng `pendingEntries[]`) khi `isEnforceRestricted === true`**:
  *(Đặt trong `open-sse/utils/` để `open-sse/services/combo.js` và `open-sse/handlers/chatCore/*` import trực tiếp — tuyệt đối không để `open-sse/` import ngược `@/` từ `src/`.)*
  - Mọi điểm gọi `saveUsageStats()` (`streamingHandler.js:155`, `nonStreamingHandler.js`, `sseToJsonHandler.js:215,331`) đi qua `usageCommitter`:
  - **`record(entry)`**: gắn `usageCallId` duy nhất (`entry.usageCallId || crypto.randomUUID()`, **giữ nguyên `usageCallId` sẵn có nếu đã được cấp**) cho từng lượt gọi upstream (phân biệt với `requestId` chung của HTTP request).
    - Nếu committer chưa `accepted` và chưa `promoted` và chưa `discarded`: đẩy vào `pendingEntries[]` (chưa ghi DB).
    - **Chế độ pass-through sau `accept()` (bắt buộc cho SSE streaming trả về từ `combo.js:529` và fusion `combo.js:901,907`)**: vì `accept()` chạy **ngay lúc trả về `Response` SSE** trong khi `streamingHandler.js:155` hoặc `finalizeOnDisconnect("client_cancel")` Mốc 4 chỉ gọi `record(entry)` khi stream kết thúc vài giây sau đó, khi committer gốc đã `accepted === true` thì mọi lời gọi `record(entry)` đến sau phải **commit trực tiếp ngay vào SQLite** (không tồn đọng trong `pendingEntries[]`).
    - **Chuyển tiếp pass-through cho nested committer sau `promote()`**: khi nested committer đã `promoted === true` (tức đã đẩy `pendingEntries[]` lên `parentCommitter`), mọi lời gọi `record(entry)` đến sau (vd. stream SSE của nested combo kết thúc sau khi đã được chọn) phải **forward thẳng lên `parentCommitter.record(entry)`** giữ nguyên `usageCallId` (nếu cha đã `accepted` thì ghi ngay; nếu cha chưa `accepted` thì tiếp tục tuân theo `accept()`/`discard()`/`commitOnClientCancel()` của cha).
  - **`accept()`**: đánh dấu `accepted = true` cho ứng viên / phiên fusion được chọn (tại `combo.js:524, 529, 539` và khi fusion trả kết quả tại `combo.js:901, 907`) và **commit đầy đủ toàn bộ `pendingEntries[]` đang chờ** (mỗi panel thành công + lượt judge / fallback model đều được ghi đúng 1 dòng với `usageCallId` riêng), sau đó giữ ở trạng thái pass-through cho các lời gọi `record()` muộn của SSE stream.
    - **Với nested combo hoặc fusion nằm trong nested combo ([`src/sse/handlers/chat.js:195-264`](../../../src/sse/handlers/chat.js#L195-L264))**: combo/fusion bên trong nhận `parentCommitter` từ combo ngoài (truyền qua `handleSingleModelChat` tại `chat.js:211`). Khi bên trong gọi `accept()`, nó đánh dấu `promoted = true` và gọi **`parentCommitter.promote(pendingEntries)` giữ nguyên nguyên vẹn từng `usageCallId` gốc** (tuyệt đối không cấp lại `usageCallId` mới) thay vì commit thẳng vào SQLite — chỉ combo ngoài cùng gọi `accept()` mới ghi DB; nếu combo ngoài `discard()` thì toàn bộ bản ghi của nested combo/fusion bị hủy với **0 dòng DB**.
  - **`commitOnClientCancel()`** (đường commit khi client ngắt kết nối TRƯỚC bất kỳ điểm `accept()` nào — vd. trong lúc chờ upstream hoặc đang chạy `peekComboResponse` trước `combo.js:524-539`):
    - Khi `clientSignal.aborted === true` trên một combo / nested combo / fusion chưa được `accept()`, ứng viên đang chạy ghi bản ghi `status: "client_cancel"` (với `usageCallId` riêng) rồi gọi `committer.commitOnClientCancel()`.
    - Lệnh này tự đi ngược lên **root committer** (có cờ `settled` dùng chung để bảo đảm chạy **đúng 1 lần duy nhất**), gom toàn bộ bản ghi `client_cancel` (và các lượt panel đã chạy xong nếu có) rồi commit 1 lần xuống SQLite theo `usageCallId` — không bỏ sót billing khi ngắt trước `accept()` và ngăn mọi `accept()`/`discard()`/`flush()` muộn ghi trùng.
  - **`discard()`**: đánh dấu `discarded = true` cho ứng viên bị loại do rỗng/lỗi không phải client cancel (tại `combo.js:515` zero-content JSON/forced-SSE hoặc `combo.js:547` empty SSE failover) → xóa sạch `pendingEntries[]` (**0 dòng ghi DB** cho ứng viên bị loại, bỏ qua mọi `record()` đến muộn của ứng viên này) rồi mới cancel stream.
  - **2 nhánh biên bắt buộc của fusion (`open-sse/services/combo.js`)**:
    - **`panel.length === 1` ([`combo.js:840-842`](../../../open-sse/services/combo.js#L840-L842))**: ủy quyền thẳng `usageCommitter` cho `handleSingleModel(body, panel[0])` như 1 ứng viên đơn (`accept()` khi trả kết quả thành công, `discard()` nếu bị loại rỗng, hoặc `commitOnClientCancel()` nếu client hủy).
    - **`answers.length === 0` ([`combo.js:892-898`](../../../open-sse/services/combo.js#L892-L898), trả `503`)**: gọi rõ `committer.discard()` (xóa sạch mọi entry rỗng/lỗi parse panel có thể đã ghi tạm ở `combo.js:884,887` để không để `pendingEntries[]` lơ lửng).

### 2.2. Cập nhật `saveUsageStats()` & kết nối `usageRepo.js`
- [ ] **`open-sse/handlers/chatCore/requestDetail.js`** ([`L119-L149`](../../../open-sse/handlers/chatCore/requestDetail.js#L119-L149)):
  - Cập nhật `saveUsageStats()` nhận thêm `{ requestId, usageCallId, status, reason, restrictedIngress, usageCommitter, onPersistError }`.
  - **Trả về `Promise`** hoàn tất ghi DB (để `MAX_INFLIGHT_PER_KEY` chỉ giải phóng slot sau khi persistence xong).
  - Truyền `requestId`, `usageCallId`, `status` và `{ throwOnError: true }` (khi `isEnforceRestricted`) xuống [`usageRepo.js`](../../../src/lib/db/repos/usageRepo.js#L288-L315); nếu ghi DB lỗi thì gọi `onPersistError` để ghi cảnh báo ra `<DATA_DIR>/logs/ingress-audit.jsonl` (không nuốt âm thầm).

### 2.3. Quy tắc ghi `client_cancel` theo đúng 4 mốc vòng đời & ước tính token không cộng buffer `+2000` (trên `isEnforceRestricted`)

> **Quy tắc bắt buộc về công thức ước tính token (chống đội chi phí 40×):**
> Tuyệt đối **không** gọi `estimateUsage()` ([`open-sse/utils/usageTracking.js:21,395-426`](../../../open-sse/utils/usageTracking.js#L395-L426)) cho `client_cancel` hay thiếu usage, vì `estimateUsage()` gọi `addBufferToUsage()` cộng cứng **`BUFFER_TOKENS = 2000`** vào `prompt_tokens`! Thay vào đó, tính trực tiếp bằng **`estimateInputTokens(body)`** và **`estimateOutputTokens(contentLength)`** (gắn `estimated: true`, **không cộng `+2000` buffer**) để phản ánh đúng chi tiêu thực tế trên `checkKeyLimits`.

- [ ] **Nối trực tiếp `finalizeOnDisconnect("client_cancel")` vào `pipeWithDisconnect` / `createDisconnectAwareStream.cancel()`**:
  - Vì `createDisconnectAwareStream.cancel()` ([`open-sse/utils/streamHandler.js:171-175`](../../../open-sse/utils/streamHandler.js#L171-L175)) gọi `reader.cancel()` khiến Web Streams `TransformStream.flush()` **không bao giờ chạy**, `handleStreamingResponse` ([`streamingHandler.js:93-104`](../../../open-sse/handlers/chatCore/streamingHandler.js#L93-L104)) phải truyền callback `onDisconnect` gọi thẳng `transformStream.finalizeOnDisconnect("client_cancel")` ngay khi `createDisconnectAwareStream.cancel()` hoặc `clientSignal` kích hoạt (kết hợp bỏ delay 500ms của `streamHandler.js:49-51` đã làm ở Phase 5A).
- [ ] **Mốc 1 — Hủy trước khi gửi `fetch` upstream** (đang auth/validate/chặn):
  - Ghi **`0` dòng** usage.
- [ ] **Mốc 2 — Hủy sau khi đã gửi `fetch` upstream nhưng TRƯỚC khi tạo SSE `TransformStream`** (`streamingHandler.js:93` chưa chạy — đang chờ response headers/TTFT hoặc chờ JSON đầy đủ của non-streaming, kể cả trên combo/nested combo chưa tới `accept()`):
  - Hủy `fetch` upstream ngay lập tức (`open-sse/handlers/chatCore.js`).
  - Ghi 1 bản ghi `status: "client_cancel"` (`prompt_tokens = estimateInputTokens(body)` không cộng buffer `+2000`, `completion_tokens: 0`, `usageCallId` riêng) — commit trực tiếp 1 lần qua `saveUsageStats` (nếu là request đơn) hoặc gọi `committer.commitOnClientCancel()` xuyên lên root committer (nếu qua combo/nested combo) để ghi **đúng 1 dòng** SQLite.
- [ ] **Mốc 3 — Hủy sau khi đã tạo SSE `TransformStream` (`streamingHandler.js:93-104`) nhưng TRƯỚC điểm `accept()` của combo/nested combo** (tức đang ở trong `peekComboResponse` tại `combo.js:486` / `emptyFailover.js:152-197` trước `combo.js:524-539`, hoặc nested combo trước `accept()` ngoài):
  - Nhờ `clientSignal` truyền vào `peekStreamForContent` (Phase 5A), `reader.cancel("client_cancel")` chạy tức thì (không đợi `EMPTY_PEEK_DEADLINE_MS` 45s và không fail-open sang `accept()`), kích `finalizeOnDisconnect("client_cancel")` ước tính độc lập phần usage thiếu (`estimateInputTokens(body)` + `estimateOutputTokens(accumulatedLength)` không cộng buffer `+2000`, giữ nguyên `usageCallId` qua `promote()`) và gọi `committer.commitOnClientCancel()` đi xuyên lên root committer → ghi **đúng 1 dòng** `status: "client_cancel"` (cờ `settled` chặn ghi trùng nếu `flush()`/`accept()`/`discard()` chạy muộn).
- [ ] **Mốc 4 — Hủy sau khi đã tạo SSE `TransformStream` và đã `accept()`** (hoặc request đơn không qua combo):
  - Trong [`open-sse/utils/stream.js:110`](../../../open-sse/utils/stream.js#L110) (`finalizeStream(reason)`):
    - Đặt `status: "client_cancel"` (hoàn tất bình thường đặt `status: "success"`).
    - **Ước tính độc lập phần usage thiếu** bằng `estimateInputTokens(body)` / `estimateOutputTokens(...)` (**không cộng `+2000` buffer**, vượt qua kiểm tra input-only ở `usageTracking.js:224-240` và nhánh `inTokens === 0 && outTokens === 0` tại `requestDetail.js:125`).
    - Phơi bày `finalizeOnDisconnect("client_cancel")`, bảo đảm `finalized` chạy **đúng 1 lần** (kể cả khi `[DONE]` đã gửi trước `flush()`/`disconnect`) và cleanup nằm trong `try/finally`.

### 2.4. Embedding provider trả `0` token (vd. Gemini)
- [ ] **`src/sse/handlers/embeddings.js`**:
  - **Chỉ khi `isEnforceRestricted === true`**: nếu `exactEmbeddingUsage` trả `null` (vd. Gemini `embeddingProviders/gemini.js:51`), ước tính input tokens từ `body.input`, gắn `requestId` + `usageCallId` độc lập và `await saveRequestUsage(..., { throwOnError: true })` (ghi lỗi persistence vào `<DATA_DIR>/logs/ingress-audit.jsonl` nếu thất bại).
  - Localhost / `MODE=off` / `MODE=log`: giữ nguyên 100% hành vi cũ (`tests/unit/embedding-usage-persistence.test.js:70-90` pass).

### 2.5. Giới hạn in-flight đồng thời per-key (`RESTRICTED_INGRESS_MAX_INFLIGHT_PER_KEY`) — `src/lib/security/restrictedIngress/inflightLimiter.js` (tạo mới)
- [ ] **Tạo `src/lib/security/restrictedIngress/inflightLimiter.js` và tích hợp vào `src/sse/handlers/chat.js`, `src/sse/handlers/embeddings.js`**:
  - Chỉ áp dụng khi `isEnforceRestricted && config.maxInflightPerKey >= 1`.
  - Lưu bộ đếm per-key trên **`globalThis[Symbol.for("9router.restrictedIngressInflight")]`** (dùng chung cho cả chat và embeddings trong cùng JS realm/tiến trình Node giống `usageRepo.js:20-30`; ghi rõ giới hạn không chia sẻ qua nhiều process/worker và cần xác minh trên standalone production).
  - **Cơ chế giữ slot xuyên suốt vòng đời SSE `ReadableStream` (khắc phục lỗi `handleChat()` trả `Response` ngay lúc TTFB)**:
    - Vì [`streamingHandler.js:120-123`](../../../open-sse/handlers/chatCore/streamingHandler.js#L120-L123) trả `new Response(transformedBody)` ngay khi nhận header upstream (trước khi stream bất kỳ chunk nào), tuyệt đối **không** giải phóng slot trong `finally` của `handleChat()` khi response là SSE stream!
    - Tạo handle `releaseOnce()` idempotent:
      - **Nếu `handleChat` ném lỗi hoặc trả non-streaming / error response**: `await` mọi pending usage persistence promise (từ `usageCommitter` / `saveUsageStats`), sau đó gọi `releaseOnce()` trong `finally`.
      - **Nếu trả SSE streaming `Response` (`text/event-stream` có `response.body`)**: bọc `response.body` (hoặc đăng ký completion hook vào `createDisconnectAwareStream`) sao cho `releaseOnce()` chỉ chạy **sau khi stream đóng/hủy/lỗi VÀ `await usagePersistPromise` (của `onStreamComplete`/`finalizeOnDisconnect` → `saveUsageStats` → `usageRepo`) hoàn tất** (kể cả khi DB ghi lỗi — vẫn giải phóng slot sạch sẽ trong `finally` để không bao giờ kẹt key).

---

## 3. Danh sách file tạo mới / chỉnh sửa

**Tạo mới:**
- `open-sse/utils/usageCommitter.js` *(cài đặt `createUsageCommitter` với `pendingEntries[]`, chế độ pass-through sau `accept()`/`promote()`, `commitOnClientCancel()` và `discard()` — giữ ranh giới `open-sse/` không import `@/` từ `src/`)*
- `src/lib/security/restrictedIngress/inflightLimiter.js` *(bộ đếm in-flight per-key trên `globalThis` + helper bọc vòng đời SSE `Response.body` + `releaseOnce()`)*

**Chỉnh sửa:**
- `src/lib/security/restrictedIngress/index.js` *(re-export `inflightLimiter`)*
- `src/sse/handlers/chat.js` *(truyền `parentCommitter` vào nested combo `L211`, áp dụng `MAX_INFLIGHT_PER_KEY` giữ slot xuyên suốt SSE stream + persistence)*
- `src/sse/handlers/embeddings.js` *(Gemini estimated tokens chỉ khi `isEnforceRestricted`, `requestId`+`usageCallId`, `await saveRequestUsage(..., { throwOnError: true })`, `MAX_INFLIGHT_PER_KEY`)*
- `open-sse/handlers/chatCore.js` *(ghi `client_cancel` Mốc 2 không cộng `+2000` buffer khi hủy sau `fetch` trước SSE transform)*
- `open-sse/handlers/chatCore/requestDetail.js` *(`saveUsageStats` trả `Promise`, `usageCommitter`, `requestId`/`usageCallId`/`status`/`onPersistError`)*
- `open-sse/utils/stream.js`, `open-sse/utils/streamHandler.js` *(nối `finalizeOnDisconnect("client_cancel")` vào `createDisconnectAwareStream.cancel()`, ước tính phần thiếu không cộng `+2000` buffer, `finalized` chạy đúng 1 lần kể cả `[DONE]` trước `flush()`, `try/finally`)*
- `open-sse/handlers/chatCore/streamingHandler.js`, `open-sse/handlers/chatCore/nonStreamingHandler.js`, `open-sse/handlers/chatCore/sseToJsonHandler.js` *(tích hợp `usageCommitter` ở cả 3 nhánh ghi usage chỉ khi `isEnforceRestricted`)*
- `open-sse/services/combo.js` *(tích hợp `usageCommitter` với `pendingEntries[]`, `accept`/`promote`/`commitOnClientCancel`/`discard` cho SSE `L527-550`, JSON & forced SSE→JSON `L507-525`, fusion `L840-842, L864-907` gồm cả `panel.length === 1` & `answers.length === 0` `503`)*
- `tests/unit/restricted-ingress/layer3-cancellation-billing.test.js` *(bổ sung suite Phase 5B trên SQLite thực tế)*

---

## 4. Kế hoạch Test & Nghiệm thu Phase 5B (kiểm tra số bản ghi & `status` trên SQLite `usageHistory` / `usageDaily` thực tế)

- [ ] **Vòng đời stream chuẩn & `[DONE]`**:
  - `complete` → ghi đúng 1 dòng `status: "success"`.
  - `[DONE]` đã gửi rồi `flush()`/`disconnect` → vẫn chỉ ghi **1 dòng duy nhất**, cleanup chạy đúng 1 lần.
  - `upstream_error` → không ghi `success`.
- [ ] **Tách rõ 4 test theo từng mốc `client_cancel`** (kích hoạt bằng cả `AbortError` lẫn `ResponseAborted`):
  1. **Mốc 1** — Hủy trước khi gửi `fetch` → **`0` dòng** SQLite.
  2. **Mốc 2** — Hủy sau khi đã gửi `fetch` nhưng TRƯỚC khi tạo SSE transform (`streamingHandler.js:93` chưa chạy) trên cả request đơn, combo và nested combo chưa tới `accept()` (vd. chờ headers/TTFT hoặc non-streaming JSON) → hủy upstream, commit trực tiếp (`saveUsageStats`) hoặc `committer.commitOnClientCancel()` xuyên lên root committer → **đúng 1 dòng** SQLite `status: "client_cancel"` (`prompt_tokens` ước tính, `completion_tokens: 0`, giữ nguyên `usageCallId`).
  3. **Mốc 3** — Hủy sau khi đã tạo SSE transform (`streamingHandler.js:93-104`) nhưng TRƯỚC `accept()` của combo/nested combo (trong `peekComboResponse` tại `combo.js:486` trước `combo.js:524-539`) → `finalizeOnDisconnect("client_cancel")` + `commitOnClientCancel()` xuyên lên root committer → **đúng 1 dòng** SQLite `status: "client_cancel"` (giữ nguyên `usageCallId`, không ghi trùng khi `flush()`/`accept()`/`discard()` chạy muộn).
  4. **Mốc 4** — Hủy giữa chừng sau khi đã tạo SSE transform và đã `accept()` (kể cả khi chưa có content hoặc mới có input usage, kích qua `createDisconnectAwareStream.cancel()`) → **đúng 1 dòng** SQLite `status: "client_cancel"` có estimated usage.
  - **Không đội buffer `+2000` (`BUFFER_TOKENS`)**: với prompt ngắn (~50 tokens) bị hủy ở Mốc 2/3/4, xác nhận `usageHistory.promptTokens` phản ánh `estimateInputTokens(body)` (~50 tokens), **tuyệt đối không bị cộng `+2000` thành ~2,050 tokens**.
- [ ] **Combo & Fusion failover trên SQLite thực tế** (SSE `emptyFailover`, JSON non-streaming `combo.js:507-515`, forced SSE→JSON `sseToJsonHandler:215,331`, fusion độc lập `combo.js:864-907`, và nested combo / fusion lồng nhau):
  - Ứng viên 1 rỗng bị loại + ứng viên 2 thành công → SQLite chỉ có **đúng 1 dòng usage** cho ứng viên 2 (**0 dòng** cho ứng viên 1 dù `flush()` chạy trước `cancel()`).
  - **Pass-through SSE sau `accept()` / `promote()`**: combo trả SSE stream (`combo.js:529`), fusion judge hoặc single-model SSE (`combo.js:901,907`), và nested combo trả SSE stream — nơi `streamingHandler.js:155` gọi `record()` **sau khi** `accept()`/`promote()` đã chạy → xác nhận cả panel entries lẫn dòng stream kết thúc sau đó đều được commit đủ xuống SQLite (không bị kẹt trong `pendingEntries[]`).
  - **Fusion thành công**: mỗi lượt panel chạy xong + lượt judge (hoặc model duy nhất thành công) tạo đủ từng dòng SQLite riêng nhờ `usageCallId` độc lập (không bị gộp dedup).
  - **Fusion nhánh biên (`panel.length === 1` & `answers.length === 0` `503`)**: `panel.length === 1` commit đúng 1 dòng khi thành công / `0` dòng khi rỗng; `answers.length === 0` trả `503` và gọi `discard()` ghi **0 dòng DB** dù panel trước đó trả JSON rỗng/không parse được.
  - **Nested combo / fusion nằm trong nested combo bị combo ngoài `discard()`**: ghi **0 dòng DB**.
- [ ] **Gemini embeddings (`prompt_tokens: 0`)**:
  - Restricted `enforce` → ghi estimated input tokens + `usageCallId` độc lập.
  - **Localhost** → không ghi (`tests/unit/embedding-usage-persistence.test.js` pass).
- [ ] **`MAX_INFLIGHT_PER_KEY` & chống gộp dedup**:
  - Chat + embeddings dùng chung key qua `globalThis` (đạt ngưỡng trả từ chối đúng).
  - **2 request độc lập giống nhau trong cùng 1 millisecond** tạo **đúng 2 dòng** trong `usageHistory` & cộng **2 lần** `usageDaily` (nhờ `usageCallId`).
  - **Giữ slot xuyên suốt SSE streaming (không nhả sớm lúc TTFB)**: mở 1 SSE stream chậm với `MAX_INFLIGHT_PER_KEY=1` → trong khi stream đang chạy (sau khi `handleChat()` đã trả `Response`), request thứ 2 dùng cùng key **phải bị từ chối**; chỉ sau khi stream kết thúc/hủy **và** DB ghi chậm hoàn tất `await` persistence, slot mới được nhả cho request kế tiếp.
  - Client disconnect → nhả slot sạch sẽ sau `await` persistence.
  - Lỗi ghi DB → **không bị nuốt ở `usageRepo.js:313-315`**, ghi cảnh báo ra `<DATA_DIR>/logs/ingress-audit.jsonl`, và vẫn nhả slot sạch sẽ trong `finally`.

**Lệnh nghiệm thu đầy đủ sau Phase 5B (toàn bộ bộ test regression):**
```bash
cd tests && npx vitest run \
  unit/restricted-ingress/ \
  unit/dashboard-guard.test.js \
  unit/custom-server-peer-headers.test.js \
  unit/local-request-peer-trust-3294.test.js \
  unit/key-access.test.js \
  unit/key-access-handlers.test.js \
  unit/embedding-usage-persistence.test.js \
  unit/request-details-redaction.test.js \
  unit/standalone-assets.test.js \
  unit/security-audit.test.js
```
