# Plan: Lock account theo đúng giờ reset quota (codex + claude)


## Context

Khi Round Robin tắt (fill-first), account A chạm limit thì nhận 429 → `markAccountUnavailable` ghi `modelLock_<model>` → request đó tự chuyển sang B. Các request sau bỏ qua A cho đến khi lock hết hạn. Ba lỗ hổng:

1. Lock bị cắt còn tối đa 30 phút (`MAX_RATE_LIMIT_COOLDOWN_MS`, `open-sse/config/errorConfig.js:42`), dù quota thật reset sau 5 giờ hoặc 7 ngày. Vì vậy cứ 30 phút A lại bị thử trước, nhận 429, mất một round-trip.
2. Lock theo từng model, trong khi quota codex/claude (5h, weekly) dùng chung cho cả account. Đổi model là A lại bị thử trước.
3. Claude hiện **không** đọc được giờ reset: `DefaultExecutor` không có `parseError`, nên 429 chỉ áp backoff (tối đa 5 phút).

Nhà cung cấp đôi khi reset quota sớm, không theo lịch. Vì vậy khi user mở `/dashboard/quota` hoặc bấm refresh quota, giờ lock phải được cập nhật lại theo dữ liệu quota thật: kéo dài, rút ngắn hoặc xoá lock.

Mục tiêu: A chạm limit thì đúng một request bị thử A (vẫn tự chuyển sang B ngay trong request đó). Sau đó mọi model đi thẳng vào B cho đến đúng giờ reset. Quota page luôn đồng bộ lại lock.

## Thay đổi

### 1. Sửa cơ chế lock & bỏ cap 30 phút cho codex + claude
- **`open-sse/services/accountFallback.js` (`isModelLockActive`, dòng 135-140)**:
  - Hiện tại viết `const expiry = connection[key] || connection[MODEL_LOCK_ALL];` nên nếu tồn tại `modelLock_<model>` đã hết hạn (vẫn còn là chuỗi ISO truthy trên DB), toán tử `||` sẽ short-circuit vào timestamp quá hạn và bỏ qua `modelLock___all` đang active.
  - Sửa kiểm tra độc lập cả `connection[key]` và `connection[MODEL_LOCK_ALL]` so với `Date.now()`, trả `true` nếu bất kỳ key nào còn ở tương lai.
- **`src/sse/services/auth.js` (`markAccountUnavailable`, dòng 242-293)**:
  - Tính `const providerId = provider ? resolveProviderId(provider) : null;` ngay đầu hàm và dùng thống nhất khi truy vấn `getProviderConnections({ provider: providerId })` (tránh miss khi caller truyền alias `"cx"`/`"cc"`).
  - Đổi điều kiện `resolveProviderId(provider) === "antigravity"` thành `UNCAPPED_RESET_PROVIDERS = new Set(["antigravity", "codex", "claude"])`. Giữ cap 30 phút cho các provider khác.
  - Thêm guard biên cho `resetsAtMs`: yêu cầu `Number.isFinite(resetsAtMs) && resetsAtMs > Date.now()`, và áp trần an toàn `MAX_UNCAPPED_RESET_MS = 8 * 24 * 60 * 60 * 1000` (8 ngày = cửa sổ weekly + 1 ngày biên) để tránh `RangeError: Invalid time value` hoặc lock bất thường nếu upstream trả sai đơn vị.
  - Thêm tham số thứ 7 `lockAll = false`. Khi `githubResetAtMs || lockAll`, gọi `buildModelLockUpdate(null, cooldownMs)` để ghi `modelLock___all`, tái dùng đúng nhánh GitHub monthly.
  - Nếu key lock mục tiêu trên `conn` đã có expiry ở tương lai dài hơn `newExpiry`, giữ `Math.max(existingMs, newMs)` để 2 request 429 đồng thời không làm rút ngắn lock (vd 7d bị ghi đè thành 5h).
  - Nếu `providerId === "claude"` bị lock 429, xoá entry cache usage của token (gọi helper `invalidateClaudeUsageCache(accessToken)` nếu có token hoặc truyền kèm) để lần mở quota page kế tiếp không đọc cache cũ 5 phút rồi xoá nhầm lock mới.

### 2. Lock cả account khi quota account-wide
- Truyền cờ `lockAll` qua cùng đường với `resetsAtMs`:
  - `executor.parseError(response, bodyText)` trả `{ status, message, resetsAtMs, lockAll }`
  - → `parseUpstreamError` (`open-sse/utils/error.js:59-76`, dòng 73) trả thêm `lockAll`
  - → `createErrorResult(statusCode, message, resetsAtMs, extraHeaders = null, lockAll = false)` (`open-sse/utils/error.js:99-107`) — **giữ `extraHeaders` ở tham số thứ 4**, thêm `lockAll` ở tham số thứ 5 để không phá header passthrough
  - → `open-sse/handlers/chatCore.js`:
    - Sửa nhánh retry sau refresh token 401/403 (dòng 457-461): luôn cập nhật `providerResponse`, `providerUrl`, `providerResponseFormat` khi `retryResult?.response` tồn tại (không chỉ khi `.ok`), để nếu lần retry trả 429 thì không parse nhầm 401/403 cũ và mất `resetsAtMs`/`lockAll`.
    - Truyền `lockAll` tại dòng 474 và 493.
  - → `src/sse/handlers/chat.js:331` truyền `lockAll` vào `markAccountUnavailable`.
- **Codex** (`open-sse/executors/codex.js:391-413`, `parseError` + `src/sse/handlers/chat.js:331`):
  - Khi `usage_limit_reached` có `resetsAtMs` hợp lệ (từ `resets_at` hoặc `resets_in_seconds`), trả thêm `lockAll: true`.
  - Model Review có quota riêng (`code_review_rate_limit`), nên giữ lock theo model. Spark không còn ngoại lệ: registry codex đã gỡ `gpt-5.3-codex-spark` (`open-sse/providers/registry/codex.js:75`). Model không nằm trong `parseError`, nên quyết định ở `chat.js`:
    `const lockAll = Boolean(result.lockAll) && !(resolveProviderId(provider) === "codex" && isCodexReviewModel(model));`
  - Helper `isCodexReviewModel(model)`: kết hợp `getModelQuotaFamily("cx", model) === "review"` (`open-sse/config/providerModels.js:128-131`) và chuẩn hoá tách các hậu tố `(...)`, `[...]`, `-fast` / `-<effort>-fast`, `-(none|minimal|low|medium|high|xhigh)` trước khi kiểm tra `endsWith(CODEX_REVIEW_SUFFIX)` (phủ đủ `gpt-5.6-sol-review(high)`, `gpt-5.6-sol-review-high-fast`, `codex-auto-review`...).
  - *Ghi chú phạm vi:* Khi `modelLock___all` đang active do cạn quota chính, Review trên cùng account cũng bị chặn theo vì `isModelLockActive` luôn kiểm tra `MODEL_LOCK_ALL` (chấp nhận để giữ cơ chế lock/clear nhất quán, không làm `clearAccountError` xoá nhầm `modelLock___all` khi Review thành công).
- **Claude** (`open-sse/executors/default.js`):
  - Override `parseError(response, bodyText)` chỉ chạy khi `this.provider === "claude"` (OAuth Claude Code, không áp cho `anthropic` API key).
  - Guard `response?.status === 429` và `typeof response?.headers?.get === "function"`. Dùng helper parse timestamp dương hữu hạn (`val > 1e12 ? val : val * 1000`, thực tế Anthropic trả Unix epoch seconds) và chỉ chấp nhận mốc `> Date.now()`. Tuyệt đối **không** đọc `anthropic-ratelimit-unified-overage-status` (đã xác minh thực tế header này luôn là `"rejected"` khi org tắt overage kể cả lúc HTTP 200).
  - **Bước 1 — Kiểm tra tường minh 2 window account-wide `5h` trước rồi tới `7d`:**
    - Đọc `anthropic-ratelimit-unified-5h-status` / `anthropic-ratelimit-unified-5h-reset` và `anthropic-ratelimit-unified-7d-status` / `anthropic-ratelimit-unified-7d-reset`.
    - Nếu chỉ `5h-status === "rejected"` (7d không rejected) → `resetsAtMs = 5h-reset`, `lockAll = true` (đợi hết 5h rồi quay lại).
    - Nếu `7d-status === "rejected"` (dù 5h còn hay cũng bị rejected) → `resetsAtMs = max(reset của các window đang rejected)` (= `7d-reset`), `lockAll = true` (tránh mở sớm theo 5h khi 7d vẫn cạn).
    - Nếu window bị rejected nhưng thiếu/không hợp lệ `*-reset` tương ứng, fallback lấy `anthropic-ratelimit-unified-reset` (chỉ khi `> Date.now()`).
  - **Bước 2 — Fallback header tổng (cho quota riêng theo model hoặc response chỉ có bộ unified):**
    - Khi cả `5h-status` và `7d-status` đều không `"rejected"`, kiểm tra `anthropic-ratelimit-unified-status === "rejected"` và `anthropic-ratelimit-unified-reset` (`> Date.now()`).
    - `lockAll = claim === "five_hour" || claim === "seven_day"` từ `anthropic-ratelimit-unified-representative-claim`. Claim theo model (`seven_day_opus`, `seven_day_sonnet`…) thì `lockAll = false` (lock theo model).
  - Nếu cả 2 bước không có `resetsAtMs` hợp lệ ở tương lai (ví dụ 429 không phải unified quota, đã gặp thực tế chỉ trả `x-should-retry: true`) → fallback `super.parseError` (backoff ngắn, không trả `lockAll: true`).
  - Trích `message` từ `JSON.parse(bodyText)?.error?.message || bodyText`.
  - Log mức `info`/`debug` các header `anthropic-ratelimit-*` khi gặp 429 Claude để hỗ trợ xác minh thêm claim thực tế trên 429 cạn quota.

### 3. Đồng bộ lock từ quota page — `src/app/api/usage/[connectionId]/route.js` & `src/sse/services/auth.js`
- **Route & cache/force**:
  - Trong `src/app/api/usage/[connectionId]/route.js` (dòng 183-197): ghi `const fetchStartedAt = Date.now()` trước `getUsageForProvider(...)` (ở cả lần đầu và lần retry sau auth-expired), sau đó gọi `await syncQuotaLocks(connection, usage, { fetchStartedAt })`.
  - Trong `open-sse/services/usage/claude.js`: đính kèm metadata non-breaking `_meta: { fetchedAt, isStale }` (hoặc property tương đương) trên kết quả trả về từ `getClaudeUsage` và export helper xoá `usageCache` cho token.
  - Trong `src/app/(dashboard)/dashboard/usage/components/ProviderLimits/index.js:552`: sửa nút "Refresh all" truyền `{ force }` vào `fetchQuota(conn.id, conn.provider, { force })` (tránh nhận cache 5 phút của Claude khi user bấm Refresh all).
- **Hàm `syncQuotaLocks(connection, usage, { fetchStartedAt } = {})` đặt cạnh `markAccountUnavailable` trong `src/sse/services/auth.js`**:
  - Chỉ chạy cho `providerId` là `codex` hoặc `claude`.
  - Bỏ qua khi `usage?.quotas` không phải plain object hoặc rỗng (`Object.keys(usage.quotas).length === 0`), hoặc với Claude mà `usage.plan !== "Claude Code"` (chặn soft-failure `{ message }`, `quotas: {}`, và payload fallback `getClaudeUsageLegacy` raw org JSON).
  - Đọc lại bản ghi mới nhất từ DB: `const freshConn = await getProviderConnectionById(connection.id)` để tránh race condition với chat request chạy song song trong lúc chờ mạng `getUsageForProvider`.
  - Guard lỗi khác 429: nếu `freshConn.errorCode != null && Number(freshConn.errorCode) !== 429`, thoát sớm — giữ nguyên lock 401/403/5xx.
  - Tính `effectiveFetchedAt = usage?._meta?.fetchedAt ?? fetchStartedAt ?? Date.now()` và `canClearOrShorten = !usage?._meta?.isStale && (!freshConn.lastErrorAt || effectiveFetchedAt >= Date.parse(freshConn.lastErrorAt))`. Dữ liệu `stale` hoặc cũ hơn `freshConn.lastErrorAt` **không bao giờ** được xoá hay rút ngắn lock đang có.
  - **Gom window theo từng scope** trước khi tính 3 giá trị `hasData` (có ít nhất 1 window đúng tên với `remaining` là số hữu hạn), `isExhausted`, và `maxFutureResetAt`:
    - **Scope account-wide** (codex `session` + `weekly` và `usage.limitReached === true`; claude `session (5h)` + `weekly (7d)`):
      - Nếu `isExhausted && maxFutureResetAt`: đặt `modelLock___all = new Date(maxFutureResetAt).toISOString()` kèm `errorCode: 429`, `testStatus: "unavailable"`, `lastError: freshConn.lastError || "Quota exhausted"`, `lastErrorAt: freshConn.lastErrorAt || new Date().toISOString()` (giữ đối xứng để lock do `syncQuotaLocks` tự tạo có thể tự mở lại sau khi reset sớm và UI hiển thị đúng `unavailable`).
      - Nếu `isExhausted` nhưng `maxFutureResetAt` là `null`/quá khứ: giữ nguyên lock hiện có, không xoá.
      - Nếu `hasData && !isExhausted && canClearOrShorten` và `freshConn.modelLock___all` đang tồn tại với `Number(freshConn.errorCode) === 429`: đặt `modelLock___all: null` trong patch. *(Lưu ý: KHÔNG gọi `clearAccountError(id, conn, null)` vì `auth.js:315` chặn bằng `if (model && k === "modelLock___all")` nên không xoá được `modelLock___all` còn hạn.)*
    - **Scope theo model** (chỉ cập nhật hoặc xoá các key `modelLock_<id>` **đã tồn tại** trên `freshConn`, không tự tạo lock mới):
      - Codex: gom cặp `review_session` + `review_weekly` (kèm `usage.reviewLimitReached === true`) cho các lock model review (dùng helper `isCodexReviewModel`).
      - Claude: duyệt các key `weekly <name> (7d)` ngoại trừ các bucket không phải model (`oauth_apps`, `cowork`, `overage_included`, `omelette` — đã xác minh có trong payload `/api/oauth/usage` thực tế); chuẩn hoá lowercase/dấu cách để khớp `modelLock_<id>`.
      - Áp cùng quy tắc `isExhausted && maxFutureResetAt` (cập nhật) / `hasData && !isExhausted && canClearOrShorten` + `Number(freshConn.errorCode) === 429` (đặt `null`).
  - Dọn kèm mọi `modelLock_*` đã hết hạn (`<= now`) trong cùng patch.
  - Tính danh sách `modelLock_*` còn active trên `freshConn` sau khi áp patch. **Chỉ** thêm `{ testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 }` khi không còn lock active nào (vì ghi `testStatus: "active"` sẽ kích hoạt `resetHealthStateOnActivation` ở `src/lib/db/repos/connectionsRepo.js:15-33` xoá toàn bộ `modelLock_*` trên DB).
  - Chỉ gọi `updateProviderConnection` khi patch thực sự có thay đổi.
  - Lỗi trong `syncQuotaLocks` bị nuốt (`try/catch`, `log.warn`) để quota page vẫn trả usage bình thường.
  - *Giới hạn đã biết:* DB lưu 1 `errorCode` chung cho cả connection, nên nếu trộn lock 429 dài hạn của model A với lỗi 5xx/401 mới của model B thì `syncQuotaLocks` sẽ không chạm vào account cho tới khi lỗi khác hết/được xử lý.

### 4. Reset credit thủ công (`claude-reset`, `codex-reset-credits`)
- Trong `open-sse/services/usage/claude.js` (`consumeClaudeResetGrant`, dòng 209): gọi thêm `oauthCooldown.delete(accessToken)` bên cạnh `usageCache.delete(accessToken)` (và cho `force === true` bypass `oauthCooldown` trong `fetchClaudeUsageRaw`, dòng 65-68) để lượt refresh `?force=1` ngay sau khi reset không bị kẹt bởi cooldown 3 phút của endpoint usage.
- Khi `POST /api/usage/[connectionId]/claude-reset` hoặc `codex-reset-credits` trả thành công, xoá luôn lock 429 account-wide ở phía server (hoặc để UI gọi `?force=1` đồng bộ lại — ưu tiên xoá trực tiếp ở server để phủ cả trường hợp gọi API trực tiếp và Codex `authType === "access_token"` vốn không gọi được `GET /api/usage/[connectionId]`).

### 5. UI hiển thị cooldown dài (> 30 phút)
- `src/shared/components/UnlockButton.js:16-23`: cập nhật `formatRemaining` để format ngày/giờ gọn (vd `7d 0h`, `5h 12m`) thay vì `10080m 0s`, thống nhất với `ProviderLimits/utils.js`.
- `src/app/(dashboard)/dashboard/providers/[id]/ConnectionRow.js:91-105` và `src/app/(dashboard)/dashboard/providers/components/ConnectionsCard.js:62-76`: lọc timestamp `> Date.now()` khi tính `modelLockUntil` truyền cho `<CooldownTimer>`, tránh nhận timestamp `modelLock_<model>` hết hạn khi `modelLock___all` đang active.

### Ngoài phạm vi đợt này
- `src/shared/services/quotaAutoPing.js:211-221` (nếu cần tự mở khoá sớm theo chu kỳ auto-ping sẽ làm ở follow-up riêng).
- `open-sse/handlers/imageGenerationCore.js:158` / `src/sse/handlers/imageGeneration.js:131` (luồng tạo ảnh Codex).

## File chính
- `open-sse/services/accountFallback.js`: sửa `isModelLockActive` (kiểm tra độc lập `modelLock_<model>` và `modelLock___all`)
- `src/sse/services/auth.js`: `markAccountUnavailable` (chuẩn hoá `providerId`, bỏ cap + trần 8 ngày, `lockAll`, `Math.max` expiry, invalidate Claude usage cache) và hàm mới `syncQuotaLocks`
- `src/sse/handlers/chat.js`: truyền `lockAll` (kèm `isCodexReviewModel`)
- `open-sse/utils/error.js`, `open-sse/handlers/chatCore.js`: truyền `lockAll` (tham số thứ 5 của `createErrorResult`, sửa nhánh retry 401/403)
- `open-sse/executors/codex.js`, `open-sse/executors/default.js`: `parseError`
- `open-sse/services/usage/claude.js`: `_meta: { fetchedAt, isStale }`, invalidate cache, clear `oauthCooldown` khi reset
- `src/app/api/usage/[connectionId]/route.js`: truyền `fetchStartedAt`, gọi `syncQuotaLocks`
- `src/app/api/usage/[connectionId]/claude-reset/route.js`, `codex-reset-credits/route.js`: mở lock 429 sau khi reset thành công
- `src/app/(dashboard)/dashboard/usage/components/ProviderLimits/index.js`: truyền `{ force }` ở "Refresh all"
- `src/shared/components/UnlockButton.js`, `ConnectionRow.js`, `ConnectionsCard.js`: format cooldown ngày/giờ và lọc lock hết hạn
- Tái dùng: `buildModelLockUpdate`, `isModelLockActive`, `MODEL_LOCK_ALL`, `getModelQuotaFamily`, `updateProviderConnection`, `getProviderConnectionById`
- Không đổi: `MAX_RATE_LIMIT_COOLDOWN_MS` (vẫn dùng cho provider khác), logic fill-first/round-robin.

## Test (vitest, theo mẫu `tests/unit/github-monthly-usage-lock.test.js`)
File mới `tests/unit/quota-reset-lock.test.js`:
- `isModelLockActive`: tồn tại `modelLock_<model>` đã hết hạn cùng `modelLock___all` đang active (và lock model hết sớm hơn `modelLock___all`) → vẫn trả `true`.
- Codex 429 `usage_limit_reached` có `resets_at` (hoặc fallback `resets_in_seconds`) sau 5 giờ → `modelLock___all` = đúng giờ reset, không bị cắt 30 phút; 429 khác `usage_limit_reached` → chỉ lock theo model.
- Codex Review (`codex-auto-review`, `gpt-5.6-sol-review(high)`, `gpt-5.6-sol-review-high-fast`, `gpt-6.2-sol-review`) → chỉ lock theo model.
- Claude OAuth 429:
  - Chỉ `5h-status: rejected` (`7d-status: allowed`) → `modelLock___all` = `5h-reset`.
  - Chỉ `7d-status: rejected` hoặc cả `5h-status: rejected` + `7d-status: rejected` → `modelLock___all` = `max(5h-reset, 7d-reset)` (= `7d-reset`), kể cả khi `representative-claim` lạ.
  - Không có `5h`/`7d` rejected nhưng có `unified-status: rejected` + `unified-reset`: claim `five_hour`/`seven_day` → `modelLock___all`; claim `seven_day_opus` → lock theo model.
  - `overage-status: rejected` nhưng `unified-status`/`5h-status`/`7d-status` không `rejected`, hoặc thiếu/quá khứ/NaN reset, non-429, 429 chỉ có `x-should-retry: true` → fallback backoff (không trả `lockAll: true`).
  - `anthropic` (API key) không chạy Claude `parseError` và vẫn bị cap 30 phút.
- Guard biên: `resetsAtMs` vượt trần / `Infinity` / `NaN` không gây `RangeError`; 2 request 429 liên tiếp không làm rút ngắn `modelLock___all` 7d xuống 5h.
- Provider khác (ví dụ `glm`) có `resetsAtMs` 5 giờ → vẫn bị cap 30 phút.
- `chatCore.js`: retry sau refresh token 401/403 nhận 429 mới → parse và trả đúng `resetsAtMs`/`lockAll` của 429; `createErrorResult` giữ nguyên `extraHeaders` ở tham số thứ 4.
- `syncQuotaLocks`:
  - Vòng tròn khép kín: account sạch (`errorCode: null`, `testStatus: "active"`) → quota cạn tạo `modelLock___all` kèm `errorCode: 429`, `testStatus: "unavailable"` → lần sync sau quota hồi phục xoá được `modelLock___all` còn hạn và reset `testStatus: "active"`.
  - Nhiều window cùng cạn (5h + 7d) → chọn `max(resetAt)`; `resetAt` mới → dời lock; `remaining <= 0` với `resetAt: null`/quá khứ hoặc Codex `limitReached: true` → không xoá lock.
  - Chống xoá nhầm: Claude dữ liệu `isStale`/cache cũ hơn `lastErrorAt`, `quotas: {}`, payload Claude legacy (`plan !== "Claude Code"`), `usage.message` (không có `quotas`), lock lỗi 401/5xx → đều không xoá.
  - Model-scoped: Codex `review_session` còn + `review_weekly` cạn phải giữ `modelLock_*-review`; Claude `weekly opus (7d)` chỉ cập nhật/xoá key đã tồn tại, bỏ qua `oauth_apps`/`cowork`/`overage_included`, không tạo lock mới và không xoá lock model khác.
  - Bỏ qua provider ngoài `codex`/`claude`.
- Tích hợp route `GET /api/usage/[connectionId]`: gọi `syncQuotaLocks` ở cả lần đầu và lần retry auth-expired; lỗi trong `syncQuotaLocks` bị nuốt và route vẫn trả 200.

## Verification
1. `cd tests && npx vitest run unit/quota-reset-lock.test.js unit/github-monthly-usage-lock.test.js unit/account-fallback-4xx.test.js unit/codex-spark-quota-tracking.test.js unit/anthropic-gateway-passthrough.test.js unit/codex-fast-capacity.test.js unit/codex-auto-review-routing.test.js unit/codex-reset-credits.test.js unit/quota-auto-ping.test.js`
2. Chạy regression check so với baseline (2 bước — lưu ý nếu chạy local ngoài `/app/`, sửa `tests/__baseline__/verify-no-regression.mjs:17` để tách đường dẫn tương đối từ `tests/` thay vì `.split("/app/")[1]`):
   - `cd tests && npx vitest run --reporter=json --outputFile=/tmp/vitest-results.json`
   - `node tests/__baseline__/verify-no-regression.mjs /tmp/vitest-results.json`
3. Xác minh header 429 thật từ Claude OAuth (xem mục Rủi ro): kiểm tra log `anthropic-ratelimit-*` hoặc response `curl -i` từ local 0router khi 1 account Claude OAuth chạm 429.
4. Thủ công: chạy `npm run dev`, dùng 2 account codex, account 1 đã hết quota. Gửi request: log cho thấy `locked modelLock___all for ~Xh` và request chuyển sang account 2. Request sau với model khác đi thẳng account 2. Mở `/dashboard/quota` rồi bấm refresh (cả refresh từng card lẫn "Refresh all"): giờ lock khớp `resetAt` hiển thị. Sửa tay lock thành 1 ngày rồi refresh: lock được kéo về đúng `resetAt`. Kiểm tra `UnlockButton` hiển thị gọn dạng `Xh Ym` / `Xd Yh`.

## Kết quả xác minh thực tế Claude OAuth (2026-12-07)
Đã gọi trực tiếp `/api/oauth/usage?cedar_ember=1` và gửi 1 request qua 0router local (`POST http://localhost:20128/v1/messages`, `cc/claude-haiku-4-5-20251001`, `max_tokens: 1`) bằng account Claude OAuth thật (tại thời điểm test còn 99% 5h / 71% 7d):
- **Header thực tế nhận được (và 0router đã forward sẵn qua `upstreamResponseHeaders`)**:
  - `anthropic-ratelimit-unified-status`: `"allowed"`
  - `anthropic-ratelimit-unified-reset`: `"1796660400"` → xác nhận là **Unix epoch seconds** (`2026-12-07T16:20:00.000Z`, khớp `five_hour.resets_at` tới từng giây)
  - `anthropic-ratelimit-unified-representative-claim`: `"five_hour"` (khớp đúng chuỗi snake_case trong plan)
  - Có thêm bộ header theo từng window: `anthropic-ratelimit-unified-5h-{status,reset,utilization}` và `anthropic-ratelimit-unified-7d-{status,reset,utilization}` (`1797134400` = `2026-12-13T04:00:00.000Z`, khớp `seven_day.resets_at`)
  - **`anthropic-ratelimit-unified-overage-status`: `"rejected"`** (kèm `anthropic-ratelimit-unified-overage-disabled-reason: "org_level_disabled"`) xuất hiện **ngay cả trên HTTP 200** → xác nhận tuyệt đối chỉ dựa vào `anthropic-ratelimit-unified-status === "rejected"`, không đụng `overage-status`.
- **429 không phải unified quota**: đã gặp thực tế HTTP 429 chỉ trả `x-should-retry: true` (không có `anthropic-ratelimit-unified-*`) → xác nhận nhánh fallback `super.parseError` là cần thiết.
- **Payload `/api/oauth/usage` thực tế** có thêm key `seven_day_omelette` bên cạnh `seven_day_oauth_apps`, `seven_day_cowork`, `seven_day_opus`, `seven_day_sonnet`.

## Rủi ro
- Đã xác minh live tên header, đơn vị Unix seconds của `anthropic-ratelimit-unified-{reset,5h-reset,7d-reset}`, chuỗi `"five_hour"` của `representative-claim`, và hành vi của `overage-status` trên response 200 thật; nhờ ưu tiên kiểm tra trực tiếp `5h-status`/`7d-status === "rejected"`, luồng account-wide không còn phụ thuộc vào việc `representative-claim` có trả giá trị lạ trên 429 thật hay không. Riêng nhánh model-scoped 429 vẫn giữ log `anthropic-ratelimit-*` trong `DefaultExecutor.parseError` và fallback an toàn sang lock theo model nếu gặp claim lạ.
- Nếu reset sớm mà user không mở quota page, A bị bỏ qua cho đến `resetAt` gốc. Không tự polling (ngoài phạm vi yêu cầu).
