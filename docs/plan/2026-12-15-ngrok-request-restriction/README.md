---
title: 0router — Hạn chế và siết chặt request từ *.ngrok-free.dev (Master Plan & Runbook)
status: completed
created: 2026-12-15
updated: 2026-12-16
reference: V-Bridge Desktop — chọn URL 9Router khi khởi động (Mục 3: Chống sử dụng ngoài app)
---

# Master Plan: Hạn chế request từ `*.ngrok-free.dev` trên `0router`

Plan gốc đã được tách thành **6 sub-plan theo thứ tự phụ thuộc và mức độ rủi ro** để dễ implement, code review, kiểm thử cô lập và rollout an toàn. Tài liệu này là **nguồn quy ước chung** (Context, bất biến phạm vi, ma trận `vnext-translate`, `.env.example`, Cutover & Rollback); chi tiết thay đổi code và test cases của từng đợt nằm trong các file phase tương ứng.

---

## Lộ trình & Danh sách Sub-plan

| Thứ tự | Sub-plan | Phạm vi chính | Phụ thuộc | Rủi ro | Milestone chốt hạ |
|---|---|---|---|---|---|
| **Phase 1** | [01-baseline-security-patches.md](./01-baseline-security-patches.md) | 4 bản vá bảo mật nền toàn cục (`/systemone`, MiMo outbound strip + cookie log, global log/DB redaction, `AUDIT-002` + `usageRepo` `usageCallId`/`status`/`throwOnError`) + HTTP `413`/`415` | Không | Thấp | Merge ngay độc lập, không ảnh hưởng `localhost` |
| **Phase 2** | [02-layer1-core-and-packaging.md](./02-layer1-core-and-packaging.md) | `restricted-ingress-core.cjs` (env fail-closed, `<DATA_DIR>/.env`, multi-source host scan, raw-path allowlist, JSONL audit), Tầng 1 `custom-server.js`, `cli.js`, `instrumentation.js`, 3 packager & scripts | Phase 1 | Trung bình | Chặn sớm trước Next.js `128mb`/`308`/`.rsc`/`Upgrade` + chạy HTTP integration test thật |
| **Phase 3** | [03-layer2-and-layer3-policy-guard.md](./03-layer2-and-layer3-policy-guard.md) | `src/lib/security/restrictedIngress/` (tách SRP), Tầng 2 (`proxy.js`, `dashboardGuard.js`), Tầng 3A (payload strict allowlist, data URI `O(n)`, auth 6 bước hợp nhất 1 tra cứu DB, endpoint-kind đệ quy, anti-smuggling, chặn SSRF `prefetchRemoteImages` & `providerThinking`, lọc CLI headers/`userAgent`, tắt capability & Smart Router) | Phase 1, 2 | Trung bình | Khóa đủ bề mặt, phân tách endpoint/key và phát telemetry `[INGRESS][SHADOW]` / `[INGRESS][NEAR_LIMIT]` |
| **Phase 4** | [04-layer4-redaction.md](./04-layer4-redaction.md) | Tầng 4 Redaction 2 lớp (`AsyncLocalStorage` `restrictedLogContext.js`, `logger.js`, `debugLog.js`, `createNoOpLogger`, `buildRequestDetail` metadata-only, `formatSafeErrorForLog` toàn tuyến) | Phase 1, 3 | Thấp–TB (cơ học) | **Milestone Staging/Prod `MODE=log`**: Có thể deploy `MODE=log` an toàn 100% để đo dữ liệu thật từ `vnext-translate` mà không rò rỉ prompt/secret |
| **Phase 5A** | [05a-layer3-cancellation-and-abort.md](./05a-layer3-cancellation-and-abort.md) | Tầng 3B (phần 1): `abortableSleep`, `isClientAbortError` (`ResponseAborted` + `AbortError`) xuyên suốt 7 executor/`tokenRefresh`/`embeddingsCore`/`combo`, tách `FUSION_PANEL_CANCELLED` | Phase 3, 4 | Trung bình–Cao | Hủy upstream & dừng mọi vòng retry/backoff ngay lập tức khi client ngắt kết nối |
| **Phase 5B** | [05b-layer3-billing-and-inflight.md](./05b-layer3-billing-and-inflight.md) | Tầng 3B (phần 2, `enforce`-only): `usageCommitter` (`pendingEntries[]`, `accept`/`promote`/`commitOnClientCancel`/`discard`) cho SSE/JSON/`sseToJsonHandler`/fusion/nested combo, 4 mốc `client_cancel`, ước tính Gemini embeddings, `MAX_INFLIGHT_PER_KEY` | Phase 1, 3, 5A | Cao | **Milestone Cutover `MODE=enforce`**: Hoàn tất kiểm soát billing & quota chính xác trên SQLite thực tế |

---

## 1. Context & Mục tiêu

Khi `0router` được mở ra public Internet thông qua tunnel ngrok (`*.ngrok-free.dev`) cho cả **V-Bridge Desktop** lẫn **Cloudflare Worker (`NINEROUTER_SUMMARY_URL`)**, toàn bộ bề mặt HTTP của `0router` (dashboard, `/_next/static/*`, các route `/api/*`, toàn bộ `/v1/*`, `/v1beta/*`, `/codex/*`, `/responses`, `/systemone`, và nhánh `mimo-login` proxy) đều có thể bị chạm tới nếu không khóa theo nguồn ingress. Ngoài ra, nếu API key nhúng trong bản desktop bị trích xuất, kẻ lạm dụng có thể lợi dụng key đó qua tunnel để chạy coding agent (`tools`, multi-format smuggling), gửi ảnh/file multimodal, đẩy body khổng lồ (DoS RAM qua `proxyClientMaxBodySize = "128mb"` hoặc `h2c`), gọi chéo endpoint (`/v1/embeddings` bằng model chat), nâng bậc reasoning đắt tiền, hoặc né đo đếm `checkKeyLimits`.

**Nguyên tắc phạm vi bất biến (áp dụng riêng cho `*.ngrok-free.dev`, giữ nguyên 100% hành vi nghiệp vụ trên `http://localhost:20128/v1`):**
- Mọi kiểm tra chặn route, siết API key, phân tách loại dịch vụ theo endpoint, giới hạn kích thước body, strict payload allowlist, gỡ CORS, lọc capability và cơ chế billing bổ sung (deferred combo commit, `finalizeOnDisconnect`, ước tính token embeddings, in-flight cap) **chỉ kích hoạt theo phạm vi restricted ingress** (xem Bảng phạm vi kích hoạt ở §2.1).
- Nếu request **không** khớp restricted ingress (đặc biệt là `http://localhost:20128/v1`, `http://127.0.0.1:20128/v1`, `http://[::1]:20128/v1`, kể cả local tool / local proxy nội bộ không mang `*.ngrok-free.dev`): thoát sớm ngay lập tức (`bypass`), **không** đọc/chặn `request.body`, **không** khóa route/model/tools/multimodal, **không** thay đổi auth, CORS hay hành vi ghi usage hiện tại (bao gồm hợp đồng không ghi usage ước tính cho embeddings local trong [`tests/unit/embedding-usage-persistence.test.js:70-90`](../../../tests/unit/embedding-usage-persistence.test.js#L70-L90)).
- **Không** dùng chế độ "chặn toàn bộ mọi proxied request" để tránh ảnh hưởng tới local proxy hoặc tunnel nội bộ khác gọi vào `http://localhost:20128/v1`.
- **Ngoại lệ các bản vá bảo mật nền toàn cục (tách bạch rõ tại [Phase 1](./01-baseline-security-patches.md))**: 4 bản vá bảo mật nền không làm thay đổi hành vi nghiệp vụ hợp lệ của `http://localhost:20128/v1` nhưng cần có trước khi mở tunnel public:
  1. Bổ sung `"/systemone"` vào `PUBLIC_PREFIXES` (`src/dashboardGuard.js:38`) để vá lỗ hổng gọi `POST /systemone` không auth từ xa trong giai đoạn chạy `MODE=log`.
  2. Vệ sinh header nội bộ `x-9r-*`, `x-api-key`, `x-goog-api-key` ở ranh giới outbound MiMo (`src/lib/mimoLoginSession.js:535-565`), xóa dòng log raw `Cookie` ở `src/proxy.js:36`, và áp trần `contentLength` toàn cục + copy `rawHeaders` đã lọc token bí mật cho nhánh `h2c` downgrade (phần `h2c` triển khai tại [Phase 2](./02-layer1-core-and-packaging.md)).
  3. Bật lại `maskSensitiveHeaders()` trong `open-sse/utils/requestLogger.js` + cắt `?key=` khỏi URL upstream trong log (`chatCore.js:525`, `requestLogger.js:160,250`, `proxyFetch.js:401,417`) + defense-in-depth `requestDetailsRepo.js` (giữ `x-9r-real-ip` để không vỡ test hiện có).
  4. Khắc phục lỗ hổng có sẵn `AUDIT-002` trong `src/lib/db/repos/usageRepo.js` bằng khóa định danh ổn định dạng hash/opaque (tách thành task/commit độc lập trước cutover production).

**Yêu cầu vận hành bắt buộc cho môi trường public:**
- Môi trường mở public qua `*.ngrok-free.dev` (đặc biệt khi dùng `RESTRICTED_INGRESS_TOKEN`) **bắt buộc chạy qua wrapper `custom-server.js`** (`make deploy` / CLI, Docker image đã build bản vá, hoặc `node custom-server.js --port 20128`). **Không** hỗ trợ nhận diện token-only trên bare `next start` / `next dev`.

**Giới hạn đã biết (kế thừa từ `plan.md` mục 3):**
- Trên public Internet, nếu hai client cùng đi tới `*.ngrok-free.dev` và gửi payload hợp lệ giống nhau bằng cùng bearer API key, server không thể phân biệt tuyệt đối đâu là binary desktop chính chủ.
- Trọng tâm triển khai là **khóa chặt bề mặt & giảm giá trị lạm dụng với cấu hình tối giản** (chỉ giữ 2 ngưỡng kích thước thực sự cần thiết: `MAX_BODY_BYTES` và `MAX_EMBED_INPUTS`, không thêm `MAX_MESSAGES`, `MAX_TOTAL_CHARS`, `MAX_TOKENS`, `IP_RPM`/`KEY_RPM`), đồng thời:
  - **Không ảnh hưởng** endpoint local `http://localhost:20128/v1` (và `127.0.0.1` / `[::1]`).
  - **Không làm gián đoạn SSE streaming** trên `POST /v1/chat/completions`.
  - **Không làm hỏng client đang lưu hành** nhờ mặc định an toàn `RESTRICTED_INGRESS_MODE=log` và lộ trình `off` → `log` → `enforce`.

---

## 2. Kiến trúc phòng thủ theo tầng & Quy ước chung

| Tầng | Sub-plan | Phạm vi file chính | Tóm tắt biện pháp | Lưu ý vận hành |
|---|---|---|---|---|
| **Tầng 0: Ngrok Edge (tùy chọn)** | Runbook (§5 bên dưới) | Tunnel `*.ngrok-free.dev` | - Dùng **ngrok Traffic Policy** (nếu gói hỗ trợ) chặn sớm route ngoài `/v1/chat/completions` và `/v1/embeddings`.<br>- Khi gắn secret header biên `x-9r-ingress-token`: **bắt buộc chạy `remove-headers` (`["x-9r-ingress-token"]`) TRƯỚC rồi mới `add-headers`** (theo tài liệu ngrok, `add-headers` nối thêm giá trị nếu header đã tồn tại).<br>- **Không** chạy ngrok với `--host-header=rewrite` làm mất host gốc nếu không bật ingress token qua `custom-server.js`. | Ngrok free tier có giới hạn rule/băng thông. Không dùng subdomain ngrok cấp lại được làm fallback vĩnh viễn. |
| **Tầng 1: HTTP Ingress Wrapper** | [Phase 2](./02-layer1-core-and-packaging.md) | `custom-server.js`, `restricted-ingress-core.cjs`, `cli/cli.js`, packagers | Phân loại đúng 1 lần (`classifyRestrictedIngressAtLayer1`, gồm suy luận peer IP & xóa `x-forwarded-for`), quét mọi `Host` trong `rawHeaders` + `X-Forwarded-Host` + `Forwarded`, SHA-256 `timingSafeEqual` + xóa đồng bộ `x-9r-ingress-token`/`x-9r-*` giả mạo khỏi `headers` & `rawHeaders`, chặn `Upgrade`/`h2c`, chặn sớm `Content-Encoding` ≠ `identity` (`415`), raw-path allowlist, body cap & replay bằng `IncomingMessage`/`Readable` mới. | Cả 3 packager copy `restricted-ingress-core.cjs` cạnh `custom-server.js`; audit writer dùng singleton `globalThis` tránh race rotate giữa các module instance. Server child tự nạp `RESTRICTED_INGRESS_*` từ `<DATA_DIR>/.env` theo `dataDir.js:14-39`. |
| **Tầng 2: Next.js Proxy Middleware** | [Phase 1](./01-baseline-security-patches.md), [Phase 3](./03-layer2-and-layer3-policy-guard.md) | `src/proxy.js`, `src/dashboardGuard.js`, `src/lib/mimoLoginSession.js` | `matcher: ["/:path*"]` + fast-path static non-restricted; `MODE=log` ghi shadow rồi **luôn rơi xuống `mimo-login` / `dashboardProxy`**; `MODE=enforce` khóa route/CORS/key; strip outbound MiMo & `/systemone` trong `PUBLIC_PREFIXES`. | Baseline: `canAccessPublicLlmApi()` (`dashboardGuard.js:161-165,228-230`) yêu cầu API key hoặc `x-9r-cli-token` cho remote `/v1/*` kể cả khi `settings.requireApiKey=false`. |
| **Tầng 3: Payload, Endpoint-Kind, Cancellation & Billing** | [Phase 3](./03-layer2-and-layer3-policy-guard.md), [Phase 5A](./05a-layer3-cancellation-and-abort.md), [Phase 5B](./05b-layer3-billing-and-inflight.md) | `src/lib/security/restrictedIngress/*`, routes, `chat.js`, `embeddings.js`, `keyAccess.js`, `open-sse/*` | Strict allowlist 15 trường chat + embeddings, data URI `O(n)`, ép `FORMATS.OPENAI`, chặn SSRF `prefetchRemoteImages` & `providerThinking`, lọc CLI headers/`userAgent`, tắt capability/`autoSwitch`/Smart Router, xác minh `kind`/`type` thực tế đệ quy, `abortableSleep` + `FUSION_PANEL_CANCELLED`, `usageCommitter` (`pendingEntries[]` + pass-through sau `accept()` + `usageCallId` + 4 mốc `client_cancel` không cộng `+2000` buffer), Gemini embedding estimate, `MAX_INFLIGHT_PER_KEY` giữ xuyên suốt SSE. | Phân tách rõ 3 mức phạm vi kích hoạt (§2.1). Không buffer SSE stream. |
| **Tầng 4: Audit Log & Redaction 2 lớp** | [Phase 1](./01-baseline-security-patches.md), [Phase 2](./02-layer1-core-and-packaging.md), [Phase 4](./04-layer4-redaction.md) | `restrictedLogContext.js`, `logger.js`, `debugLog.js`, `requestDetail.js`, `requestLogger.js`, `proxyFetch.js`, `requestDetailsRepo.js`, `usageRepo.js`, toàn tuyến error logs | JSONL audit `<DATA_DIR>/logs/ingress-audit.jsonl`, `AsyncLocalStorage` cho `logger.js` & `dbg`, `createNoOpLogger()`, `buildRequestDetail()` metadata-only, `formatSafeErrorForLog` toàn tuyến, global `?key=`/`maskSensitiveHeaders()` & `AUDIT-002`. | Không ghi prompt/response/raw key/token/cookie/`?key=` hay chuỗi lỗi upstream cho restricted ingress. |

### 2.1. Thống nhất 3 mức phạm vi kích hoạt xuyên suốt hệ thống

| Điều kiện kích hoạt | Hành vi áp dụng |
|---|---|
| **`isRestrictedIngress`** (mọi mode: `off`, `log`, `enforce`) | Nhận diện ingress (`matchesRestrictedIngress`), `isLocalRequest` luôn trả `false`, vệ sinh/strip header `x-9r-*` & `x-9r-ingress-token` đồng bộ trên `req.headers` + `req.rawHeaders`, lọc outbound MiMo, redaction tập trung (`createNoOpLogger`, `buildRequestDetail` metadata-only, `formatSafeErrorForLog` cho toàn bộ đường lỗi upstream ở Phase 4), ghi audit file. |
| **`isRestrictedIngress && mode !== "off"`** (`log` và `enforce`) | Ngoại lệ phòng vệ tầng vận chuyển & an toàn handler (nhóm 1 & 2 của Bảng quyết định §2.2): từ chối trùng `Host` (`400` cho HTTP & `Upgrade`), `Content-Encoding` ≠ `identity` (`415`), `Content-Length` sai `/^\d+$/` (`400`), trần RAM phòng vệ `logMaxBodyBytes` 4–8 MiB (`413` + `Connection: close`), `request.body === null` / JSON hỏng / non-plain-object / `body.model` thiếu hoặc phi-string (`400` để không crash `500` ở `model.js:40`). *(Ở `MODE=off`, các kiểm tra chặn này đều tắt để giữ nguyên luồng baseline.)* |
| **`isRestrictedIngress && mode === "enforce"`** | Thực thi chặn toàn bộ policy mới (route/method/`Upgrade`/body `> 768 KiB`/payload/auth/endpoint-kind/model), strip `Access-Control-Allow-*` (khi `!ALLOW_CORS`), ép `FORMATS.OPENAI` + tắt `isNativePassthrough` + tắt `handleBypassRequest` + lọc CLI headers/`userAgent` + empty capability set (`autoSwitch: false`) + tắt Smart Router (`comboStrategy === "smart"` → `"fallback"`, `sessionSticky: false`, `resolveSmartChoice: null`), **và toàn bộ thay đổi billing/cancellation/quota** (deferred combo commit gồm `sseToJsonHandler`, fusion, nested combo & `commitOnClientCancel()`, `finalizeOnDisconnect`, `usageCallId` chống dedup, Gemini embedding estimated tokens, `MAX_INFLIGHT_PER_KEY`). |

### 2.2. Bảng quyết định hành vi xuyên suốt 3 mode (`off` / `log` / `enforce`) cho restricted ingress

| Nhóm tình huống | `MODE=off` | `MODE=log` (Shadow) | `MODE=enforce` |
|---|---|---|---|
| **1. Lỗi transport / trần RAM phòng vệ** (`Content-Length` sai `/^\d+$/`, `Content-Encoding` ≠ `identity`, body `> logMaxBodyBytes` 4–8 MiB, `request.body === null`) | Luồng baseline hiện hành (không can thiệp) | Trả ngay **`400` / `415` / `413` + `Connection: close`** (chống bơm 128 MiB và không gọi handler khi chưa đọc được body) | Trả ngay **`400` / `415` / `413` + `Connection: close`** |
| **2. Payload làm handler không thể xử lý an toàn** (JSON hỏng, body không phải plain object như `null`/`[]`/số/chuỗi, hoặc `body.model` thiếu / không phải `string` gây crash `.includes("/")` tại `open-sse/services/model.js:40`) | Luồng baseline hiện hành (không can thiệp) | Ghi `[INGRESS][SHADOW]` + trả ngay **`400 Invalid request body/model`** (tuyệt đối không đẩy `null` hoặc `model` phi-string vào handler gây `500`) | Ghi `[INGRESS]` + trả ngay **`400 Invalid request body/model`** |
| **3. Vi phạm policy restricted-ingress mới** (route/method ngoài allowlist, `Upgrade`, body `768 KiB < bytes ≤ logMaxBodyBytes`, strict key/type/smuggling/data URI, `?key=`/`x-goog-api-key`/`x-9r-cli-token`, `REQUIRE_RESTRICTED_KEY=true`, endpoint-kind mismatch, `ALLOWED_*MODELS`, strip `ACAO: *`) | Bỏ qua (vẫn giữ `isLocalRequest=false`, vệ sinh header & redaction) | Ghi **`[INGRESS][SHADOW]`** và **luôn quay về / đi tiếp luồng baseline hiện hành** (ở `proxy.js` luôn đi qua `mimo-login` / `dashboardProxy`, không short-circuit `NextResponse.next()`, không đổi CORS, không hủy stream ở `768 KiB`) | Ghi **`[INGRESS]`** và **từ chối** (`400`/`401`/`403`/`413`, `x-should-retry: false`, strip CORS nếu `!ALLOW_CORS`) |
| **4. Quy tắc baseline sẵn có của `0router`** (`dashboardGuard.js` dashboard/JWT/local-only & `canAccessPublicLlmApi` cho remote `/v1/*`, `settings.requireApiKey=true`, `keyAccess.denied`, per-key `enforceKeyAccess`) | **Luôn giữ nguyên** | **Luôn giữ nguyên** (tuyệt đối không làm yếu auth/quota/dashboard guard hiện có) | **Luôn giữ nguyên** |

---

## 3. Đối chiếu thực tế với mã nguồn `vnext-translate`

Rà soát toàn bộ caller gọi 9Router trong mã nguồn tham chiếu `vnext-translate` (cả Desktop lẫn Cloudflare Worker `NINEROUTER_SUMMARY_URL` đều đi qua `*.ngrok-free.dev`):

| Luồng gọi 9Router | File nguồn (`vnext-translate`) | Route & kiểu payload | Kích thước body tối đa | Ghi chú |
|---|---|---|---|---|
| **Desktop — Live Record** | `src-tauri/src/commands/ninerouter_translation.rs:1081-1093` (key build-time `L1464-1475`) | `POST /v1/chat/completions` (`stream: true`, `content: string`, header `X-9Router-Token-Saver: off`) | ~101–128 KiB (32 KiB source + 16 KiB context + 16 KiB filler + 2×16 KiB prev + prompt) | 2 messages; fallback `output_truncated` dùng `max_tokens` tới `8192`; key nhúng lúc build |
| **Desktop — Speaker Retranslation** | `src-tauri/src/commands/ninerouter_translation.rs:782-796` | `POST /v1/chat/completions` (`stream: false`, `content: string`, `NINEROUTER_SUMMARY_MODEL`) | ~50–64 KiB | 2 messages; `max_tokens` tới `8192` |
| **Desktop — Quick Translate** | `src-tauri/src/quick_translate.rs:110` | `POST /v1/chat/completions` (`stream: true`, `content: string`) | 150 KB source + JSON escape ≈ ~200–300 KiB | 2 messages; `max_tokens` tới `65536` |
| **Worker — Desktop Translate Proxy (legacy/active)** | `server/src/lib.rs:221`; `server/src/desktop_proxy.rs:10, 71-103`; `server/wrangler.toml:23` | `POST /v1/chat/completions` (proxy cho `/v1/desktop/translate` với 3 role `primary`→`translate`, `fallback`→`translate-fallback`, **`retranslate`→`NINEROUTER_SUMMARY_MODEL` (`ai-summary`)**; dùng `NINEROUTER_TRANSLATE_API_KEY` riêng hoặc fallback sang `NINEROUTER_SUMMARY_API_KEY`) | Trần `desktop_proxy.rs`: **`768 KiB`** | Cần kiểm tra env production xem Worker có cấu hình key thứ 4 (`NINEROUTER_TRANSLATE_API_KEY`) không; nếu có phải cấp cả `ai-summary` cho role `retranslate` |
| **Worker — Meeting AI Summary** | `server/src/record_ai.rs:246-274, 935-944`; `server/wrangler.toml:23-25` | `POST /v1/chat/completions` (`stream: true`, `content: string`, **`response_format: {"type":"json_object"}`**) | `input_budget ≈ 236 KB` + JSON escape ≈ ~350–512 KiB | 2 messages; `max_tokens = 60000` |
| **Worker — Project AI Chat** | `server/src/project_chat.rs:335-337`; `server/wrangler.toml:27-29` | `POST /v1/chat/completions` (`stream: true`, `content: string`) | `input_budget ≈ 119 KB` + JSON escape ≈ ~160–200 KiB | Tối đa 14 messages; `max_tokens = 8000` |
| **Worker — Public Site Chat** | `server/src/public_chat.rs:26-34, 78-98, 156-160` | `POST /v1/chat/completions` (`stream: true`, `content: string`, key riêng `NINEROUTER_PUBLIC_API_KEY`) | ~22–28 KiB | Tối đa 41 messages; `max_tokens = 1000` |
| **Worker — Qdrant Embeddings** | `server/src/embedding.rs:88-101`; `server/src/search_index.rs:24-28` | **`POST /v1/embeddings`** (`input: string[<=64]`, model `model-embedding`) | Thực tế ~96 KiB/part (`PART_CHUNKS=16`), trần 64 chunks ≈ ~384 KiB | `MAX_BATCH = 64` |

> **Lưu ý kiểm chứng bắt buộc trước & trong Giai đoạn 1 (`MODE=log`):**
> 1. **Kiểm kê đủ các key đang dùng trên Worker**: trước cutover, kiểm tra Cloudflare Worker secrets xem có dùng `NINEROUTER_TRANSLATE_API_KEY` riêng cho `/v1/desktop/translate` hay fallback sang `NINEROUTER_SUMMARY_API_KEY` (production có thể có 3 hoặc 4 key).
> 2. **Biên độ UTF-8 tiếng Việt / tiếng Nhật**: `768 KiB` là ngưỡng khởi điểm cho staging; dùng telemetry `[INGRESS][NEAR_LIMIT]` (`≥75%`, tức `≥576 KiB` hoặc `≥48` embedding inputs) để đo khoảng trống thực tế trước khi bật `enforce`.
> 3. **Trường tắt thinking/reasoning**: kiểm tra trong Giai đoạn 1 xem `vnext-translate` có gửi trường tắt thinking (`reasoning_effort: "none" | "minimal" | "low"`, `enable_thinking: false`, `thinking: { type: "disabled" }`) hay không trước khi chốt chặn cứng.
> 4. **Key Desktop nhúng build-time (`ninerouter_translation.rs:1464-1475`)**: để không phá bản Desktop đang lưu hành, ở bước cutover cần **chuyển Worker sang key mới trước, sau đó giữ nguyên giá trị key Desktop cũ và cập nhật quyền trên chính key đó qua `PUT /api/keys/[id]`**.

**Lý do chỉ giữ 2 ngưỡng kích thước (`MAX_BODY_BYTES=786432` và `MAX_EMBED_INPUTS=64`):**
- Bỏ `MAX_TOTAL_CHARS`: `768 KiB` UTF-8 đã chặn cứng tổng số ký tự (1 ký tự ≥ 1 byte).
- Bỏ `MAX_TOKENS`: Quick Translate (`65536`) và Summary (`60000`) vốn đã ở mức trần upstream → kiểm soát chi phí bằng hạn mức token/USD per-key (`checkKeyLimits`, kèm kiểm tra pricing trên từng `provider/model` thành viên combo) hiệu quả hơn.
- Bỏ `MAX_MESSAGES`: Public Site Chat cần tới 41 messages → khóa bằng strict allowlist, cấm `tools`/multimodal/`content` dạng array và khóa model/endpoint.
- Bỏ `IP_RPM` / `KEY_RPM`: tránh tự chặn `429` cho NAT văn phòng dùng chung `NINEROUTER_API_KEY`; kiểm soát burst TOCTOU bằng tùy chọn `RESTRICTED_INGRESS_MAX_INFLIGHT_PER_KEY` per-key.

**Ma trận phân quyền bằng các API key `restricted` + xác minh loại dịch vụ (`kind`/`type`) trên từng target thực tế:**
- **Key Desktop (`NINEROUTER_API_KEY`)**: `restricted: true`, `allow` chỉ gồm các combo/model dịch LLM (theo đúng biến build-time trong `ninerouter_translation.rs:1464-1475`, vd. `translate`, `translate-fallback`, và model `NINEROUTER_SUMMARY_MODEL` cho speaker retranslation) — **không** gồm `model-embedding` và `ai-chat`. Nhờ kiểm tra loại target thực tế trước credential lookup, mọi request từ Key Desktop tới `POST /v1/embeddings` (kể cả truyền `model: "translate"` hoặc combo bị gắn sai metadata) hoặc `ai-chat` đều **luôn trả `403`**.
- **Key Worker (`NINEROUTER_SUMMARY_API_KEY`)**: `restricted: true`, `allow` gồm `ai-summary`, `ai-chat` (chat LLM) và `model-embedding` (embedding combo với mọi thành viên đều là model `embedding`). Mọi nỗ lực gọi `/v1/chat/completions` bằng `model-embedding` hoặc gọi `/v1/embeddings` bằng `ai-summary`/`ai-chat` đều trả **`403`**.
- **Key Worker Translate (nếu bật `NINEROUTER_TRANSLATE_API_KEY` riêng cho `/v1/desktop/translate`)**: `restricted: true`, `allow` phải gồm đủ cả 3 role trong `desktop_proxy.rs:98-103` & `wrangler.toml:23`: `translate` (`primary`), `translate-fallback` (`fallback`), và **`ai-summary` (`retranslate`, theo `NINEROUTER_SUMMARY_MODEL`)** (nếu fallback sang `NINEROUTER_SUMMARY_API_KEY` thì thêm `translate`, `translate-fallback` vào allowlist của key Worker).
- **Key Public Site Chat (`NINEROUTER_PUBLIC_API_KEY`)**: `restricted: true`, `allow` chỉ gồm `ai-chat` kèm hạn mức sử dụng riêng; mọi request tới `/v1/embeddings` đều bị **`403`**.

**Ngoài phạm vi đợt này (có thể bổ sung sau nếu cần):**
- Rate limiting theo IP/key (`IP_RPM`/`KEY_RPM`) trong `0router` (nếu cần sẽ cấu hình ở ngrok Traffic Policy / Cloudflare Edge sau khi có số liệu thực tế).
- Lớp friction HMAC ký request từ client desktop (cần thay đổi cả bản build desktop).

---

## 4. Cấu hình biến môi trường (`.env.example`)

Bổ sung mục cấu hình tối giản vào [`.env.example`](../../../.env.example) (thực hiện ở [Phase 2](./02-layer1-core-and-packaging.md)), kèm ghi chú rõ cơ chế nạp theo từng môi trường triển khai:

```env
# Restricted public ingress policy (scoped strictly to *.ngrok-free.dev; never affects http://localhost:20128/v1)
# Runtime loading notes:
#   - Production public exposure MUST run via custom-server.js (Docker patched image / make deploy / node custom-server.js --port 20128).
#   - Docker: loaded via --env-file / docker-compose environment (NOTE: changing env requires RECREATING the container, not just `docker compose restart`).
#   - CLI / Tray / OS Autostart (make deploy): put RESTRICTED_INGRESS_* overrides in <DATA_DIR>/.env
#     (loaded inside the server child on every boot using dataDir.js resolution; survives app dir wipes & child restarts).
#   - Note: SQLite settingsRepo defaults requireApiKey=true independently of REQUIRE_API_KEY above.

# Mode: off | log | enforce (default: log for safe phased rollout; invalid values fail closed to enforce)
# RESTRICTED_INGRESS_MODE=log
# Comma-separated hostnames or leading-dot suffixes to restrict (default: .ngrok-free.dev only)
# If tunnel tier changes, append needed suffixes e.g. .ngrok-free.dev,.ngrok-free.app,.ngrok.app,.ngrok.dev,.ngrok.io
# RESTRICTED_INGRESS_DOMAINS=.ngrok-free.dev
# Optional: shared secret set by ngrok Traffic Policy (MUST run remove-headers then add-headers for x-9r-ingress-token; requires custom-server.js)
# RESTRICTED_INGRESS_TOKEN=
# Optional: allowlist of models/combos permitted through restricted ingress (all, or split by endpoint; resolved with enforceKeyAccess parity)
# RESTRICTED_INGRESS_ALLOWED_MODELS=
# RESTRICTED_INGRESS_ALLOWED_CHAT_MODELS=
# RESTRICTED_INGRESS_ALLOWED_EMBEDDING_MODELS=
# Require API keys used via restricted ingress to have per-key "restricted" access enabled
# RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY=true
# Allow CORS OPTIONS preflight & Access-Control-Allow-* headers on allowed routes (false for desktop Rust reqwest & Cloudflare Worker)
# RESTRICTED_INGRESS_ALLOW_CORS=false
# Allow POST /v1/embeddings (default true: Worker NINEROUTER_SUMMARY_URL shares *.ngrok-free.dev for Qdrant; set false if desktop-only)
# RESTRICTED_INGRESS_ALLOW_EMBEDDINGS=true

# Size, batch & concurrency caps calibrated against vnext-translate
# 768 KiB matches desktop_proxy.rs MAX_TRANSLATE_BODY (starting calibration for staging; verify via [INGRESS][NEAR_LIMIT])
# RESTRICTED_INGRESS_MAX_BODY_BYTES=786432
# Defensive Layer 1/3 RAM ceiling used while RESTRICTED_INGRESS_MODE=log (default 4 MiB; recommended 4-8 MiB)
# RESTRICTED_INGRESS_LOG_MAX_BODY_BYTES=4194304
# Layer 1 body-read timeout in ms for chunked POST / h2c buffering (default 30000; Slowloris protection)
# RESTRICTED_INGRESS_BODY_READ_TIMEOUT_MS=30000
# Matches embedding.rs MAX_BATCH = 64
# RESTRICTED_INGRESS_MAX_EMBED_INPUTS=64
# Optional per-key in-flight concurrent stream cap on restricted ingress (0 or unset = disabled; held until stream end/cancel + usage persistence)
# RESTRICTED_INGRESS_MAX_INFLIGHT_PER_KEY=0
```

**Giữ nguyên (không ảnh hưởng xuyên suốt mọi phase):**
- Toàn bộ hành vi nghiệp vụ local (`http://localhost:20128/v1`, `127.0.0.1`, `[::1]`, và local proxy non-ngrok), bao gồm hợp đồng không ghi usage ước tính cho embeddings local.
- Đường ống streaming SSE tăng dần (`pipeWithDisconnect`, `peekComboResponse`) và combo/account fallback.

---

## 5. Nghiệm thu tổng thể, Lộ trình Cutover & Rollback

### 5.1. Lệnh chạy toàn bộ unit tests & kiểm tra không regression (đa nền tảng)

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
*(Hoặc `npm --prefix tests exec -- vitest run ...` từ thư mục gốc.)*
- Trong `scripts/release-local.sh:486` và `scripts/release-windows.ps1:54`: chạy Vitest bằng `--config tests/vitest.config.js` (hoặc `cd tests && npx vitest run ...`) để nạp đúng alias `@/`, và chạy integration test HTTP thật **sau khi** đã tạo production build (trỏ `cli/app/custom-server.js` trong `release-local.sh`, hoặc `.next/standalone/custom-server.js` với build standalone trực tiếp).

### 5.2. Lưu ý cổng, entrypoint & triển khai Docker (tránh chạy nhầm image cũ / env cũ)

- `package.json` chạy `npm start` ở cổng **`20127`**, trong khi tunnel/CLI/Docker dùng **`20128`**.
- Production public **bắt buộc qua `custom-server.js` trên cổng `20128`**:
  - **Chạy trực tiếp**: `node custom-server.js --port 20128`
  - **CLI / Tray (`make deploy`)**: đặt biến `RESTRICTED_INGRESS_*` trong `<DATA_DIR>/.env`, xem log tại `<DATA_DIR>/logs/ingress-audit.jsonl` *(lưu ý: `scripts/deploy-local.sh:157-185` dừng server trước khi thay bundle nên có một khoảng gián đoạn ngắn khi restart, và cần xác minh bundle mới có đủ `custom-server.js` + `restricted-ingress-core.cjs` trước khi dừng bản cũ)*.
  - **Docker**: lưu ý [`docker-compose.yml:3`](../../../docker-compose.yml#L3) hiện kéo `image: decolua/9router:latest` (không có `build:`), còn [`start.sh`](../../../start.sh#L1) build image local `9router`. Khi triển khai bản vá bằng Docker, **bắt buộc build/tag đúng image chứa bản vá** (không để compose kéo lại image cũ), và mỗi khi đổi biến trong `--env-file` **phải recreate container** (`docker compose up -d --force-recreate` hoặc `docker rm -f && docker run --env-file ...` — vì `docker compose restart` / `docker restart` **không** nạp lại env cũ của container), sau đó kiểm tra bản ghi boot trong `ingress-audit.jsonl` và chạy smoke test qua tunnel.

### 5.3. Lộ trình Cutover An Toàn (Staging → Production)

- **Bước 0 — Kiểm tra tiên quyết trước deploy**:
  - Xác nhận đã hoàn thành [Phase 1](./01-baseline-security-patches.md) (`"/systemone"`, `mimoLoginSession.js` outbound strip, xóa cookie log `proxy.js:36`, `requestLogger.js` + `proxyFetch.js` redaction, `AUDIT-002`).
  - Kiểm kê Cloudflare Worker secrets production (xác nhận có dùng riêng `NINEROUTER_TRANSLATE_API_KEY` cho `/v1/desktop/translate` hay chỉ có 3 key).
  - Kiểm tra bảng giá ([`pricingRepo.js:51`](../../../src/lib/db/repos/pricingRepo.js#L51)) cho **từng `provider/model` thành viên thực tế** trong mọi combo được phép (`translate`, `translate-fallback`, `NINEROUTER_SUMMARY_MODEL`, `ai-summary`, `ai-chat`, `model-embedding`) đảm bảo cost tính ra khác `0` khi đặt hạn mức USD (`usageRepo.js:139-149`) *(khuyến nghị bổ sung 1 script/test tự động kiểm chứng không có thành viên nào trả cost = `0`)*.
- **Bước 1 — Deploy bản dựng với mặc định `RESTRICTED_INGRESS_MODE=log` (có thể bắt đầu ngay sau Phase 4)**:
  - Chạy đầy đủ 8 luồng `vnext-translate` (Desktop: Record, Quick Translate, Speaker Retranslation, SSE streaming, hủy giữa chừng, combo fallback; Worker: `/v1/desktop/translate` đủ cả 3 role `primary`, `fallback`, `retranslate` nếu còn hoạt động, Meeting AI Summary, Project AI Chat, Public Site Chat, Qdrant Embeddings) qua `*.ngrok-free.dev`.
  - Rà soát `<DATA_DIR>/logs/ingress-audit.jsonl`:
    - Kiểm tra `[INGRESS][SHADOW]` đảm bảo **0 false positive** và xác nhận `vnext-translate` có gửi trường tắt thinking/reasoning nào không.
    - Kiểm tra `[INGRESS][NEAR_LIMIT]` để đo biên độ UTF-8 thực tế so với `768 KiB` và `64` embedding inputs.
- **Bước 2 — Tách & khóa quyền API key theo ĐÚNG THỨ TỰ (trước khi bật `enforce`)**:
  - *(Quan trọng: `enforceKeyAccess` có hiệu lực ngay cả khi đang ở `MODE=log`, nên bắt buộc thực hiện theo đúng thứ tự dưới đây để không cắt nhầm Worker.)*
  1. **Tạo và kích hoạt key riêng cho Worker trước** (`NINEROUTER_SUMMARY_API_KEY`, và nếu tách riêng `NINEROUTER_TRANSLATE_API_KEY` cho `/v1/desktop/translate` thì cấp đủ `["translate", "translate-fallback", "ai-summary"]` cho cả 3 role `primary`/`fallback`/`retranslate` theo `desktop_proxy.rs:98-103` & `wrangler.toml:23`), cấp đúng `access` (payload [`PUT /api/keys/[id]`](../../../src/app/api/keys/[id]/route.js#L56) phải lồng trong `access`):
     ```json
     {
       "access": {
         "restricted": true,
         "allow": ["ai-summary", "ai-chat", "model-embedding"]
       }
     }
     ```
     *(Đảm bảo `model-embedding` có `combo.kind === "embedding"` với toàn bộ thành viên là model embedding; thêm `translate`/`translate-fallback` nếu Worker dùng chung key cho `/v1/desktop/translate`.)*
  2. **Cập nhật Cloudflare Worker secrets (`wrangler secret put ...`)** và kiểm tra Worker chạy ổn định trên key mới (và `NINEROUTER_PUBLIC_API_KEY` chỉ allow `["ai-chat"]`).
  3. **Sau đó mới thu hẹp quyền Key Desktop (`NINEROUTER_API_KEY`)**: do key Desktop nhúng lúc build (`ninerouter_translation.rs:1464-1475`), **giữ nguyên giá trị key cũ** và cập nhật qua `PUT /api/keys/[id]` với payload lồng trong `access` (ví dụ tên combo/model theo đúng cấu hình build-time thực tế):
     ```json
     {
       "access": {
         "restricted": true,
         "allow": ["translate", "translate-fallback", "ai-summary"]
       }
     }
     ```
  4. Theo dõi `ingress-audit.jsonl` xác nhận không còn `[INGRESS][SHADOW]` `unrestricted_key_denied`, `endpoint_model_kind_mismatch` hay `model_not_allowed` từ client thật.
- **Bước 3 — Bật `RESTRICTED_INGRESS_MODE=enforce` trên Staging (sau khi hoàn tất đủ Phase 5A & 5B, kèm recreate container nếu dùng Docker)**:
  - Xác nhận qua `https://<sub>.ngrok-free.dev`:
    - Toàn bộ luồng hợp lệ của Desktop + Worker → `200` mượt (SSE không gián đoạn).
    - Key Desktop gọi `/v1/embeddings` (với **bất kỳ** model/combo nào, kể cả `translate`) hoặc `ai-chat` → `403`.
    - `GET /dashboard`, `/_next/static/*`, `/v1/models`, `POST /v1/messages`, `/v1/responses`, `/systemone`, `/v1/chat/completions/`, `/v1/chat/completions.rsc`, WebSocket/`h2c` upgrade, smuggling (`contents`/`input`/`request`/`extra_body`), `tools` / `content` array / data URI dài / body `> 768 KiB` / embeddings `> 64` / thiếu key / `?key=` / key unrestricted → bị chặn đúng mã HTTP và không có `Access-Control-Allow-*` (khi `ALLOW_CORS=false`).
  - Xác nhận qua `http://localhost:20128`:
    - Dashboard, `/v1/models`, `/v1/messages`, `/v1/chat/completions` có `tools` + ảnh + body `> 768 KiB`, `/v1/embeddings` → hoạt động nguyên trạng.
- **Bước 4 — Cutover Production**:
  - Đặt `RESTRICTED_INGRESS_MODE=enforce` (và tùy chọn `RESTRICTED_INGRESS_TOKEN` kèm ngrok Traffic Policy `remove-headers` → `add-headers`) trong `<DATA_DIR>/.env` (CLI/direct) hoặc `--env-file` + **recreate container** (Docker).
  - Kiểm tra `<DATA_DIR>/logs/ingress-audit.jsonl` xác nhận bản ghi boot đúng `mode=enforce`, đúng domain, đúng image/build và **không** có cảnh báo `0 restricted keys`; chạy smoke test qua tunnel.
  - Giám sát `<DATA_DIR>/logs/ingress-audit.jsonl` trong 24–48 giờ đầu.

### 5.4. Kế hoạch Rollback nhanh (phân biệt rõ rollback policy vs rollback quyền key)

- **Rollback policy ingress**: đổi `RESTRICTED_INGRESS_MODE=log` (hoặc `off` khi khẩn cấp) trong `<DATA_DIR>/.env` rồi restart server (CLI/direct), hoặc cập nhật `--env-file` rồi **recreate container** (`docker compose up -d --force-recreate` — không chỉ `restart`), sau đó xác nhận boot audit & smoke test qua tunnel.
- **Rollback quyền key (lưu ý quan trọng)**: đổi `RESTRICTED_INGRESS_MODE` về `log`/`off` **KHÔNG** khôi phục quyền `access.allow` đã sửa trên API key vì `enforceKeyAccess` chạy ở baseline ngay cả trong `MODE=log`! Nếu một luồng bị `403` do thiếu model trong allowlist của key, cần cập nhật lại `PUT /api/keys/[id]` (bổ sung model vào `access.allow` hoặc tạm đặt `access.restricted: false` cho key đó) thay vì chỉ đổi `MODE`.
- **Nới lỏng cục bộ không hạ tường route**: tạm đặt `RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY=false` (và recreate nếu dùng Docker) nếu còn key legacy chưa chuyển đổi, trong khi vẫn giữ nguyên khóa bề mặt route & chống smuggling ở Tầng 1–3.

---

## 6. Rủi ro & Lưu ý vận hành

- **Bắt buộc dùng `custom-server.js` trên cổng `20128` cho public ingress**: chạy bare `next start` / `next dev` không có Tầng 1 bảo vệ trước `128mb` `cloneBodyStream`, `308`, `.rsc`, `Upgrade` và **không** hỗ trợ nhận diện token-only. Tránh nhầm `npm start` (cổng `20127`) và tránh kéo nhầm image `decolua/9router:latest` trong `docker-compose.yml:3`.
- **Docker env reload & CLI restart**: với Docker, mọi thay đổi `--env-file` (cutover lẫn rollback) bắt buộc **recreate container** (`docker compose restart` giữ env cũ). Với CLI/Tray/Autostart, luôn cấu hình `RESTRICTED_INGRESS_*` trong `<DATA_DIR>/.env` (được server child nạp lại mỗi lần boot theo `dataDir.js`), theo dõi `<DATA_DIR>/logs/ingress-audit.jsonl` thay vì stdout, và lưu ý `deploy-local.sh` có thời gian dừng ngắn khi thay bundle.
- **Cấu hình ngrok Traffic Policy cho `x-9r-ingress-token`**: luôn đặt `remove-headers` trước `add-headers` để tránh nối thêm giá trị giả mạo do client gửi sẵn.
- **Biên độ `768 KiB` với tiếng Việt / tiếng Nhật & JSON escaping**: chưa có dữ liệu production chứng minh đủ cho mọi biên bản dài; luôn rà soát `[INGRESS][NEAR_LIMIT]` trong Giai đoạn 1 trước khi chốt giá trị cuối.
- **Key Desktop nhúng build-time, pricing & `checkKeyLimits`**: nếu `NINEROUTER_API_KEY` bị lộ và chạm ngưỡng `checkKeyLimits`, toàn bộ người dùng Desktop dùng chung key sẽ nhận `429` cho tới khi phát hành bản Desktop mới với key mới hoặc nâng hạn mức. Ngoài ra cần đảm bảo đủ pricing trên từng `provider/model` thành viên combo (`pricingRepo.js:51`, nếu thiếu sẽ tính cost = `0`), theo dõi cảnh báo lỗi ghi DB usage trong `ingress-audit.jsonl`, và lưu ý `MAX_INFLIGHT_PER_KEY` dùng `globalThis` chỉ áp dụng trong phạm vi 1 tiến trình/JS realm.
- **Đổi hậu tố domain ngrok & `--host-header=rewrite`**: mặc định chỉ khóa `.ngrok-free.dev` đúng phạm vi bất biến. Nếu sau này đổi sang `.ngrok-free.app` / `.ngrok.app` / `.ngrok.dev` / `.ngrok.io` hoặc custom domain, bắt buộc cập nhật `RESTRICTED_INGRESS_DOMAINS` (và dùng kèm `RESTRICTED_INGRESS_TOKEN` qua `custom-server.js`).
- **Giới hạn bản chất public Internet**: nếu dùng chung một API key cố định cho mọi máy desktop, bất kỳ ai trích xuất được key đó vẫn có thể gửi request dịch văn bản thuần hợp lệ qua `*.ngrok-free.dev` trong phạm vi model dịch, endpoint chat và hạn mức của key.
