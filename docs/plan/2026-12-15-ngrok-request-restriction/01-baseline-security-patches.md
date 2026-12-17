---
title: Phase 1 — Bản vá bảo mật nền toàn cục & nền tảng HTTP/DB
status: completed
phase: 1
depends_on: []
master: ./README.md
created: 2026-12-15
updated: 2026-12-16
---

# Phase 1: Bản vá bảo mật nền toàn cục & nền tảng HTTP/DB

> Thuộc [Master Plan: Hạn chế request từ `*.ngrok-free.dev`](./README.md).
> **Phụ thuộc:** Không có — có thể triển khai và merge thành commit/PR tiên quyết độc lập trước mọi phase còn lại.

## 1. Mục tiêu & Phạm vi

Vá trước các lỗ hổng bảo mật nền hiện hữu trước khi mở tunnel public, đồng thời chuẩn bị sẵn hằng số HTTP `413`/`415` và khả năng lưu `usageCallId`/`status`/`throwOnError` ở `usageRepo.js` cho các phase sau.

**Nguyên tắc bất biến:**
- Không thay đổi hành vi nghiệp vụ hợp lệ trên `http://localhost:20128/v1`.
- Giữ nguyên `x-9r-real-ip` trong `requestDetailsRepo.js` để không làm vỡ [`tests/unit/custom-server-peer-headers.test.js:84`](../../../tests/unit/custom-server-peer-headers.test.js#L84).
- Mọi tính năng mới ở `usageRepo.js` (`usageCallId`, `status`, `throwOnError`) phải tương thích ngược 100% với caller hiện tại.

---

## 2. Chi tiết thay đổi

### 2.1. Đóng lỗ hổng `/systemone` không auth & log raw `Cookie`
- [ ] **`src/dashboardGuard.js`** ([`L38`](../../../src/dashboardGuard.js#L38)):
  - Bổ sung `"/systemone"` vào `PUBLIC_PREFIXES` để vá lỗ hổng gọi `POST /systemone` không auth từ xa (đặc biệt quan trọng trong giai đoạn chạy `RESTRICTED_INGRESS_MODE=log`).
- [ ] **`src/proxy.js`** ([`L36`](../../../src/proxy.js#L36)):
  - Xóa dòng log raw `Cookie` (`cookies.slice(0, 80)`), chỉ log cờ boolean `hasMimoCookie: false`.

### 2.2. Vệ sinh header nhạy cảm ở ranh giới outbound MiMo
- [ ] **`src/lib/mimoLoginSession.js`** (`STRIP_UPSTREAM_HEADERS`, [`L535-L565`](../../../src/lib/mimoLoginSession.js#L535-L565)):
  - Hiện tại `proxyAccountRequest()` duyệt trực tiếp `req.headers` để gửi ra upstream `account.xiaomi.com`.
  - Loại bỏ toàn bộ header xác thực/nội bộ (`x-api-key`, `x-goog-api-key`, và mọi header bắt đầu bằng `x-9r-`) tại vòng lặp lọc header để không bao giờ lọt ra upstream bên thứ ba ở cả 3 mode (`off`/`log`/`enforce`).

### 2.3. Redact toàn cục header & query `?key=` trên log URL và `requestDetailsRepo`
- [ ] **`open-sse/utils/requestLogger.js`** ([`L72-L94`](../../../open-sse/utils/requestLogger.js#L72-L94), [`L160`](../../../open-sse/utils/requestLogger.js#L160), [`L173`](../../../open-sse/utils/requestLogger.js#L173), [`L250`](../../../open-sse/utils/requestLogger.js#L250)):
  - Export `createNoOpLogger` tại dòng 94 (chuẩn bị cho [Phase 4](./04-layer4-redaction.md)).
  - Bật lại và mở rộng `maskSensitiveHeaders()` tại dòng 72–91 (bao gồm `logProviderResponse` ở dòng 173).
  - Cắt query string (`?key=<upstream_key>`) trước khi log URL upstream tại dòng 160 và 250.
- [ ] **`open-sse/handlers/chatCore.js`** ([`L525`](../../../open-sse/handlers/chatCore.js#L525)):
  - Cắt query string (`?key=<upstream_key>`) khỏi URL upstream trước khi log.
- [ ] **`open-sse/utils/proxyFetch.js`** ([`L401, L417`](../../../open-sse/utils/proxyFetch.js#L401-L417)) & **`open-sse/executors/base.js`** ([`L155`](../../../open-sse/executors/base.js#L155)):
  - Cắt query string (`?key=<upstream_key>`) khỏi URL upstream trong cảnh báo TLS fallback (`proxyFetch.js:401`), stale-socket debug (`proxyFetch.js:417`), và `dbg("FETCH", ...)` (`base.js:155`).
- [ ] **`src/lib/db/repos/requestDetailsRepo.js`** ([`L67-L106`](../../../src/lib/db/repos/requestDetailsRepo.js#L67-L106), defense-in-depth):
  - Bổ sung vào `sensitiveKeys` đúng các mẫu nhạy cảm: `"secret"`, `"x-9r-ingress"`, `"x-9r-restricted"`, `"x-9r-forwarded-host"`, `"cookie"`, `"set-cookie"`.
  - **Tuyệt đối giữ nguyên `x-9r-real-ip`** để bảo toàn [`tests/unit/custom-server-peer-headers.test.js:84`](../../../tests/unit/custom-server-peer-headers.test.js#L84).
  - Áp dụng sanitize headers + cắt query string trên `endpoint`/`url` cho cả **4 sub-object** (`request`, `providerRequest`, `providerResponse`, `response`) **TRƯỚC khi gọi `truncateField()` (`L67-73`)** để không bao giờ rò secret/`?key=` vào chuỗi `_preview` 200 ký tự.

### 2.4. Khắc phục `AUDIT-002` & nâng cấp nền tảng `usageRepo.js`
- [ ] **`src/lib/db/repos/usageRepo.js`** & **`src/lib/db/repos/apiKeysRepo.js`**:
  - **Sửa `AUDIT-002` (`usageRepo.js:93-95,511-525,569,644`) kèm đồng bộ `checkKeyLimits` (`apiKeysRepo.js:110-119`) & Usage Dashboard**:
    - Tại [`usageRepo.js:93-95`](../../../src/lib/db/repos/usageRepo.js#L93-L95): loại bỏ raw `apiKey` khỏi **cả khóa `akModelKey` (`L94`) lẫn trường `meta.apiKey` (`L95`)** trong `usageDaily.data` — thay bằng **định danh ổn định dạng hash/opaque** (`apiKeyId`, vd. `sha256(apiKey).slice(0, 16)` hoặc DB key `id`) và lưu kèm `apiKeyMasked` trong `meta`.
    - Tại `getUsageStats()` ([`usageRepo.js:507-525`](../../../src/lib/db/repos/usageRepo.js#L507-L525)): đánh chỉ mục `apiKeyMap` theo **cùng định danh hash/opaque `apiKeyId`** (kèm fallback raw key cho các dòng `usageDaily` cũ) và chuẩn hóa **cả khóa object `akKey` lẫn trường `ak.apiKey`** sang `apiKeyId` trước khi gán `stats.byApiKey[normalizedKey]` — vừa không lộ raw key lịch sử ra API/dashboard, vừa bảo toàn chính xác `keyName` và `apiKeyMasked` hiển thị trên Usage Dashboard.
    - **Ranh giới bắt buộc với `getApiKeyPeriodUsage()` ([`src/lib/db/repos/apiKeysRepo.js:110-119`](../../../src/lib/db/repos/apiKeysRepo.js#L110-L119))**: hàm này đang truy vấn `SELECT ... FROM usageHistory WHERE apiKey = ?` (so khớp bằng giá trị key lưu trong `usageHistory.apiKey`). Nếu giữ nguyên `usageHistory.apiKey` hoặc chuyển `usageHistory.apiKey` sang định danh opaque/hash thì **phải cập nhật đồng bộ `getApiKeyPeriodUsage()` trong cùng commit** để `checkKeyLimits` không bị đọc nhầm `0` chi tiêu và mất kiểm soát hạn mức!
  - **Hỗ trợ `requestId` + `usageCallId` chống gộp dedup (`L259-L280`, `L289`)**:
    - Lưu cả `requestId` (tương quan HTTP request) và `usageCallId` (duy nhất cho từng lượt gọi upstream tính phí) vào cột `meta` JSON (`L289`).
    - Tại truy vấn dedup `L259-L280`: khi `entry.usageCallId` có mặt, **chỉ dedup khi trùng đúng `meta.usageCallId`** (không gộp theo `timestamp + tokens`) — đảm bảo 2 request độc lập giống hệt nhau trong cùng 1 millisecond lẫn các lượt panel + judge trong cùng 1 fusion request luôn tạo đủ từng dòng `usageHistory` và cộng đủ vào `usageDaily`.
    - **Tránh full-table scan trong transaction đồng bộ `better-sqlite3`**: [`src/lib/db/schema.js:136-140`](../../../src/lib/db/schema.js#L136-L140) hiện chỉ có index trên `timestamp DESC`, `provider`, `model`, `connectionId`, `(apiKey, timestamp)` (chưa có index trên `meta`). Do đó truy vấn dedup theo `json_extract(meta, '$.usageCallId') = ?` phải kết hợp cửa sổ thời gian gần (vd. `timestamp >= windowStart` 15 phút để tận dụng `idx_uh_ts`) **hoặc** bổ sung partial index `CREATE INDEX IF NOT EXISTS idx_uh_call_id ON usageHistory(json_extract(meta, '$.usageCallId')) WHERE json_extract(meta, '$.usageCallId') IS NOT NULL` tại `src/lib/db/schema.js`.
  - **Hỗ trợ truyền & lưu `entry.status` (`L288`)** (vd. `"success"`, `"client_cancel"`).
  - **Không nuốt âm thầm lỗi DB (`L313-L315`)**: khi caller truyền `{ throwOnError: true }` (hoặc trả `{ ok: false, error }`), trả/ném lỗi ra để caller ở [Phase 5B](./05b-layer3-billing-and-inflight.md) ghi cảnh báo vào `ingress-audit.jsonl` (caller cũ không truyền option vẫn giữ hành vi cũ).
- [ ] **`tests/unit/security-audit.test.js`** ([`L36-L65`](../../../tests/unit/security-audit.test.js#L36-L65)):
  - Cập nhật **toàn bộ block kiểm thử `AUDIT-002` (`L36-65`, gồm cả regex cứng `L47-53` lẫn `L55-64`)** sang kiểm thử hành vi (xác minh `usageDaily` cũ không lộ raw key, 2 key khác nhau có cùng prefix/suffix không bị gộp nhầm, `keyName`/`apiKeyMasked` vẫn hiển thị đúng, và `checkKeyLimits` vẫn chặn `429`).

### 2.5. Chuẩn hóa hằng số HTTP `408`, `413` & `415`
- [ ] **`open-sse/config/runtimeConfig.js`**:
  - Bổ sung `HTTP_STATUS.PAYLOAD_TOO_LARGE = 413` và `HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE = 415` (`HTTP_STATUS.REQUEST_TIMEOUT = 408` đã có sẵn tại [`L9`](../../../open-sse/config/runtimeConfig.js#L9)).
- [ ] **`open-sse/config/errorConfig.js`**:
  - Cấu hình đầy đủ **`408`, `413` và `415`** trong `ERROR_TYPES` và `DEFAULT_ERROR_MESSAGES` (nếu thiếu, `new Response(..., { status: undefined })` sẽ âm thầm trả về **`200 OK`**).

> **Lưu ý kiểm tra vận hành kèm Phase 1 (trước cutover production):**
> Rà soát pricing thực tế cho **từng `provider/model` thành viên bên trong mọi combo cho phép** tại [`src/lib/db/repos/pricingRepo.js:51`](../../../src/lib/db/repos/pricingRepo.js#L51) (vì `usageRepo.js:139-149` tính cost = `0` nếu thiếu pricing).

---

## 3. Danh sách file chỉnh sửa

- `src/dashboardGuard.js`
- `src/proxy.js`
- `src/lib/mimoLoginSession.js`
- `open-sse/utils/requestLogger.js`
- `open-sse/utils/proxyFetch.js`
- `open-sse/executors/base.js` *(cắt `?key=` tại `L155`)*
- `open-sse/handlers/chatCore.js`
- `src/lib/db/repos/requestDetailsRepo.js`
- `src/lib/db/repos/usageRepo.js`
- `src/lib/db/repos/apiKeysRepo.js` *(nếu đồng bộ khóa tra cứu `getApiKeyPeriodUsage` với `AUDIT-002`)*
- `src/lib/db/schema.js` *(nếu bổ sung partial index `idx_uh_call_id`)*
- `open-sse/config/runtimeConfig.js`
- `open-sse/config/errorConfig.js`
- `tests/unit/security-audit.test.js`
- *(Bổ sung unit tests trong `tests/unit/request-details-redaction.test.js`, `tests/unit/dashboard-guard.test.js` hoặc file test mới tùy nhóm.)*

---

## 4. Kế hoạch Test & Nghiệm thu Phase 1

- [ ] `POST /systemone` từ remote yêu cầu auth (không đi qua không cần key).
- [ ] `src/proxy.js:36` không log raw `Cookie`, chỉ log `hasMimoCookie: false`.
- [ ] **MiMo outbound test**: request kèm `x-9r-peer-token`, `x-9r-ingress-token`, `x-9r-restricted-ingress`, `x-api-key`, `x-goog-api-key` đi qua `proxyAccountRequest()` với mock upstream → xác nhận **0** header nội bộ/auth lọt ra upstream.
- [ ] `requestLogger.js` (`maskSensitiveHeaders()` gồm `L173`, `createNoOpLogger` được export, cắt `?key=` ở `L160, L250`), `chatCore.js:525`, `proxyFetch.js:401,417` và `base.js:155` không làm rò rỉ `?key=` hay authorization/secret header.
- [ ] `requestDetailsRepo.js` sanitize cả 4 sub-object + query string trên `endpoint`/`url` **trước `truncateField()`** (không rò vào `_preview`), **giữ nguyên `x-9r-real-ip`** (`tests/unit/custom-server-peer-headers.test.js:84` pass).
- [ ] `usageRepo.js`:
  - `AUDIT-002` hành vi pass (`security-audit.test.js:36-65`): không còn raw `apiKey` trong `usageDaily.data` (`L94-95`), chuẩn hóa cả `akKey` lẫn `ak.apiKey` của `usageDaily` cũ, bảo toàn đúng `keyName`/`apiKeyMasked` trên `getUsageStats()`, 2 API key khác nhau không đụng định danh, và **test tích hợp xác nhận `checkKeyLimits()` (`getApiKeyPeriodUsage`) vẫn chặn đúng `429`**.
  - 2 lần gọi `saveRequestUsage` giống hệt nhau trong cùng 1 millisecond nhưng khác `usageCallId` tạo **đúng 2 dòng** `usageHistory` và cộng **2 lần** `usageDaily`; gọi trùng cùng `usageCallId` (kể cả lệch vài chục ms) mới bị dedup; xác nhận truy vấn dedup dùng index (`EXPLAIN QUERY PLAN` không full-table scan trên bảng lớn).
  - Lưu đúng `entry.status` và ném/báo lỗi khi `{ throwOnError: true }` gặp lỗi DB.
- [ ] `HTTP_STATUS.REQUEST_TIMEOUT === 408`, `HTTP_STATUS.PAYLOAD_TOO_LARGE === 413`, `HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE === 415` và helper tạo error response trả đúng mã `408`/`413`/`415` (không trả `200`).

**Lệnh nghiệm thu Phase 1:**
```bash
cd tests && npx vitest run \
  unit/dashboard-guard.test.js \
  unit/custom-server-peer-headers.test.js \
  unit/request-details-redaction.test.js \
  unit/security-audit.test.js \
  unit/embedding-usage-persistence.test.js
```
