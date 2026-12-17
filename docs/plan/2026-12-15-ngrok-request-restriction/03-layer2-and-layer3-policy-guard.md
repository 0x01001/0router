---
title: Phase 3 — Tầng 2 (proxy.js) & Tầng 3A (Payload, Auth 6 bước, Anti-Smuggling, Endpoint-Kind)
status: completed
phase: 3
depends_on: [1, 2]
master: ./README.md
created: 2026-12-15
updated: 2026-12-16
---

# Phase 3: Tầng 2 (`proxy.js`) & Tầng 3A (Payload, Auth 6 bước, Anti-Smuggling, Endpoint-Kind)

> Thuộc [Master Plan: Hạn chế request từ `*.ngrok-free.dev`](./README.md).
> **Phụ thuộc:** [Phase 1](./01-baseline-security-patches.md) (`413`/`415`, `/systemone`, MiMo strip) và [Phase 2](./02-layer1-core-and-packaging.md) (`restricted-ingress-core.cjs`, Tầng 1).

## 1. Mục tiêu & Phạm vi

Hoàn thiện toàn bộ tường kiểm soát chính sách ứng dụng ở **Tầng 2 (`src/proxy.js`, `src/dashboardGuard.js`)** và **Tầng 3A (payload validation, chống multi-format smuggling, lọc CLI headers/`userAgent`, khóa capability & Smart Router, auth 6 bước, và xác minh loại dịch vụ `kind`/`type` đệ quy trên từng target thực tế)**.

*Phần Redaction 2 lớp nằm ở [Phase 4](./04-layer4-redaction.md); phần Cancellation/Abort và Deferred Billing/`MAX_INFLIGHT_PER_KEY` nằm ở [Phase 5A](./05a-layer3-cancellation-and-abort.md) & [Phase 5B](./05b-layer3-billing-and-inflight.md).*

**Tài liệu tham chiếu quy ước chung:** Xem [Bảng 3 mức phạm vi kích hoạt](./README.md#21-thống-nhất-3-mức-phạm-vi-kích-hoạt-xuyên-suốt-hệ-thống), [Bảng quyết định 3 mode](./README.md#22-bảng-quyết-định-hành-vi-xuyên-suốt-3-mode-off--log--enforce-cho-restricted-ingress), và [Ma trận 3–4 key `vnext-translate`](./README.md#3-đối-chiếu-thực-tế-với-mã-nguồn-vnext-translate) tại `README.md`.

---

## 2. Chi tiết thay đổi

### 2.1. Hệ module chính sách ESM — `src/lib/security/restrictedIngress/` (tách theo trách nhiệm SRP)
Thay vì gom toàn bộ 7 trách nhiệm vào một file lớn, tách thành 4 module gọn dưới `src/lib/security/restrictedIngress/` (import lại `restricted-ingress-core.cjs` để bảo đảm parity 100% với Tầng 1):
- `src/lib/security/restrictedIngress/index.js`: façade cầu nối core, `matchesRestrictedIngress`, `extractRestrictedApiKey`, helper gỡ CORS/lỗi chuẩn, audit logger.
- `src/lib/security/restrictedIngress/payloadValidator.js`: `isPlainObject`, `readJsonBodyWithLimit`, `validateRestrictedChatPayload`, `validateRestrictedEmbeddingsPayload`, `containsLargeMediaDataUri` (thuần, không phụ thuộc DB — unit test chạy cực nhanh).
- `src/lib/security/restrictedIngress/endpointKindGuard.js`: `resolveModelServiceKinds`, `assertEndpointTargetsAllowed` (cô lập phụ thuộc DB/registry).
- `src/lib/security/restrictedIngress/inflightLimiter.js`: bộ đếm `globalThis` per-key (triển khai ở [Phase 5B](./05b-layer3-billing-and-inflight.md)).

- [ ] **Nhận diện thuần túy `matchesRestrictedIngress(request)` (`index.js`, độc lập với `MODE`)**:
  - Dùng chung logic normalize & quét đa nguồn host từ `restricted-ingress-core.cjs`.
  - **Nhận diện qua token biên (`RESTRICTED_INGRESS_TOKEN`)**: chỉ kích hoạt khi có dấu nội bộ `x-9r-restricted-ingress === "1"` đi kèm `hasTrustedPeerHeaders(request)` do `custom-server.js` đóng dấu (đảm bảo đồng nhất 100% giữa Tầng 1, Tầng 2 và Tầng 3).
- [ ] **Trích xuất API key cho restricted ingress (`extractRestrictedApiKey(request)` trong `index.js`)**:
  - **Phạm vi sử dụng**: dùng **duy nhất** hàm này ở cả Tầng 2 (`src/proxy.js`) và Tầng 3 (`handleChat`, `handleSingleModelChat`, `handleEmbeddings`) cho **chế độ `enforce`**, và gọi **độc lập** để ghi `[INGRESS][SHADOW] auth_failed` ở chế độ `log`. (Trong `MODE=log` và `MODE=off`, luồng thực thi **baseline** vẫn giữ nguyên bộ trích xuất sẵn có của `0router`: `src/sse/services/auth.js:503` đọc 2 nguồn `Bearer`/`x-api-key` cho auth/usage, còn `getKeyAccessContext` / `dashboardGuard.js` đọc 4 nguồn gồm cả `x-goog-api-key` & `?key=`.)
  - **Chỉ chấp nhận** `Authorization: Bearer <token>` (so khớp scheme `Bearer` không phân biệt hoa/thường theo RFC 7235 `/^bearer\s+(.+)$/i`, **`.trim()` token và từ chối chuỗi rỗng/toàn khoảng trắng**) và `x-api-key` (**`.trim()` và từ chối chuỗi rỗng/toàn khoảng trắng**); **từ chối / bỏ qua** `?key=` và `x-goog-api-key`.
- [ ] **Đọc body có trần byte & chống prototype pollution (`isPlainObject` & `readJsonBodyWithLimit(request, config)` trong `payloadValidator.js`)**:
  - Helper `isPlainObject(v)`: yêu cầu `v !== null && typeof v === "object" && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)`, chỉ duyệt bằng `Object.keys(v)` và từ chối tường minh các own key `"__proto__"`, `"constructor"`, `"prototype"`.
  - Kiểm tra theo thứ tự: `Content-Encoding` khác `identity` → `415`; `Content-Length` sai `/^\d+$/` → `400`; `request.body === null` → `400`.
  - Ở `enforce`: cắt ngay ở `maxBodyBytes` (`768 KiB`) → `413` + `x-should-retry: false`.
  - Ở `log`: đọc tới tối đa `logMaxBodyBytes` (`4 MiB`, vượt thì `reader.cancel()` và trả `413` theo nhóm 1), ghi nhận `exceededLimit: bytes > maxBodyBytes`, `JSON.parse` và nếu kết quả không phải plain object hoặc `typeof body.model !== "string"` (hoặc rỗng) thì trả `400` theo nhóm 2 thay vì làm crash `500` tại `open-sse/services/model.js:40`.
  - Ghép toàn bộ chunk `Uint8Array` và giải mã 1 lần bằng `Buffer.concat(chunks).toString("utf8")` (hoặc `TextDecoder("utf-8", { fatal: true })` stream).
  - Phát `[INGRESS][NEAR_LIMIT]` khi `bytes >= Math.floor(maxBodyBytes * 0.75)` (`≥576 KiB`).
- [ ] **Strict allowlist & kiểm tra kiểu đầy đủ cho payload chat (`validateRestrictedChatPayload(body)`)**:
  - Yêu cầu `body` là plain object; **chỉ chấp nhận đúng 15 top-level key sau kèm kiểm tra kiểu/miền giá trị**:
    - `model` (bắt buộc): `typeof === "string"`, không rỗng, đã trim (`trim() === model`), `length <= 256`, **cấm hậu tố `[1m]`** (chống kích hoạt context 1M đắt tiền qua `stripModelContextMarker` tại [`src/sse/handlers/chat.js:61-62,190`](../../../src/sse/handlers/chat.js#L61-L62); đồng thời ở `isEnforceRestricted` không truyền `contextMarker` vào `requestedModel`).
    - `messages` (bắt buộc): mảng `length >= 1`; mỗi phần tử là plain object **chỉ có đúng 2 key `role` và `content`** (`role ∈ {"system", "developer", "user", "assistant"}`, `typeof content === "string"`).
    - `stream`: tùy chọn `boolean`.
    - `stream_options`: tùy chọn plain object chỉ cho phép key `include_usage` kiểu `boolean`.
    - `temperature`: tùy chọn `Number.isFinite`, `0 <= x <= 2`.
    - `top_p`: tùy chọn `Number.isFinite`, `0 <= x <= 1`.
    - `max_tokens`, `max_completion_tokens`: tùy chọn số nguyên dương (`Number.isInteger(x) && x >= 1 && x <= 1048576`).
    - `stop`: tùy chọn `string` (`length <= 256`) hoặc mảng `1..4` phần tử `string` (`length <= 256` mỗi phần tử).
    - `presence_penalty`, `frequency_penalty`: tùy chọn `Number.isFinite`, `-2 <= x <= 2`.
    - `seed`: tùy chọn `Number.isSafeInteger`.
    - `user`: tùy chọn `string`, `length <= 256`.
    - `response_format`: tùy chọn plain object khớp chặt `{ type: "text" }` hoặc `{ type: "json_object" }` (chặn `json_schema`).
    - `n`: tùy chọn đúng bằng `1` (`body.n === 1`).
  - Mọi key ngoài danh sách bị `400` (đóng `tools`, `modalities`, `audio`, `web_search_options`, `prediction`, `store`, cả 5 vector multi-format smuggling, và nhóm **thinking/reasoning** — chỉ mở lại đúng tập giá trị tắt/tối thiểu nếu Giai đoạn 1 `MODE=log` xác nhận `vnext-translate` có gửi).
  - **Quét data URI media dài tuyến tính `O(n)` (`containsLargeMediaDataUri(text)`)**: khớp `data:(?:image|audio|video|application\/(?:pdf|octet-stream))` + MIME params (gồm `image/svg+xml`, `;charset=utf-8;`) tới `;base64,` (cho phép khoảng trắng trước `base64,`), lấy token liên tục không chứa khoảng trắng ASCII sau `,`, bỏ `\r\n` và từ chối nếu độ dài `>= 256`; đồng thời chặn `data:image/svg+xml,` (không base64) có payload liên tục `>= 256`.
- [ ] **Strict allowlist & kiểm tra kiểu payload embeddings (`validateRestrictedEmbeddingsPayload(body, config)`)**:
  - Plain object **chỉ chấp nhận**: `model` (non-empty trimmed string `<= 256`, **cấm hậu tố `[1m]`**), `input` (`string` không rỗng hoặc `Array<string>` `1..64` phần tử đều khác `""` và không chứa data URI media dài), tùy chọn `encoding_format` (`"float" | "base64"`), `dimensions` (số nguyên `1..8192`), `input_type` (`"query" | "passage"`), `user` (`string`, `<= 256`). Từ chối mọi key thừa (`embeddingsCore.js:71` forward `extra: body`). Phát `[INGRESS][NEAR_LIMIT]` khi `input.length >= 48`.
- [ ] **Xác minh loại dịch vụ (`kind`/`type`) trên từng target thực tế & `ALLOWED_*MODELS`**:
  - Hỗ trợ `RESTRICTED_INGRESS_ALLOWED_MODELS` (chung) và/hoặc tách riêng `RESTRICTED_INGRESS_ALLOWED_CHAT_MODELS` / `RESTRICTED_INGRESS_ALLOWED_EMBEDDING_MODELS`, tất cả phân giải qua **cùng logic combo/alias/model của `enforceKeyAccess`**.
  - **Bộ phân giải loại target thực tế (`resolveModelServiceKinds(provider, model)` + `assertEndpointTargetsAllowed(endpoint, requestedModel, config)`)**:
    1. **Phân giải bằng cùng resolver với routing thực tế**: gọi [`getModelInfo(target)`](../../../src/sse/services/model.js#L38-L79) (chuẩn hóa sẵn provider alias, model alias trong `modelAliases`, và user-defined provider-node prefix như `openai-compatible-*`, `anthropic-compatible-*`, `custom-embedding-*`).
    2. **Thu thập tập `kinds` từ đủ 3 nguồn dữ liệu thực của `0router`**:
       - **Provider node**: `provider.startsWith("custom-embedding-")` hoặc `provider === "selfhosted-embedding"` → `{"embedding"}`; `provider.startsWith("anthropic-compatible-")` → `{"llm"}`.
       - **Built-in registry** (`PROVIDER_MODELS[PROVIDER_ID_TO_ALIAS[provider] || provider]`): tìm mục `m.id === model`, lấy `getModelKind(m, "llm")` ([`src/shared/constants/models.js:40`](../../../src/shared/constants/models.js#L40)) — phân biệt chính xác model `embedding`, `tts`, `systemone`, `image`, `llm` ngay cả trên provider đa dịch vụ như `ollama-local`.
       - **Custom models DB** (`customModels`, [`getCustomModels()`](../../../src/lib/db/repos/aliasRepo.js#L27-L30), khóa `${providerAlias}|${id}|${type}`): khớp theo `providerAlias` đã chuẩn hóa và `id === model`, gom **tất cả** giá trị `type` tồn tại (xử lý model có nhiều `type`).
    3. **Quy tắc ưu tiên 2 bước duy nhất & ranh giới giữa tên combo ngoài với target thành viên**:
       - **Tách biệt 2 kiểm tra độc lập** (vì [`src/sse/services/keyAccess.js:126-141`](../../../src/sse/services/keyAccess.js#L126-L141) lưu tên combo và model `provider/model` vào 2 tập riêng `sets.combos` / `sets.models`):
         - **Cấp quyền đầu vào (`ALLOWED_MODELS` / `ALLOWED_<ENDPOINT>_MODELS` ở Bước 5)**: khi khai báo tên combo (vd. `RESTRICTED_INGRESS_ALLOWED_CHAT_MODELS=translate`), tên combo đó khớp `sets.combos` để **cấp quyền gọi combo ngoài** (kế thừa quyền định tuyến tới các thành viên combo giống hệt cơ chế `access.allow` của key), không cần liệt kê từng `provider/model` thành viên nếu tất cả thành viên đều đạt chuẩn loại dịch vụ đơn ở Bước B bên dưới.
         - **Xác minh loại dịch vụ của từng target thành viên `provider/model` thực tế (`assertEndpointTargetsAllowed` ở Bước 4)** — áp dụng 2 bước tuần tự trên từng target `provider/model` đã resolve:
           - **Bước A — Ngoại lệ tường minh cho target `provider/model` cụ thể**: nếu target (sau chuẩn hóa `provider/model`) nằm tường minh trong tập `sets.models` của `RESTRICTED_INGRESS_ALLOWED_EMBEDDING_MODELS` (với `embeddings`, kèm điều kiện `getEmbeddingAdapter(provider)` tồn tại) hoặc `RESTRICTED_INGRESS_ALLOWED_CHAT_MODELS` (với `chat`, và không phải singleton phi-chat như `{"embedding"}`/`{"tts"}`/`{"image"}`/`{"stt"}`/`{"systemone"}`) → **CHẤP NHẬN** (chỉ định đúng `provider/model` để mở ngoại lệ cho model đa dịch vụ hoặc model custom không có metadata; **khai báo tên combo ngoài KHÔNG tạo ngoại lệ Bước A cho thành viên sai loại / đa dịch vụ**).
           - **Bước B — Kiểm tra tự động fail-closed theo singleton kind (khi target `provider/model` chưa có ngoại lệ tường minh ở Bước A)**:
             - Với **`embeddings`**: chỉ **CHẤP NHẬN** khi `getEmbeddingAdapter(provider)` tồn tại **VÀ** tập `kinds` là **singleton chính xác `{"embedding"}`** (`kinds.size === 1 && kinds.has("embedding")`). Mọi model không rõ loại (`size === 0`), chứa loại khác, hoặc đa dịch vụ (`size > 1`) → **`403 endpoint_model_kind_mismatch`**.
             - Với **`chat`**: chỉ **CHẤP NHẬN** khi tập `kinds` là **singleton chính xác `{"llm"}`** (`kinds.size === 1 && kinds.has("llm")`). Mọi model phi-chat, không rõ loại (`size === 0`), hoặc đa dịch vụ (`size > 1`, kể cả có `"llm"` kèm `"embedding"`/`"tts"`) → **`403 endpoint_model_kind_mismatch`**.
    4. **Kiểm tra đệ quy toàn bộ thành viên combo**:
       - Trước khi mở rộng combo (có tập `visited` chống vòng lặp): kiểm tra `combo.kind` tương thích (`"embedding"` cho embeddings; `null | "llm" | "chat"` cho chat) **VÀ** duyệt đệ quy kiểm tra **mọi thành viên thực tế** trong `combo.models` — bao gồm **nested combo** (`chat.js:195`), **fusion panel** và **`comboStrategies[name]?.judgeModel`** (`combo.js:846`).
- [ ] **Helper gỡ CORS & phản hồi lỗi chuẩn**:
  - Gắn `x-should-retry: false` cho toàn bộ mã từ chối `400`/`401`/`403`/`413`/`415` của restricted ingress.
  - Helper bọc response để gỡ mọi `Access-Control-Allow-*` mà **giữ nguyên `response.body` stream** (không buffer SSE).

### 2.2. Tầng 2: `src/proxy.js` & `src/dashboardGuard.js`
Hiện tại [`src/proxy.js`](../../../src/proxy.js#L13-L73) chạy nhánh `mimo-login` trước [`dashboardProxy`](../../../src/dashboardGuard.js#L211-L288) và loại trừ `/_next/static/*`, `/_next/image*`, `/favicon.ico` trong `config.matcher`.

- [ ] **Trong `src/proxy.js`**:
  - Mở rộng `config.matcher` thành `["/:path*"]`.
  - Ngay đầu `proxy(request)` (trước dòng 22):
    - Nếu `!hasTrustedPeerHeaders(request)`: (a) nếu `RESTRICTED_INGRESS_TOKEN` được cấu hình, ghi cảnh báo 1 lần rằng token-only bắt buộc chạy qua `custom-server.js`; (b) nếu request có header `x-9r-ingress-token`, chuẩn bị `strippedHeaders` đã xóa `x-9r-ingress-token` để gắn vào mọi lệnh `NextResponse.next({ request: { headers: strippedHeaders } })`.
    - Kiểm tra `matchesRestrictedIngress(request)`. Nếu **không** khớp: với `/_next/static`, `/_next/image`, `/favicon.ico` trả ngay `NextResponse.next(...)` (fast-path không tốn chi phí cho local); các path khác đi tiếp luồng cũ nguyên vẹn.
    - Nếu **có** khớp restricted ingress:
      - **`config.mode === "off"`**: đi tiếp luồng cũ (`mimo-login` / `dashboardProxy`, lúc này `isLocalRequest` vẫn trả `false`).
      - **`config.mode === "log"` (Shadow — tuyệt đối không short-circuit)**:
        - Đánh giá độc lập `isAllowedRestrictedRoute` (nếu sai → ghi `[INGRESS][SHADOW] route_denied`) và `extractRestrictedApiKey` + `validateApiKey` (nếu sai/thiếu hoặc chỉ dùng `?key=`/`x-goog-api-key`/`x-9r-cli-token` → ghi `[INGRESS][SHADOW] auth_failed`).
        - Sau khi ghi nhận shadow, **MỌI request ở `MODE=log` (cả khi key hợp lệ lẫn không hợp lệ) đều RƠI TIẾP XUỐNG luồng proxy hiện hành (`mimo-login` → `dashboardProxy(request)`)** — bảo toàn 100% kiểm tra dashboard, JWT, local-only và `canAccessPublicLlmApi` tại `src/dashboardGuard.js:211-246`.
      - **`config.mode === "enforce"`**:
        1. Kiểm tra `isAllowedRestrictedRoute(request.method, pathname, config)`: sai → trả ngay `403` (API JSON) hoặc `404` (HTML/dashboard/static), `x-should-retry: false`, không redirect `/login`, không gắn `Access-Control-Allow-*` khi `!ALLOW_CORS`.
        2. Nếu `request.method === "OPTIONS"` trên route hợp lệ và `ALLOW_CORS=true`: trả ngay `204 No Content` kèm đầy đủ **`Access-Control-Allow-Origin`** (giá trị `Origin` hợp lệ hoặc `*`), `Access-Control-Allow-Methods: POST, OPTIONS`, và `Access-Control-Allow-Headers: Authorization, Content-Type, X-API-Key, X-9Router-Token-Saver`.
        3. Xác thực API key bằng **`extractRestrictedApiKey(request)`** + **`getApiKeyByKey(apiKey)`** (không dùng `validateApiKey()` để tránh che mất `401 key_expired` trước Tầng 3; **không** chấp nhận `isLocalRequest`, `x-9r-cli-token`, `?key=` hay `x-goog-api-key`): thiếu key / không tồn tại / `!record.isActive` → trả `401 Invalid API key`; `record.isActive && isKeyExpired(record)` → trả đúng **`401 key_expired`** (`x-should-retry: false`, không gắn CORS khi `!ALLOW_CORS`, khớp 100% mã lỗi của Tầng 3).
        4. Hợp lệ → trả `NextResponse.next(...)` đi thẳng vào route handler.
- [ ] **Trong `src/dashboardGuard.js`**:
  - Trong `isLocalRequest(request)`: nếu `matchesRestrictedIngress(request)` là `true` → **luôn trả `false`** kể cả khi `RESTRICTED_INGRESS_MODE=off`.

### 2.3. Tầng 3A: Route handlers, `keyAccess.js`, `chat.js`, `embeddings.js`, `chatCore.js` & `combo.js`
- [ ] **Trong `src/sse/services/keyAccess.js`**:
  - Hỗ trợ `resolveKeyAccessByApiKey(apiKey)` thực hiện **1 lần tra cứu `getApiKeyByKey(apiKey)` duy nhất** (trả về `{ found, active, record, keyAccess }`, tránh gọi lặp `validateApiKey()` rồi lại `getApiKeyByKey()` và tránh lỗi `validateApiKey()` chặn mất `key_expired` của Bước 2).
  - Hỗ trợ truyền lại tập `combos` đã tải sẵn trong cùng request cho `getAllowSets` (`keyAccess.js:126`) để không gọi `getCombos()` nhiều lần trên hot path giữa `assertEndpointTargetsAllowed`, synthetic context `ALLOWED_*MODELS` và `enforceKeyAccess`.
  - Helper tạo synthetic restricted context để `ALLOWED_*MODELS` đạt parity 100% với `enforceKeyAccess`.
- [ ] **Trong `src/app/api/v1/chat/completions/route.js`** ([`L29-L34`](../../../src/app/api/v1/chat/completions/route.js#L29-L34)):
  - Nếu `!matchesRestrictedIngress(request)` hoặc `config.mode === "off"` → gọi thẳng `return await handleChat(request)` (100% hành vi baseline).
  - Nếu restricted (`log` hoặc `enforce`):
    1. Đọc body qua `readJsonBodyWithLimit(request, config)` theo Bảng quyết định §2.2: lỗi nhóm 1 (`415`/`400`/`413` trần 4 MiB) và nhóm 2 (JSON hỏng, non-plain-object như `null`/`[]`, hoặc `body.model` thiếu/không phải `string`) trả ngay `400`/`413`/`415` ở cả `log` và `enforce`.
    2. Chạy `validateRestrictedChatPayload(body)`: nếu vi phạm policy mới (nhóm 3) → `enforce` trả `400`/`413` (`x-should-retry: false`), `log` ghi `[INGRESS][SHADOW]` và tiếp tục.
    3. Truyền `{ preParsedBody: body, restrictedIngress: true, restrictedIngressMode: config.mode }` vào `handleChat(request, null, options)`.
  - Bọc response trả về (giữ nguyên `response.body` stream): **chỉ khi `isRestrictedIngress && config.mode === "enforce" && !config.allowCors`**, xóa mọi `Access-Control-Allow-*` (cả thành công lẫn lỗi).
  - Đổi chữ ký `export async function OPTIONS()` ([`chat/completions/route.js:19`](../../../src/app/api/v1/chat/completions/route.js#L19)) thành **`export async function OPTIONS(request)`** để kiểm tra `matchesRestrictedIngress(request)`: khi `isRestrictedIngress && mode === "enforce" && !allowCors` → trả `403` (`x-should-retry: false`, không gắn `Access-Control-Allow-*`).
- [ ] **Trong `src/sse/handlers/chat.js`** ([`L40-L324`](../../../src/sse/handlers/chat.js#L40-L324)), **`open-sse/handlers/chatCore.js`**, **`open-sse/services/combo.js`**:
  - Ngay đầu `handleChat(request, clientRawRequest = null, options = null)`: tự tính `const isRestrictedIngress = options?.restrictedIngress ?? matchesRestrictedIngress(request)` (phủ cả các caller gọi `handleChat` không truyền `options` trong `MODE=log`: `messages/route.js:34`, `responses/route.js:29`, `v1/api/chat/route.js:34`, `v1/responses/compact/route.js:36`, và `v1beta/models/[...path]/route.js:107` — kiểm tra đảm bảo `newRequest` tạo tại `responses/compact` & `v1beta` vẫn giữ đủ header nhận diện ingress `host`, `x-forwarded-host`, `forwarded`, `x-9r-*`; ở `MODE=enforce` các route này đã bị chặn ngay Tầng 1 & 2).
  - Đặt `const isEnforceRestricted = isRestrictedIngress && options?.restrictedIngressMode === "enforce"`.
  - Khi `options?.restrictedIngress === true`:
    - **Tách rõ bộ trích xuất key giữa `enforce` và `log`**:
      - Ở `enforce`: dùng duy nhất `extractRestrictedApiKey(request)` (`Bearer`/`x-api-key`) cho xác thực, `keyAccess`, `handleChatCore` và `saveUsageStats`.
      - Ở `log` (shadow): **bảo toàn nguyên bộ trích xuất baseline** (`auth.extractApiKey` đọc 2 nguồn `Bearer`/`x-api-key` cho auth/usage và `getKeyAccessContext(request)` đọc 4 nguồn gồm `x-goog-api-key`/`?key=` cho luồng thực thi baseline), đồng thời gọi riêng `extractRestrictedApiKey(request)` để ghi `[INGRESS][SHADOW] auth_failed` nếu request thiếu `Bearer`/`x-api-key`.
    - **Thứ tự kiểm tra 6 bước bắt buộc (hợp nhất tra cứu Bước 1–2 để `key_expired` không bị `validateApiKey` che mất, tách bạch rule mới vs baseline ở `MODE=log`)**:
      *(Lưu ý từ [`src/lib/db/repos/apiKeysRepo.js:102-107`](../../../src/lib/db/repos/apiKeysRepo.js#L102-L107): `validateApiKey()` trả `false` khi key quá hạn `expiresAt`, nên nếu gọi riêng `isValidApiKey()` ở Bước 1 trước `checkKeyLimits()` thì key quá hạn sẽ bị trả `401 Invalid API key` thay vì `401 key_expired` + `x-should-retry: false`.)*
      1. **Tra cứu 1 lần `resolveKeyAccessByApiKey(apiKey)` (kiểm tra tồn tại & `isActive === true`)**:
         - Nếu thiếu key / không tìm thấy / `record.isActive === false`: `settings.requireApiKey === true` (baseline) → **luôn** `401 Invalid API key`; `settings.requireApiKey === false` (rule mới ở Layer 3) → `enforce` trả `401`, `log` ghi `[INGRESS][SHADOW]`.
      2. **`keyAccess?.denied` trên key đang active (`checkKeyLimits(record)` — baseline hiện có, chạy TRƯỚC bước kiểm tra `restricted`)**:
         - Key active nhưng đã hết hạn (`401 key_expired`) hoặc vượt hạn mức (`429 quota_exceeded`, đều có `x-should-retry: false`) → **luôn** trả `401`/`429` ở cả `log` và `enforce` (để key unrestricted quá hạn/vượt quota nhận đúng `401 key_expired`/`429` thay vì bị che bởi `401 Invalid API key` hay `403 unrestricted_key_denied`).
      3. `REQUIRE_RESTRICTED_KEY=true` & `!keyAccess?.restricted` (rule mới): `enforce` → `403 unrestricted_key_denied`; `log` → `[INGRESS][SHADOW]`.
      4. `assertEndpointTargetsAllowed("chat", modelStr, config)` (rule mới — dùng chung snapshot `combos` trong request, kiểm tra `combo.kind` + đệ quy mọi thành viên gồm nested combo, fusion panel & `judgeModel`, cộng kiểm tra lại ngay trước `getProviderCredentials` tại `chat.js:283` làm defense-in-depth): `enforce` → `403 endpoint_model_kind_mismatch`; `log` → `[INGRESS][SHADOW]`.
      5. `RESTRICTED_INGRESS_ALLOWED_MODELS` / `RESTRICTED_INGRESS_ALLOWED_CHAT_MODELS` (rule mới, phân giải qua `enforceKeyAccess` parity dùng chung snapshot `combos`): `enforce` → `403`; `log` → `[INGRESS][SHADOW]`.
      6. `enforceKeyAccess(keyAccess, modelStr)` per-key (baseline, `src/sse/services/keyAccess.js:162-172`): với key đang bật `restricted: true`, cho qua (`null`) nếu `modelStr` hợp lệ trong `access.allow` và **trả `403` khi `modelStr` không nằm trong `access.allow`** — luôn giữ nguyên ở cả `log` và `enforce`.
    - **Truyền `keyAccess` đã xác thực vào nested combo `handleSingleModelChat` (`src/sse/handlers/chat.js:211`)** thay vì gọi lại `getKeyAccessContext(request)` 4 nguồn.
    - **Bảo vệ ranh giới `chatCore.js` cho mọi nhánh `isRestrictedIngress` (kể cả `MODE=log` & `MODE=off`)**:
      - **Lọc header nội bộ trước [`chatCore.js:183`](../../../open-sse/handlers/chatCore.js#L183)**: trước khi gán `credentials.rawHeaders = clientRawRequest?.headers || {}`, luôn xóa `x-9r-*`, `authorization`, `cookie`, `x-api-key`, `x-goog-api-key` khỏi `clientRawRequest.headers` ở **mọi mode** khi `isRestrictedIngress === true` (ngăn `x-9r-peer-token` hay token xác thực lọt vào object `credentials` truyền xuống translator/executor).
      - **Chặn SSRF tại `prefetchRemoteImages` ([`chatCore.js:193`](../../../open-sse/handlers/chatCore.js#L193))**: bỏ qua `prefetchRemoteImages` khi `isRestrictedIngress && mode !== "off"` (tắt cả trong `MODE=log` để chặn lỗ hổng SSRF gửi `image_url: "http://169.254.169.254/..."` trong giai đoạn shadow rollout).
    - **Chỉ khi `isEnforceRestricted === true`**:
      - Ép **`sourceFormatOverride = FORMATS.OPENAI`** trực tiếp tại [`src/sse/handlers/chat.js:349`](../../../src/sse/handlers/chat.js#L349) (thay thế `detectFormatByEndpoint`), tắt `isNativePassthrough` (`chatCore.js:179-218`) và tắt `handleBypassRequest` ở cả `chat.js:106-108` lẫn `chatCore.js:82`.
      - **Bỏ qua tiêm `providerThinking` toàn cục**: truyền `providerThinking: null` ngay tại [`src/sse/handlers/chat.js:316,345`](../../../src/sse/handlers/chat.js#L316) kèm defense-in-depth tại [`chatCore.js:119-129`](../../../open-sse/handlers/chatCore.js#L119-L129) (ngăn tự động bơm `thinking: { type: "enabled", budget_tokens: 10000 }` gây tăng chi phí sau khi đã khóa thinking từ phía client).
      - **Lọc sạch toàn bộ kênh CLI header & `userAgent`**: áp dụng header allowlist cho `clientRawRequest.headers` (loại `x-app`, `anthropic-beta`, `originator`, `openai-intent`, `x-initiator`, `user-agent` CLI tokens; giữ `X-9Router-Token-Saver`), **VÀ lọc sạch luôn biến `userAgent` đọc độc lập tại [`src/sse/handlers/chat.js:274`](../../../src/sse/handlers/chat.js#L274) trước khi truyền xuống `handleChatCore` ở dòng 324**.
      - **Vô hiệu hóa hoàn toàn capability detection & Smart Router**: truyền tập rỗng `new Set()` cho `requiredCapabilities` ngay tại **cả [`chat.js:110`](../../../src/sse/handlers/chat.js#L110) lẫn [`chat.js:208`](../../../src/sse/handlers/chat.js#L208)** (ngăn `augmentModelsWithCapacityAdapter` / `capacityAdapter.js:96`), đặt `autoSwitch: false` xuyên suốt combo/fusion/nested/adapter (`open-sse/services/combo.js`), và **ép `comboStrategy === "smart"` → `"fallback"`, `sessionSticky: false`, `resolveSmartChoice: null`** tại `chat.js:118,160` & `chat.js:207,255` (chặn cả `systemoneRouter.js:52-59` tự lấy credential cho `routerModel` lẫn smart-sticky [`open-sse/services/combo.js:389-425`](../../../open-sse/services/combo.js#L389-L425)).
- [ ] **Trong `src/app/api/v1/embeddings/route.js` & `src/sse/handlers/embeddings.js`**:
  - Non-restricted / `MODE=off`: giữ nguyên 100% luồng cũ (tuyệt đối không chạm `exactEmbeddingUsage` hay hành vi local!).
  - Restricted (`log` hoặc `enforce`): chạy `readJsonBodyWithLimit` (nhóm 1 & 2 trả ngay `400`/`413`/`415`) + `validateRestrictedEmbeddingsPayload` (strict allowlist, cấm `[1m]`, `<= 64` inputs, `[INGRESS][NEAR_LIMIT]` tại `≥48`).
  - Bọc gỡ `Access-Control-Allow-*` chỉ khi `isRestrictedIngress && mode === "enforce" && !allowCors`; đổi chữ ký `export async function OPTIONS()` ([`embeddings/route.js:6`](../../../src/app/api/v1/embeddings/route.js#L6)) thành **`export async function OPTIONS(request)`** và trả `403` không CORS khi `isRestrictedIngress && mode === "enforce" && !allowCors`.
  - Áp dụng đúng tách biệt bộ trích xuất key như `handleChat` (`enforce` dùng duy nhất `extractRestrictedApiKey`; `log` giữ nguyên baseline `auth.extractApiKey` 2 nguồn + `getKeyAccessContext` 4 nguồn, gọi độc lập `extractRestrictedApiKey` để ghi `[INGRESS][SHADOW] auth_failed`) và đúng 6 bước kiểm tra (`keyAccess.denied` trước `REQUIRE_RESTRICTED_KEY`, Bước 4 chạy `assertEndpointTargetsAllowed("embeddings", modelStr, config)` kiểm tra `combo.kind === "embedding"`, đệ quy mọi thành viên và kiểm tra lại ngay trước `getProviderCredentials` tại `handleSingleModelEmbeddings` ở `embeddings.js:121`).
  - Tại [`embeddings.js:89`](../../../src/sse/handlers/embeddings.js#L89) (hiện chỉ đổi `"fusion"` → `"fallback"`): khi `isEnforceRestricted === true` và `comboStrategy === "smart"`, **ép chuyển sang `"fallback"` và đặt `sessionSticky: false`** (giống `chat.js`, ngăn rơi vào smart-sticky `combo.js:389-425`).
  - Làm sạch CR/LF & cắt trần `modelStr` khi log tại `embeddings.js:46`.

---

## 3. Danh sách file tạo mới / chỉnh sửa

**Tạo mới:**
- `src/lib/security/restrictedIngress/index.js`
- `src/lib/security/restrictedIngress/payloadValidator.js`
- `src/lib/security/restrictedIngress/endpointKindGuard.js`
- `tests/unit/restricted-ingress/layer2-3-policy.test.js`

**Chỉnh sửa:**
- `src/proxy.js`
- `src/dashboardGuard.js`
- `src/sse/services/keyAccess.js`
- `src/app/api/v1/chat/completions/route.js`
- `src/sse/handlers/chat.js`
- `src/app/api/v1/embeddings/route.js`
- `src/sse/handlers/embeddings.js`
- `open-sse/handlers/chatCore.js` *(lọc `x-9r-*`/auth headers trước `L183`, tắt `prefetchRemoteImages` `L193` khi restricted `log`/`enforce`, bỏ `providerThinking` `L119-129` và tắt `isNativePassthrough` / `handleBypassRequest` ở `L82, L179-218` khi `isEnforceRestricted`)*
- `open-sse/services/combo.js` *(chỉ nhánh tắt `autoSwitch: false` xuyên suốt combo/fusion/nested/adapter)*

---

## 4. Kế hoạch Test & Nghiệm thu Phase 3

- [ ] **Parity core & HTTP integration xuyên 3 tầng**:
  - Parity test giữa `restricted-ingress-core.cjs` và `src/lib/security/restrictedIngress/index.js`.
  - Integration HTTP thật (trên Next production build): token-only + rewritten host xuyên `custom-server.js` → `src/proxy.js` → rewrite → route handler xác nhận Tầng 3 nhận đúng `isRestrictedIngress === true`.
- [ ] **Tầng 2 (`src/proxy.js`, `src/dashboardGuard.js`)**:
  - `config.matcher` chặn `/_next/static/*`, `/_next/image*`, `/favicon.ico` trên `*.ngrok-free.dev`, fast-path trên `localhost`; chặn toàn bộ route ngoài allowlist, non-POST, `x-9r-cli-token` ở `enforce`.
  - **`MODE=log` bảo toàn baseline**: request có API key hợp lệ truy cập `/dashboard` hoặc `/api/settings` trong `MODE=log` vẫn **phải đi qua `dashboardProxy`** (không short-circuit `NextResponse.next()`), bảo toàn kiểm tra dashboard/JWT/local-only tại `dashboardGuard.js:211-246`.
  - Trên bare Next.js (`!hasTrustedPeerHeaders`): xóa `x-9r-ingress-token` qua `NextResponse.next({ request: { headers } })` và cảnh báo 1 lần nếu `RESTRICTED_INGRESS_TOKEN` bật.
  - `isLocalRequest` luôn trả `false` kể cả khi `MODE=off`.
  - CORS qua HTTP thật: ở `enforce`, `OPTIONS` trả `204` có đủ `Access-Control-Allow-Origin` + `Methods` + `Headers` khi `ALLOW_CORS=true` / `403` khi `false`; `Access-Control-Allow-*` bị gỡ sạch trên middleware error, route error, non-streaming `200` và SSE streaming `200` khi `ALLOW_CORS=false`, và không bị biến đổi ở `off`/`log`.
- [ ] **Tầng 3A — Auth, Ma trận endpoint/target thực tế, payload, smuggling & data URI**:
  - `extractRestrictedApiKey`: chỉ nhận `Bearer` (không phân biệt hoa/thường scheme, `.trim()`, từ chối `Bearer    ` / `x-api-key: "   "`) & `x-api-key`, từ chối `?key=` & `x-goog-api-key` nhất quán trên `proxy.js`, `handleChat`, nested combo `chat.js:211`, `handleEmbeddings`; ở `enforce`, `usageHistory.apiKey` không bao giờ là `NULL`.
  - **Ma trận đầy đủ 3–4 key × 2 endpoint × model đúng/sai loại (gồm combo sai metadata, nested combo, fusion & custom model)**:
    - Key Desktop gọi `/v1/chat/completions` bằng model dịch → `200`; gọi `/v1/chat/completions` bằng `ai-chat` hoặc `model-embedding` → `403`; gọi `/v1/embeddings` bằng `model-embedding`, `translate`, hay combo bị gắn nhầm `kind="embedding"` nhưng chứa thành viên LLM → đều **`403`** trước credential lookup.
    - Key Worker (và `NINEROUTER_TRANSLATE_API_KEY` riêng cho `/v1/desktop/translate`, kiểm thử đủ cả **3 role `primary`→`translate`, `fallback`→`translate-fallback`, `retranslate`→`ai-summary`** theo `desktop_proxy.rs:98-103`) gọi đúng cặp → `200`; gọi chéo loại dịch vụ → `403`.
    - Nested combo chứa thành viên sai loại, fusion combo có `judgeModel` sai loại, Smart Router (`comboStrategy: "smart"`) bị ép chuyển về `"fallback"` + `sessionSticky: false` + `resolveSmartChoice: null` trên `isEnforceRestricted` (không gọi `systemoneRouter.js:52-59` và không giữ smart-sticky `combo.js:389-425`), model alias trỏ tới model sai loại, `ollama-local` model `tts`/`systemone` gọi vào chat/embeddings, `custom-embedding-*` prefix, custom model đa dịch vụ (`type` kép trong `aliasRepo.js`) bị `403` mặc định và chỉ mở khi khai báo tường minh target `provider/model` vào `ALLOWED_<ENDPOINT>_MODELS` (khai báo chỉ tên combo ngoài như `ALLOWED_CHAT_MODELS=translate` cấp quyền gọi combo cho thành viên hợp chuẩn singleton `"llm"`, nhưng **không** bỏ qua Bước B cho thành viên đa dịch vụ/sai loại), và model không rõ loại trên `openai-compatible-*`.
    - Thứ tự kiểm tra 6 bước (hợp nhất tra cứu 1 lần): key disabled (`isActive = 0`) → `401 Invalid API key`; **key unrestricted đang active nhưng đã hết hạn → `401 key_expired` + `x-should-retry: false` (không bị che bởi `401 Invalid API key` của `validateApiKey`)**; key unrestricted vượt limit → **`429 quota_exceeded` (`keyAccess.denied`) trước `403 unrestricted_key_denied`**; key unrestricted còn hạn → `403 unrestricted_key_denied`; key restricted gọi model hợp lệ → `200`, gọi model ngoài `access.allow` → `403`; hậu tố `[1m]` bị cấm trên **cả `/v1/chat/completions` lẫn `/v1/embeddings`**; `comboStrategy === "smart"` trên `/v1/embeddings` bị ép về `"fallback"` + `sessionSticky: false`; `OPTIONS(request)` trên cả 2 route handler trả `403` không CORS khi `enforce && !ALLOW_CORS`.
  - **Chống smuggling, SSRF, `providerThinking` & lọc header/capability**: 5 vector smuggling → `400`; `isPlainObject` từ chối own keys `__proto__`, `constructor`, `prototype`; ở `MODE=log` & `enforce` xác nhận `prefetchRemoteImages` (`chatCore.js:193`) **không** fetch `http://169.254.169.254/...` và `credentials.rawHeaders` (`chatCore.js:183`) không chứa `x-9r-peer-token`/`authorization`/`cookie`; ở `enforce` bỏ qua `providerThinking` (`chatCore.js:119-129`); spoof `User-Agent: claude-cli` (kiểm chứng cả `clientRawRequest.headers` lẫn tham số `userAgent` tại `chat.js:274,324`), `x-app: cli`, `anthropic-beta`, `originator`, `openai-intent`, `x-initiator` không kích hoạt `isNativePassthrough` hay `handleBypassRequest` (`chat.js:106-108`, `chatCore.js:82`), giữ `X-9Router-Token-Saver: off`; xác nhận `chat.js:110`, `chat.js:208` truyền capability rỗng (không kích `capacityAdapter.js:96`) và `combo.js` tắt toàn bộ heuristic `vision`/`audio`/`pdf` qua combo/fusion/nested/adapter.
  - **Type & bounds validation**: 15 trường chat + các trường embeddings (kiểu sai, `NaN`, ngoài miền, key thừa → `400`).
  - **Biên độ `readJsonBodyWithLimit` & UTF-8**: `Content-Encoding: gzip`/`br` → `415`; `request.body === null`, `Content-Length: 100abc`, JSON `null`/`[]`, `body.model: 123` / `{}` → `400` ở cả `log` & `enforce` (không crash `500` tại `model.js:40`); tiếng Việt/Nhật `.length < 786432` nhưng UTF-8 byte `> 786432` → `413` (không trả `200`, kèm `x-should-retry: false`).
  - **Bộ phân tích data URI**: văn bản dài sau `data:image/png;base64, ` → **PASS**; `"data:image/png"` → **PASS**; multi-param MIME (`image/svg+xml;charset=utf-8;base64,...`), base64 ngắt dòng 60 cột, URL-safe `_-`, `application/octet-stream`, `data:image/svg+xml,<256+>` → `400`; tuyến tính `O(n)`.
  - **`MODE=log` & Telemetry**: vi phạm rule mới đi tiếp luồng baseline (giữ nguyên bộ trích xuất baseline `auth.extractApiKey` 2 nguồn + `getKeyAccessContext` 4 nguồn) và ghi `[INGRESS][SHADOW]` ra `<DATA_DIR>/logs/ingress-audit.jsonl`; baseline (`dashboardGuard.js` remote `/v1`, `settings.requireApiKey=true`, `keyAccess.denied`, `enforceKeyAccess`) luôn thực thi; body `≥576 KiB` / embeddings `≥48` ghi `[INGRESS][NEAR_LIMIT]`.

**Lệnh nghiệm thu Phase 3:**
```bash
cd tests && npx vitest run \
  unit/restricted-ingress/layer2-3-policy.test.js \
  unit/dashboard-guard.test.js \
  unit/key-access.test.js \
  unit/key-access-handlers.test.js \
  unit/embedding-usage-persistence.test.js
```
