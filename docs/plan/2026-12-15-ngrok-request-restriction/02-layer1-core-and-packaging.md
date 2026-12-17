---
title: Phase 2 — Core CJS dùng chung, Tầng 1 (custom-server.js) & Đóng gói/Deploy
status: completed
phase: 2
depends_on: [1]
master: ./README.md
created: 2026-12-15
updated: 2026-12-16
---

# Phase 2: Core CJS dùng chung, Tầng 1 (`custom-server.js`) & Đóng gói/Deploy

> Thuộc [Master Plan: Hạn chế request từ `*.ngrok-free.dev`](./README.md).
> **Phụ thuộc:** [Phase 1](./01-baseline-security-patches.md) (khuyến nghị).

## 1. Mục tiêu & Phạm vi

Xây dựng module core CJS dùng chung không phụ thuộc ngoài (`restricted-ingress-core.cjs`) và **Tầng 1 (HTTP Ingress Wrapper)** tại [`custom-server.js`](../../../custom-server.js#L52-L124) để chặn sớm request restricted ngay trước Next.js (tránh `proxyClientMaxBodySize = "128mb"` `cloneBodyStream`, `308`, `.rsc`, WebSocket/`h2c` upgrade), đồng thời đảm bảo cả 3 packager standalone, `cli/cli.js`, `src/instrumentation.js`, scripts deploy/release và `.env.example` đều đồng bộ.

**Tài liệu tham chiếu quy ước chung:** Xem [Bảng 3 mức phạm vi kích hoạt](./README.md#21-thống-nhất-3-mức-phạm-vi-kích-hoạt-xuyên-suốt-hệ-thống) và [Bảng quyết định 3 mode](./README.md#22-bảng-quyết-định-hành-vi-xuyên-suốt-3-mode-off--log--enforce-cho-restricted-ingress) tại `README.md`.

---

## 2. Chi tiết thay đổi

### 2.1. Core dùng chung — `restricted-ingress-core.cjs` (tạo mới)
Để tránh lệch logic CJS/ESM giữa Tầng 1 (`custom-server.js`) và Tầng 2/3 (`src/proxy.js`, route handlers) trong khi tương thích 3 packager standalone (`Dockerfile`, `scripts/copy-standalone-assets.mjs`, `cli/scripts/build-cli.js`), tách một module CJS không phụ thuộc ngoài đặt cạnh `custom-server.js`.

- [ ] **Đọc cấu hình động, nạp `<DATA_DIR>/.env` an toàn & fail-closed (`loadRestrictedIngressEnv()` & `getRestrictedIngressConfig(env = process.env)`)**:
  - **Thống nhất thư mục dữ liệu & nạp file trong server child**: `loadRestrictedIngressEnv()` dùng **đúng cùng thuật toán resolve thư mục dữ liệu như [`src/lib/dataDir.js:14-39`](../../../src/lib/dataDir.js#L14-L39)** (`DATA_DIR` / platform default + fallback), chạy **bên trong server child (`custom-server.js`) mỗi lần boot** (tránh `cli/cli.js:684-696` giữ `process.env` cũ qua các lần restart child), và **chỉ nạp các biến bắt đầu bằng `RESTRICTED_INGRESS_`** chưa có trong `process.env` (không ghi đè env từ Docker `--env-file` hay shell).
  - Ghi log cấu hình đang áp dụng (`mode`, `domains`, `maxBodyBytes`, `logMaxBodyBytes`, `allowEmbeddings`, `allowCors`, `requireRestrictedKey`, `maxInflightPerKey`, `hasToken`) và cảnh báo boot vào cả console lẫn `<DATA_DIR>/logs/ingress-audit.jsonl`.
  - **Chế độ vận hành (`RESTRICTED_INGRESS_MODE`)**: mặc định **`log`**; giá trị hợp lệ `off` | `log` | `enforce`; giá trị lạ không rỗng (vd. `enforced`) → cảnh báo lớn (console + audit file) và fail-closed sang **`enforce`**.
  - **Fail-closed cho giới hạn & domain**:
    - Nhóm ngưỡng bắt buộc **số nguyên dương (`>= 1`)**: `RESTRICTED_INGRESS_MAX_BODY_BYTES` (`786432`), `RESTRICTED_INGRESS_LOG_MAX_BODY_BYTES` (`4194304` — 4 MiB, khuyến nghị `4–8 MiB`), `RESTRICTED_INGRESS_MAX_EMBED_INPUTS` (`64`), **`RESTRICTED_INGRESS_BODY_READ_TIMEOUT_MS` (`30000` — 30 giây, tối thiểu `1000`, chống Slowloris DoS khi đệm body chunked / `h2c`)**. Nếu `<= 0` (hoặc `< 1000` với timeout), `NaN`, số thập phân hoặc chuỗi rác → cảnh báo lớn và quay về mặc định an toàn.
    - Nhóm cờ giới hạn tùy chọn chấp nhận **số nguyên không âm (`>= 0`)**: `RESTRICTED_INGRESS_MAX_INFLIGHT_PER_KEY` (`0` hoặc bỏ trống = tắt; `>= 1` = bật giới hạn). Nếu `< 0`, `NaN`, số thập phân hoặc chuỗi rác → cảnh báo lớn và đặt về `0` (tắt an toàn).
    - `RESTRICTED_INGRESS_DOMAINS` (mặc định `.ngrok-free.dev`): nếu rỗng/toàn khoảng trắng → cảnh báo và quay về `.ngrok-free.dev`.
    - Các cờ boolean: `RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY` (mặc định `true`), `RESTRICTED_INGRESS_ALLOW_CORS` (mặc định `false`), `RESTRICTED_INGRESS_ALLOW_EMBEDDINGS` (mặc định `true`), `RESTRICTED_INGRESS_TOKEN`, `RESTRICTED_INGRESS_ALLOWED_MODELS`, `RESTRICTED_INGRESS_ALLOWED_CHAT_MODELS`, `RESTRICTED_INGRESS_ALLOWED_EMBEDDING_MODELS`.
- [ ] **Chuẩn hóa host, quét đa nguồn & so khớp domain (độc lập với `MODE`)**:
  - `normalizeHost(raw)`: lowercase, trim, bỏ ngoặc IPv6 & port (`:443`, `:20128`, `[::1]:20128`), bỏ dấu chấm FQDN cuối (`DEMO.NGROK-FREE.DEV.:443` → `demo.ngrok-free.dev`).
  - Quy tắc khớp: entry bắt đầu bằng `.` chỉ khớp subdomain thực sự (`host.endsWith(suffix) && host.length > suffix.length`, không khớp `ngrok-free.dev`, `evil-ngrok-free.dev`, `localhost`, `127.0.0.1`, `::1`); entry không bắt đầu bằng `.` khớp chính xác hostname.
  - Quét toàn bộ ứng viên host trên: mọi giá trị `Host` (đọc trực tiếp từ mọi cặp tên/giá trị trong `req.rawHeaders`), mọi phần tử phân tách bằng dấu phẩy của `X-Forwarded-Host` và `x-9r-forwarded-host`, và mọi tham số `host=` trong RFC 7239 `Forwarded` (kể cả ngoặc kép `host="demo.ngrok-free.dev:443"`).
  - Hàm xác thực token biên bằng SHA-256 + `crypto.timingSafeEqual` (digest 32 byte cố định, không bao giờ ném `RangeError` khi lệch độ dài).
- [ ] **Allowlist route & method (`isAllowedRestrictedRoute(method, rawPathname, config)`)**:
  - Exact match trên raw pathname (phân biệt hoa/thường, không tự bỏ `/` cuối, không gộp `//`, không bỏ `.rsc`, không giải mã `%76`):
    - `POST /v1/chat/completions`
    - `POST /v1/embeddings` (khi `RESTRICTED_INGRESS_ALLOW_EMBEDDINGS=true`, mặc định `true`)
    - `OPTIONS` trên đúng route cho phép chỉ khi `RESTRICTED_INGRESS_ALLOW_CORS=true` (mặc định `false`).
  - Mọi path/method khác → `403` (JSON OpenAI-compatible cho API) hoặc `404` (HTML/dashboard/tài nguyên tĩnh), kèm `x-should-retry: false`.
- [ ] **Persistent JSONL audit log writer (`<DATA_DIR>/logs/ingress-audit.jsonl`) & tương thích đa module instance**:
  - `restricted-ingress-core.cjs` **chỉ sử dụng Node built-ins (`crypto`, `fs`, `path`, `os`)**, không có phụ thuộc ngoài — để `custom-server.js` nạp trực tiếp qua `require("./restricted-ingress-core.cjs")` trong khi Next.js có thể bundle an toàn vào `src/proxy.js`, `src/instrumentation.js` và route handlers.
  - Vì `custom-server.js`, `src/proxy.js` và route handlers là **các module instance tách biệt** trong cùng 1 tiến trình Node standalone, lưu singleton audit writer / rotation lock trên **`globalThis[Symbol.for("9router.restrictedIngressAuditWriter")]`** kèm `try/catch` chịu lỗi `ENOENT` khi rename để tránh race xoay vòng file giữa Tầng 1, Tầng 2 và Tầng 3.
  - Ghi mọi sự kiện `[INGRESS]`, `[INGRESS][SHADOW]`, `[INGRESS][NEAR_LIMIT]`, bản ghi cấu hình boot và cảnh báo `0 restricted keys` ra file JSONL xoay vòng theo dung lượng dưới `<DATA_DIR>/logs/ingress-audit.jsonl` (**mặc định xoay vòng ở `10 MiB`, giữ tối đa `3` file** để tránh đầy đĩa khi chạy `MODE=log` nhiều ngày; cùng cách resolve thư mục như `src/lib/dataDir.js:14-39`), đồng thời in ra console/logger khi chạy Docker/foreground.
  - Chỉ ghi metadata (`ts`, `mode`, `action`, `reason`, `method`, `pathname`, `host`, `bytes`, `model`, `maskedKey`, `status`), lọc sạch CR/LF (`[\r\n\x00-\x1f\x7f]`) và cắt trần độ dài (`host ≤ 255`, `pathname ≤ 256`, `model ≤ 128`).

### 2.2. Tầng 1: Early Ingress Gate & Replay an toàn tại `custom-server.js`
Hiện tại [`custom-server.js`](../../../custom-server.js#L52-L124) chỉ đóng dấu `x-9r-real-ip`/`x-9r-via-proxy`/`x-9r-peer-token`, cho `upgrade` non-`h2c` đi thẳng, và đệm `h2c` không trần trước khi gọi Next.js.

- [ ] **Nạp `<DATA_DIR>/.env` ngay đầu `custom-server.js`**:
  - Gọi `loadRestrictedIngressEnv()` ngay đầu file (mỗi lần server child boot) để nạp biến `RESTRICTED_INGRESS_*` mà không bị dính `process.env` cũ của launcher `cli.js:684-696`.
- [ ] **Bước phân loại chung `classifyRestrictedIngressAtLayer1(req, config)` (chạy ĐÚNG 1 LẦN trước HTTP, `upgrade` và `h2c` buffering)**:
  - Nếu `req[INGRESS_STATE]` đã tồn tại (request replay từ nhánh `h2c`): giữ nguyên trạng thái đã xác thực, **không** chạy lại bước xóa header làm mất marker nội bộ.
  - Ngược lại, thực hiện theo đúng thứ tự:
    1. Đọc **mọi** cặp tên/giá trị `Host` trực tiếp từ `req.rawHeaders` (`hostValues[]`): ghi nhận `hasDuplicateHost = hostValues.length > 1`.
    2. Đưa **tất cả phần tử trong `hostValues[]`** (không chỉ `req.headers.host`!), mọi phần tử nối phẩy của `X-Forwarded-Host`, và mọi `host=` trong RFC 7239 `Forwarded` vào hàm so khớp domain restricted **trước khi quyết định bypass** (bảo đảm cả 2 thứ tự `Host` trùng — `localhost` trước hay `*.ngrok-free.dev` trước — đều phân loại đúng `isRestricted = true`).
    3. Nếu `RESTRICTED_INGRESS_TOKEN` được cấu hình: xác thực `req.headers["x-9r-ingress-token"]` bằng `crypto.timingSafeEqual` trên digest **SHA-256** (32 byte cố định).
    4. Suy luận peer IP (`socketIp`, `isLoopbackProxy`, `x-forwarded-for`, `x-real-ip`, `viaProxy` — **chuyển trọn vẹn logic từ [`custom-server.js:57-65`](../../../custom-server.js#L57-L65) vào đây** thay vì để lại ở `wrapped()`, tránh mất/ghi đè `x-9r-real-ip` trên nhánh `h2c` replay) và lưu `{ isRestricted: hostMatched || tokenMatched, hasDuplicateHost, forwardedHosts, tokenMatched }` lên symbol nội bộ `req[INGRESS_STATE]`.
    5. **Lọc đồng bộ trên cả `req.headers` lẫn `req.rawHeaders`**: xóa `x-forwarded-for` (bảo toàn [`custom-server.js:67`](../../../custom-server.js#L67)), mọi header nội bộ giả mạo (`x-9r-forwarded-host`, `x-9r-restricted-ingress`, `x-9r-real-ip`, `x-9r-via-proxy`, `x-9r-peer-token`) **và xóa vô điều kiện `x-9r-ingress-token`** khỏi **cả hai** biểu diễn `req.headers` và `req.rawHeaders` (ngăn header giả mạo hoặc token bí mật lọt lại vào `replay.rawHeaders`).
    6. Đóng dấu lại đồng bộ các header nội bộ đáng tin cậy (`x-9r-real-ip`, `x-9r-peer-token`, `x-9r-via-proxy` khi `viaProxy`, `x-9r-forwarded-host` chỉ khi `forwardedHosts.length > 0`, và `x-9r-restricted-ingress: "1"` nếu `tokenMatched`) vào `req.headers` (và `req.rawHeaders` nếu cần replay).
- [ ] **Xử lý `Upgrade` / WebSocket / `h2c` sau khi phân loại**:
  - Trong `server.emit("upgrade", req, socket, head)`: chạy `classifyRestrictedIngressAtLayer1(req, config)` đầu tiên.
    - Ở `MODE=off`: bỏ qua chặn policy `Upgrade` và bỏ qua chặn trùng `Host` (đồng nhất với nhánh HTTP ở `MODE=off`; vẫn giữ vệ sinh header `x-9r-*` + xóa `x-9r-ingress-token` và trần `h2c` toàn cục).
    - Nếu `isRestricted && hasDuplicateHost && config.mode !== "off"` (`log` hoặc `enforce`): đóng kết nối (`HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n` + `socket.destroy()`).
    - Nếu `isRestricted && config.mode === "enforce"`: trả `HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n` + `socket.destroy()` (chặn mọi WebSocket, `h2c`, `/_next/hmr`).
    - Nếu `isRestricted && config.mode === "log"`: ghi `[INGRESS][SHADOW] upgrade_denied` rồi đi tiếp nhánh baseline.
    - Nhánh `h2c` downgrade (`custom-server.js:87-119`): xác thực nghiêm `content-length` khớp `/^\d+$/` khi có mặt, áp trần `contentLength` toàn cục hợp lý (`<= 16 MiB` cho non-restricted; `<= logMaxBodyBytes` cho restricted ở `MODE=log`), **áp read timeout `bodyReadTimeoutMs` cho vòng `socket.on("data", ...)` (quá hạn → `socket.destroy()`)**, copy `replay.rawHeaders = [...req.rawHeaders]` (đã lọc đồng bộ ở bước 5, không còn token bí mật hay header giả mạo), và gắn lại `replay[INGRESS_STATE] = req[INGRESS_STATE]` trước khi gọi `wrapped(replay, res)`.
- [ ] **Early route allowlist, body cap & replay an toàn trên restricted HTTP requests (trước `handler(req, res)`)**:
  - Trong `wrapped(req, res)`: gọi `classifyRestrictedIngressAtLayer1(req, config)`.
  - Nếu `!isRestricted`: **thoát sớm ngay** — giữ nguyên 100% luồng cũ cho `localhost:20128` / `127.0.0.1` / `[::1]` và local proxy non-ngrok.
  - Nếu `isRestricted && hasDuplicateHost && config.mode !== "off"` (`log` hoặc `enforce`): trả ngay `400 Bad Request` (`Connection: close`).
  - Ở `MODE=off`: bỏ qua chặn route/body/CORS và gọi thẳng `handler(req, res)`.
  - Kiểm tra sớm `Content-Encoding` (ở cả `MODE=log` và `MODE=enforce`, thuộc nhóm 1): nếu có `Content-Encoding` khác `"identity"` (vd. `gzip`, `br`, `deflate`) → trả ngay **`415 Unsupported Media Type`** (`Connection: close`, `x-should-retry: false`) để không đệm thừa body đã nén trước khi đẩy vào Next.js.
  - Chỉ khi `config.mode === "enforce" && !config.allowCors`: bọc `res.setHeader`/`res.writeHead` gỡ bỏ `Access-Control-Allow-*` trên mọi response (cả thành công lẫn lỗi).
  - Ở `MODE=enforce`:
    1. Kiểm tra raw pathname (phần trước `?` của `req.url`) qua `isAllowedRestrictedRoute`: sai → ghi audit `route_denied` và trả ngay `403`/`404` (`x-should-retry: false`, `Connection: close`) trước Next.js `308` / `.rsc` / `cloneBodyStream`.
    2. Với `POST`: kiểm tra `Content-Length` (sai `/^\d+$/` → `400`; `> maxBodyBytes` → `413` + `Connection: close` + `x-should-retry: false`). Nếu có body chunked (hoặc cần xác minh byte thực tế): đệm tối đa `<= maxBodyBytes` kèm **read timeout `RESTRICTED_INGRESS_BODY_READ_TIMEOUT_MS` (quá hạn → `408 Request Timeout` + `Connection: close` + `x-should-retry: false`, chống Slowloris)** **trước** khi gọi `handler(req, res)` (xử lý `aborted`/`close`/`error` trên `req` gốc; vượt trần → `413` + `Connection: close`). Khi hợp lệ, tạo một **`http.IncomingMessage` mới (hoặc `Readable` mới) chứa dữ liệu đã đệm (`push(buf); push(null)`) — không gọi `.pause()` thủ công, không dùng `PassThrough`**, giữ nguyên `socket`, `headers`, `rawHeaders`, `method`, `url`, `httpVersion`, **và nối vòng đời `req.socket` (`close`/`error`) sang `replay` (không phát `close`/`aborted` sớm chỉ vì body buffer đã EOF, nhưng phải phát đúng khi client đóng socket giữa chừng lúc đang stream SSE để `request.signal` trong Next.js Route Handler hoạt động chuẩn cho Phase 5A/5B)** rồi truyền vào `handler(req, res)`.
  - Ở `MODE=log`: **không** trả `403`/`413` tại `768 KiB` để request đi tới Tầng 2/3 ghi `[INGRESS][SHADOW]`, nhưng vẫn chặn sớm tại trần phòng vệ RAM `RESTRICTED_INGRESS_LOG_MAX_BODY_BYTES` (`4 MiB` mặc định → `413` + `Connection: close` + audit `shadow_ram_cap_exceeded`) bằng cùng cơ chế `IncomingMessage`/`Readable` replay ở trên.

### 2.3. Đóng gói bắt buộc, Boot Hook, Deploy Scripts & `.env.example`
- [ ] **`cli/cli.js`** ([`L575-L585`](../../../cli/cli.js#L575-L585)):
  - Coi `custom-server.js` và `restricted-ingress-core.cjs` là thành phần bắt buộc của mọi bundle mới: kiểm tra đủ cả 2 file, nếu thiếu thì **fail-fast** ngay (bỏ nhánh fallback sang `server.js`, không cần launcher đọc `.env`).
- [ ] **`src/instrumentation.js`** ([`L1-L19`](../../../src/instrumentation.js#L1-L19)):
  - Trong Next.js Node.js boot hook, nếu `MODE=enforce` + `REQUIRE_RESTRICTED_KEY=true` mà SQLite có **`0` API key `restricted: true` đang hoạt động** (`isActive === true` và chưa quá hạn `expiresAt` — không tính key đã tắt hoặc hết hạn), ghi cảnh báo rõ ràng ra cả console lẫn `<DATA_DIR>/logs/ingress-audit.jsonl`.
- [ ] **3 packager standalone**:
  - Cập nhật `Dockerfile`, `scripts/copy-standalone-assets.mjs`, và `cli/scripts/build-cli.js` để copy `restricted-ingress-core.cjs` cạnh `custom-server.js`.
- [ ] **Deploy / Release scripts**:
  - Cập nhật `scripts/deploy-local.sh`, `scripts/release-local.sh`, `scripts/deploy-windows.ps1`, `scripts/release-windows.ps1`:
    - Xác minh bundle mới có đủ `custom-server.js` + `restricted-ingress-core.cjs` **trước khi** dừng/thay thế bundle đang chạy.
    - Chạy Vitest bằng `--config tests/vitest.config.js` (hoặc `cd tests && npx vitest run ...`) để nạp đúng alias `@/`, gắn thư mục `tests/unit/restricted-ingress/` vào bước test release, và chạy integration test HTTP thật sau khi đã tạo production build *(lưu ý: [`scripts/release-local.sh:498`](../../../scripts/release-local.sh#L498) build CLI bundle ra `cli/app` dùng `NEXT_DIST_DIR=.next-cli-build`, nên integration test sau bước build trong `release-local.sh` trỏ vào `cli/app/custom-server.js`; build standalone trực tiếp trỏ vào `.next/standalone/custom-server.js`)*.
- [ ] **`.env.example`**:
  - Bổ sung mục cấu hình biến môi trường `RESTRICTED_INGRESS_*` theo đúng nội dung tại [Master Plan §4](./README.md#4-cấu-hình-biến-môi-trường-envexample).

---

## 3. Danh sách file tạo mới / chỉnh sửa

**Tạo mới:**
- `restricted-ingress-core.cjs`
- `tests/unit/restricted-ingress/layer1-core.test.js` *(tách suite theo từng phase dưới `tests/unit/restricted-ingress/` — [`tests/vitest.config.js:11`](../../../tests/vitest.config.js#L11) tự động nhận `**/*.test.js`)*

**Chỉnh sửa:**
- `custom-server.js`
- `cli/cli.js`
- `src/instrumentation.js`
- `Dockerfile`
- `scripts/copy-standalone-assets.mjs`
- `cli/scripts/build-cli.js`
- `scripts/deploy-local.sh`, `scripts/release-local.sh`, `scripts/deploy-windows.ps1`, `scripts/release-windows.ps1`
- `.env.example`
- `tests/unit/standalone-assets.test.js`

---

## 4. Kế hoạch Test & Nghiệm thu Phase 2

- [ ] **Cấu hình động, fail-closed, `<DATA_DIR>/.env` & `cli.js`**:
  - Mặc định `MODE=log`, `DOMAINS=.ngrok-free.dev`, `MAX_BODY_BYTES=786432`, `LOG_MAX_BODY_BYTES=4194304`, `MAX_EMBED_INPUTS=64`, `MAX_INFLIGHT_PER_KEY=0`.
  - `MODE` lạ → fail-closed `enforce` + cảnh báo (console + audit file).
  - `MAX_BODY_BYTES`/`LOG_MAX_BODY_BYTES`/`MAX_EMBED_INPUTS` `<= 0`/`NaN`/thập phân/rác → quay về mặc định an toàn.
  - `MAX_INFLIGHT_PER_KEY=0` hợp lệ (= tắt), `< 0`/`NaN`/thập phân/rác → cảnh báo + đặt về `0`.
  - `DOMAINS=""` hoặc toàn khoảng trắng → `.ngrok-free.dev`; từ chối `ngrok-free.dev` trần và `evil-ngrok-free.dev`.
  - `loadRestrictedIngressEnv()` trong server child chỉ nạp biến `RESTRICTED_INGRESS_*`, không ghi đè `process.env` hiện có, khớp logic `dataDir.js:14-39`, cập nhật được sau child restart.
  - `cli.js:575-585` fail-fast khi thiếu `custom-server.js` hoặc `restricted-ingress-core.cjs`.
  - `src/instrumentation.js` ghi cảnh báo `0 restricted keys` vào cả console lẫn `ingress-audit.jsonl` khi `MODE=enforce` + `REQUIRE_RESTRICTED_KEY=true` (kể cả khi SQLite chỉ có key `restricted: true` đã bị disable `isActive=0` hoặc quá hạn `expiresAt`).
- [ ] **Tầng 1 (`custom-server.js`)**:
  - `classifyRestrictedIngressAtLayer1`: nhận diện host (hoa/thường, port, dấu chấm FQDN, Docker bridge IP `172.17.0.1`, `X-Forwarded-Host` nối phẩy kể cả phần tử rỗng `, demo.ngrok-free.dev`, RFC 7239 `Forwarded` nhiều phần tử & ngoặc kép `for=1.2.3.4;host="demo.ngrok-free.dev:443";proto=https, for=5.6.7.8;host=localhost`); **test cả 2 thứ tự `Host` trùng** (`localhost` trước / `*.ngrok-free.dev` trước) cho cả HTTP (`400`) lẫn `upgrade` (đóng socket ở `log`/`enforce`, bỏ qua chặn ở `off`).
  - SHA-256 `timingSafeEqual` không ném `RangeError` khi lệch độ dài; xóa đồng bộ `x-forwarded-for`, `x-9r-ingress-token` và header `x-9r-*` giả mạo khỏi **cả `req.headers` lẫn `req.rawHeaders`**; giữ nguyên `req[INGRESS_STATE]`, `x-9r-real-ip` và không copy token bí mật sang `replay.rawHeaders` khi `h2c` replay.
  - `Content-Encoding: gzip`/`br` trên restricted ingress bị chặn sớm `415` (`Connection: close`, `x-should-retry: false`) ngay tại Tầng 1 ở cả `log` & `enforce` (không đệm body).
  - `Upgrade`/WebSocket/`h2c` bị từ chối (`403`) ở `enforce`, shadow ở `log`, bỏ qua chặn ở `off`; `h2c` non-restricted kiểm tra `/^\d+$/` và áp trần `contentLength` (`<= 16 MiB`).
  - Raw-path allowlist chặn trước Next.js `308`/`.rsc`: `/v1/chat/completions/`, `//v1/chat/completions`, `/v1/chat/completions.rsc`, `/%761/chat/completions`, `/V1/CHAT/COMPLETIONS`, `/api/v1/chat/completions`, `/_next/static/*`, `/_next/image`, `/favicon.ico`.
  - Audit JSONL (`<DATA_DIR>/logs/ingress-audit.jsonl`) dùng singleton `globalThis` an toàn khi ghi/rotate đồng thời từ nhiều module instance, lọc sạch CR/LF và cắt trần `host`/`pathname`/`model`.
- [ ] **Integration test HTTP thật (sau Next production build, và nghiệm thu trên Docker Node 22)**:
  - Chunked POST `<= 768 KiB` replay bằng `IncomingMessage`/`Readable` mới đọc trọn JSON UTF-8 không treo, không rớt chunk; chunked POST `> 768 KiB` trả `413` + `Connection: close`; **chunked POST / `h2c` nhỏ giọt quá `RESTRICTED_INGRESS_BODY_READ_TIMEOUT_MS` bị cắt `408` + `Connection: close` (chống Slowloris)**; client abort giữa chừng lúc đọc body dọn dẹp sạch; **client ngắt kết nối giữa chừng lúc đang stream SSE sau POST đã replay vẫn kích hoạt đúng `request.signal.aborted === true` trong Next.js route handler (không hủy sớm khi body buffer EOF)**; trong `MODE=log`, body `> 768 KiB` & `<= 4 MiB` qua mượt, body `> 4 MiB` trả `413` + `Connection: close`.
  - *(Case token-only + rewritten host xuyên `custom-server.js` → `src/proxy.js` → route handler được xác nhận hoàn chỉnh ở [Phase 3](./03-layer2-and-layer3-policy-guard.md).)*
- [ ] **Localhost non-interference & Standalone packaging**:
  - `localhost:20128`, `127.0.0.1:20128`, `[::1]:20128`, local proxy non-ngrok không bị ảnh hưởng.
  - `tests/unit/standalone-assets.test.js`: cả 3 packager đều ship `restricted-ingress-core.cjs` cạnh `custom-server.js`.

**Lệnh nghiệm thu Phase 2:**
```bash
cd tests && npx vitest run \
  unit/restricted-ingress/layer1-core.test.js \
  unit/custom-server-peer-headers.test.js \
  unit/local-request-peer-trust-3294.test.js \
  unit/standalone-assets.test.js
```
