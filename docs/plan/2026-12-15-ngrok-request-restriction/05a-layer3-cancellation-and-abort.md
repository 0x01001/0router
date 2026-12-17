---
title: Phase 5A — Tầng 3B (phần 1): Cancellation đồng nhất, abortableSleep & FUSION_PANEL_CANCELLED
status: completed
phase: 5a
depends_on: [3, 4]
master: ./README.md
created: 2026-12-15
updated: 2026-12-16
---

# Phase 5A: Tầng 3B (phần 1) — Cancellation đồng nhất, `abortableSleep` & `FUSION_PANEL_CANCELLED`

> Thuộc [Master Plan: Hạn chế request từ `*.ngrok-free.dev`](./README.md).
> **Phụ thuộc:** [Phase 3](./03-layer2-and-layer3-policy-guard.md) và [Phase 4](./04-layer4-redaction.md).
> **Tiếp nối:** [Phase 5B — Deferred Billing (`usageCommitter`), 4 mốc `client_cancel` & `MAX_INFLIGHT_PER_KEY`](./05b-layer3-billing-and-inflight.md).

## 1. Mục tiêu & Phạm vi

Xây dựng cơ chế hủy kết nối (cancellation) đồng nhất trên toàn bộ đường fetch, retry, backoff, account fallback, combo fallback và fusion panel để khi client ngắt kết nối (cả `AbortError` lẫn **`ResponseAborted`** của Next.js 16) trên restricted ingress (`isEnforceRestricted`), mọi cuộc gọi upstream và vòng backoff đều dừng ngay lập tức — đồng thời tách biệt rạch ròi giữa client disconnect với hủy panel thừa nội bộ của fusion (`FUSION_PANEL_CANCELLED`).

**Nguyên tắc phạm vi:**
- Chỉ kích hoạt hành vi hủy bổ sung cho `isRestrictedIngress && mode === "enforce"` (hoặc truyền `signal` an toàn, không đổi hành vi khi `signal` không bị abort) để bảo toàn 100% hợp đồng `http://localhost:20128/v1`.
- Phase 5A tập trung thuần vào **signal propagation & control flow**; phần ghi usage `client_cancel` và `usageCommitter` sẽ gắn lên trên nền tảng signal này ở [Phase 5B](./05b-layer3-billing-and-inflight.md).

---

## 2. Chi tiết thay đổi

### 2.1. Helper cancellation đồng nhất — `open-sse/utils/abortUtils.js` (tạo mới)
*(Đặt trong `open-sse/utils/` để `open-sse/*` import trực tiếp — giữ ranh giới `open-sse/` độc lập, không import ngược `@/` từ `src/`.)*
- [ ] **Tạo `open-sse/utils/abortUtils.js`**:
  - `abortableSleep(ms, signal)`: chờ tối đa `ms` ms nhưng reject/resolve ngay lập tức khi `signal?.aborted` (cleanup timer và listener `abort` sạch sẽ, không leak listener).
  - `isClientAbortError(err, clientSignal)`: nhận diện đồng nhất:
    - `err?.name === "ResponseAborted"` (Next.js 16)
    - `err?.name === "AbortError"`
    - `clientSignal?.aborted === true`
  - Hằng số/symbol lý do hủy panel nội bộ: `FUSION_PANEL_CANCELLED`.

### 2.2. Truyền `clientSignal` & thay thế toàn bộ vòng backoff bằng `abortableSleep(ms, signal)`
Quy ước chung: kết hợp `request.signal` (`clientSignal`) với timeout/internal controller và truyền xuyên suốt qua **tất cả** các điểm fetch & backoff; mọi vòng backoff trong `open-sse/executors/*` đều dùng `abortableSleep(ms, signal)` và kiểm tra `signal?.aborted` trước mỗi attempt:

- [ ] **`open-sse/handlers/chatCore.js`** ([`L193, L445, L463`](../../../open-sse/handlers/chatCore.js#L445)): truyền signal kết hợp vào executor fetch (`L445`), `refreshWithRetry` sau `401/403` (`L463`), và `prefetchRemoteImages` (`L193`, ở các nhánh không skip); dừng ngay khi `isClientAbortError`.
- [ ] **`open-sse/executors/base.js`** ([`L124, L199`](../../../open-sse/executors/base.js#L124)): thay `setTimeout` backoff ở L124 bằng `abortableSleep(ms, signal)` và tôn trọng `signal` ở L199.
- [ ] **`open-sse/executors/codex.js`** ([`L378-L413`](../../../open-sse/executors/codex.js#L378-L413)): kiểm tra `signal?.aborted` trước mỗi attempt và dùng `abortableSleep` ở mọi vòng backoff.
- [ ] **`open-sse/executors/commandcode.js`** ([`L53`](../../../open-sse/executors/commandcode.js#L53)): kiểm tra `signal?.aborted` trước mỗi attempt và dùng `abortableSleep` ở backoff.
- [ ] **`open-sse/executors/kiro.js`** ([`L461`](../../../open-sse/executors/kiro.js#L461)): kiểm tra `signal?.aborted` trước mỗi attempt và dùng `abortableSleep` ở backoff.
- [ ] **`open-sse/executors/cursor.js`** ([`L814`](../../../open-sse/executors/cursor.js#L814)): kiểm tra `signal?.aborted` trước mỗi attempt và dùng `abortableSleep` ở backoff.
  *(Phạm vi executor: 5 executor cốt lõi trên phủ toàn bộ combo dịch/summary/chat chính. Các web-scraping/polling executor ít dùng như `chatgpt-web/*`, `gemini-web/*`, `muse-web.js`, `uc-web.js`, `veoaifree-web.js` nằm ngoài phạm vi đợt này; nếu sau này đưa vào combo restricted phải áp cùng quy ước `abortableSleep`.)*
- [ ] **`open-sse/services/tokenRefresh.js`** ([`L274-L287`](../../../open-sse/services/tokenRefresh.js#L274-L287)): truyền `signal` vào `refreshWithRetry(refreshFn, maxRetries, log, signal)` và dùng `abortableSleep` ở backoff.
- [ ] **`open-sse/handlers/embeddingsCore.js`** ([`L83, L104, L118-L122`](../../../open-sse/handlers/embeddingsCore.js#L83)) & **`src/sse/handlers/embeddings.js`**: kết hợp `request.signal` với `AbortSignal.timeout(FETCH_CONNECT_TIMEOUT_MS)` và truyền xuống **cả `fetch` đầu (`L83`), `refreshWithRetry` sau `401/403` (`L104`), lẫn `fetch` retry sau refresh (`L118-122`, hiện chưa có cả `signal` lẫn timeout)**.
- [ ] **`src/sse/handlers/chat.js`** ([`L282`](../../../src/sse/handlers/chat.js#L282)): kết hợp `request.signal` để dừng ngay vòng account fallback khi `isClientAbortError`.
- [ ] **`open-sse/services/combo.js`** ([`L22, L486, L618`](../../../open-sse/services/combo.js#L618)) & **`open-sse/services/emptyFailover.js`** ([`L152-L197`](../../../open-sse/services/emptyFailover.js#L152-L197)):
  - Dùng `abortableSleep` ở backoff fallback (`combo.js:618`) và dừng vòng combo ngay khi `clientSignal.aborted`.
  - **Truyền `clientSignal` vào `peekComboResponse(result, log, clientSignal)` (`combo.js:22,486`) và `peekStreamForContent(body, { deadlineMs, signal })` (`emptyFailover.js:152-197`)**: khi `signal.aborted` trong lúc đang peek (Mốc 3), lập tức gọi `reader.cancel("client_cancel")` (kích `createDisconnectAwareStream.cancel()` → `finalizeOnDisconnect("client_cancel")`) và thoát `peekComboResponse` ngay lập tức (không treo chờ `EMPTY_PEEK_DEADLINE_MS` 45s và không fail-open sang `outcome: "content"` → gọi nhầm `accept()`).
- [ ] **`open-sse/utils/streamHandler.js`** ([`L48-L54, L77`](../../../open-sse/utils/streamHandler.js#L48-L54)): đảm bảo nhận diện `ResponseAborted` nhất quán với `isClientAbortError` (`L77`); khi `isEnforceRestricted === true`, **bỏ delay `500ms`** ở `handleDisconnect()` (`L49-51`) để `abortController.abort()` hủy fetch upstream ngay lập tức khi client ngắt kết nối.

### 2.3. Tách biệt client disconnect vs hủy panel fusion nội bộ
- [ ] **`open-sse/services/combo.js`** ([`L762-L804`](../../../open-sse/services/combo.js#L762-L804)):
  - Mỗi panel trong `collectPanel` nhận một `panelController` con liên kết với `clientSignal`.
  - Khi `collectPanel` chốt (đủ quorum + grace hoặc hard timeout): abort các panel thừa bằng lý do riêng **`FUSION_PANEL_CANCELLED`** — **chỉ** dừng các panel thừa, **không** đánh dấu `client_cancel`, **không** hủy bước judge.
  - Ngược lại, nếu **`clientSignal.aborted === true`**: abort toàn bộ panel, bỏ qua bước judge và phân loại đúng là `client_cancel` (làm đầu vào chính xác cho `usageCommitter` ở Phase 5B).

---

## 3. Danh sách file tạo mới / chỉnh sửa

**Tạo mới:**
- `open-sse/utils/abortUtils.js` *(chứa `abortableSleep`, `isClientAbortError`, `FUSION_PANEL_CANCELLED` — giữ ranh giới `open-sse/` không import `@/` từ `src/`)*
- `tests/unit/restricted-ingress/layer3-cancellation-billing.test.js` *(suite Phase 5A, mở rộng thêm Phase 5B)*

**Chỉnh sửa:**
- `open-sse/handlers/chatCore.js`
- `open-sse/executors/base.js`
- `open-sse/executors/codex.js`
- `open-sse/executors/commandcode.js`
- `open-sse/executors/kiro.js`
- `open-sse/executors/cursor.js`
- `open-sse/services/tokenRefresh.js`
- `open-sse/handlers/embeddingsCore.js`
- `src/sse/handlers/chat.js`
- `src/sse/handlers/embeddings.js`
- `open-sse/services/combo.js`
- `open-sse/services/emptyFailover.js`
- `open-sse/utils/streamHandler.js`

---

## 4. Kế hoạch Test & Nghiệm thu Phase 5A

- [ ] **Kích hoạt bằng cả `AbortError` lẫn `ResponseAborted` (Next.js 16)**:
  - `abortableSleep(ms, signal)` thoát ngay lập tức khi signal abort và không để lại timer/listener treo.
  - Khi `clientSignal` abort trong lúc đang backoff hoặc giữa các attempt: dừng ngay lập tức trên từng nhánh:
    - `base.js:124,199`
    - `codex.js:378-413`
    - `commandcode.js:53`
    - `kiro.js:461`
    - `cursor.js:814`
    - `tokenRefresh.js:274-287` (gồm cả nhánh gọi từ `chatCore.js:463` và `embeddingsCore.js:104`)
    - `embeddingsCore.js:83,104,118-122` (gồm nhánh `fetch` retry sau token refresh)
    - vòng account fallback (`chat.js:282`)
    - vòng combo fallback (`combo.js:618`) và `peekStreamForContent` (`emptyFailover.js:152-197`, hủy tức thì không chờ deadline 45s)
- [ ] **Tách biệt Fusion panel cancellation (`combo.js:762-804`)**:
  - Đủ quorum + grace hoặc hard timeout: panel thừa bị abort bằng `FUSION_PANEL_CANCELLED`, bước judge vẫn chạy bình thường và **không** bị đánh dấu `client_cancel`.
  - Client disconnect (`clientSignal.aborted === true`): toàn bộ panel bị abort ngay, bước judge bị bỏ qua, và được phân loại đúng là `client_cancel`.
- [ ] **Localhost non-interference**: các luồng thành công/fallback trên `localhost` tiếp tục hoạt động nguyên trạng.

**Lệnh nghiệm thu Phase 5A:**
```bash
cd tests && npx vitest run \
  unit/restricted-ingress/layer3-cancellation-billing.test.js \
  unit/key-access-handlers.test.js \
  unit/embedding-usage-persistence.test.js
```
