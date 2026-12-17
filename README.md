# Robin（基于 Robin2API 的安卓端与跨平台 Gemini 多协议网关）

`Robin` 基于开源项目 [`VVVVVVVILK/Robin2API`](https://github.com/VVVVVVVILK/Robin2API)（已同步至上游 `v1.2.0` + Token 用量统计，MIT License）深度增强而来，核心使用 Go 1.24+ 纯标准库构建，现提供**跨平台命令行网关**与**原生 Android 客户端（`Robin`，包名 `com.robin.neko`）**，集成了内置 Gemini 对话、紫蓝白猫娘主题 Web 控制台、思考档位全链路控制、Token 消耗统计看板、可自定义运行中本地网关地址、本地请求/响应独立日志与断线缓存重放等能力。

> **⚠️ 重要合规提示**：本项目仅限个人学习与技术研究使用，严禁用于任何商业售卖、API 转售、有偿代搭、代充代刷、公开/收费共享池或任何违反上游平台服务条款与法律法规的用途。下载、编译或使用本项目即表示您已阅读并同意文末[免责声明](#免责声明)。

- **上游原作者**：`VILK`（[Robin2API](https://github.com/VVVVVVVILK/Robin2API)）
- **当前版本**：`v1.3.1`（Android `versionCode 9`，`arm64-v8a`）
- **许可证**：[MIT License](LICENSE)（Copyright © 2026 VILK）
- **技术栈**：Go 1.24+ 纯标准库（零第三方运行时依赖，不启用 CGO，`go:embed` 单文件内嵌控制台）+ 零 AndroidX 轻量原生 Android Shell（`minSdk 26` / `targetSdk 34`）

---

## 安卓端 `Robin` 新增特性

- **轻量原生壳 + 前台保活服务**
  - 内嵌交叉编译 Go 核心（`librobin.so`），通过 `GatewayService` 前台保活运行，支持通知栏实时运行计时器（Chronometer）、`WakeLock` 唤醒锁、异常崩溃自动重启看门狗与一键复制 `/v1` 接口地址。
  - 原生五段式底部导航栏：**对话 / 概览 / 账号 / 模型 / 运维**，零外部 CDN 依赖。
- **思考档位全链路控制**：支持 `none / low / medium / high` 思考强度与四级优先级解析（`模型名@档位` 后缀 > 请求参数 > 控制台模型下拉配置 > 默认 `high`），`gemini-auto` 自动忽略；自定义别名支持指向 `target@档位`。
- **Token 消耗统计与版本检查**：三协议与 MCP / 内置对话全链路采集请求数与输入/输出/缓存 Token（按日与模型聚合持久化 30 天，概览页纯原生 SVG 看板可视化并支持一键清空）；内置 GitHub Release 更新检查与覆盖升级静默重新探活。
- **Android 覆盖升级与运行兼容**：
  - 覆盖安装时自动清理残留 `librobin.so` 进程与旧 WebView 缓存、静默重探账号套餐与模型资格。
  - **TLS 证书自动导出**：启动时自动导出 Android 系统 `TrustManager` 受信任根证书为 PEM（`SSL_CERT_FILE` / `SSL_CERT_DIR`），解决移动端 OAuth / HTTPS 请求报 `x509: certificate signed by unknown authority` 的问题。
  - **系统时区同步**：编译内嵌 `time/tzdata` 并从 Android 注入 `TZ` / `ROBIN_TZ_NAME` / `ROBIN_TZ_OFFSET_SEC`，确保日志时间与网关启动时间准确显示本地时间。
  - **活动网络 DNS 注入**：自动读取 Android 当前活动网络 DNS 服务器并注入 `ROBIN_DNS_SERVERS`。
- **内置 Gemini 对话（首页第一栏）**
  - 支持 SSE 流式输出、模型与推理强度选择、相册图片多模态上传、Markdown 渲染与代码块一键复制、会话历史抽屉及系统提示词预设。
  - 默认启用紫蓝白「Gemini 猫娘（`gemini-neko`）」主题，并保留「猫娘夜色（`neko-night`）」「薰衣草薄雾（`lavender-mist`）」等主题切换。
- **运行中本地网关地址自定义**
  - 支持直接在顶部状态栏、概览页或运维设置中修改本地监听 `Host` 与 `Port`（如 `127.0.0.1`、`0.0.0.0` 局域网共享或自定义端口），保存后自动重启生效。
- **免密直达控制台**
  - 移除首次启动设密与登录拦截，打开应用或 Web 控制台即可直接使用（仍保留 `SameSite=Strict` 会话 Cookie 与 `X-CSRF-Token` 跨站防护）。
- **本地请求/响应独立日志与离线缓存重放（`internal/trafficlog`）**
  - 在「概览」页提供本地请求日志与调用响应日志管理，采用分段 JSONL 分别落盘存储于 `<dataDir>/traffic_logs/{requests,responses}/`，**各自独立上限 200 MB**（超出自动淘汰最旧分段），支持各自一键清空。
  - 对外部 `/v1/*` 调用使用独立 3 分钟后台上下文：当酒馆（SillyTavern）等客户端因网络波动中途断开时，后台仍继续接收并保存完整 Gemini 回复。
  - 支持将本地缓存的响应设为**下次直接回复**，或自动/按同请求匹配进行本地缓存重放（响应头附带 `X-Robin-Local-Replay`），无需重新请求上游 Gemini。

---

## 核心网关特性

- **多协议 AI 网关**
  - `GET /v1/models`：按账号池当前实际启用且具备资格的账号动态生成可用模型目录（无有效账号时返回空列表），支持自定义模型别名与单模型启停规则。
  - `POST /v1/chat/completions`：兼容 OpenAI Chat Completions 协议（流式 SSE、非流式响应、函数工具调用、结构化 JSON 输出与多模态图片输入）。
  - `POST /v1/responses`：兼容 OpenAI Responses API 双向转换（含推理强度配置与流式事件）。
  - `POST /v1/messages`：兼容 Anthropic Messages API 双向转换（含思考模式、Tool Use / Tool Result 与流式 SSE），可直接对接 Claude Code 等客户端。
  - `POST /mcp`：提供 MCP JSON-RPC 2.0 工具接口。
- **多账号调度与高可用**
  - 支持 Google OAuth PKCE 手动粘贴回调授权（Android 端支持一键剪贴板粘贴）、服务条款确认、并发单飞自动续期及订阅等级与配额实时探测。
  - 支持多账号轮询、会话粘性绑定、模型感知并发排队控制、限流自动重试、空响应单次自动重试以及多轮对话省流缓存。
  - 支持 `vk-` 独立 API 密钥鉴权与管理台密码隔离。
- **三级动态出站代理**
  - 当网页「系统设置」出站代理留空时，按优先级自动选择：**手动代理 > 系统环境变量（`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`）> Windows 系统代理自动跟随 > 直连**。

---

## 构建安卓 APK（`Robin`）

### 环境要求

- **Go**：`1.24+`（需支持交叉编译 `GOOS=linux GOARCH=arm64 CGO_ENABLED=0`）
- **JDK**：`JDK 17`（需设置 `JAVA_HOME`）
- **Android SDK**：`platforms;android-34` 与 `build-tools;34.0.0`（需设置 `ANDROID_HOME` 或 `ANDROID_SDK_ROOT`）
- **Gradle**：`8.5+`（若使用本机 `.toolchain\` 目录下的便携工具链，脚本会自动识别）

### 方式一：Windows 一键构建脚本

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\build-android.ps1
```

脚本会自动完成：
1. 交叉编译 Go 核心为 `android/app/src/main/jniLibs/arm64-v8a/librobin.so`（启用 `-tags robin_android`）；
2. 若本地不存在 `android/keystore/robin-release.jks`，则自动生成发布签名密钥库（可通过环境变量 `ROBIN_KS_PASS`、`ROBIN_KEY_ALIAS`、`ROBIN_KEY_PASS` 自定义）；
3. 支持通过临时环境变量 `ROBIN_EMBED_OAUTH_CLIENT_ID` 与 `ROBIN_EMBED_OAUTH_CLIENT_SECRET` 在编译期通过 `-ldflags -X` 注入 OAuth 凭据（无需写入源码）；
4. 调用 Gradle 执行 `:app:assembleRelease`；
5. 输出已签名安装包到 `dist/Robin-v1.3.1-arm64.apk`（若设置 `ROBIN_APK_SUFFIX` 则附加后缀）与 `dist/Robin.apk`。

### 方式二：跨平台手动分步构建

```bash
# 1. 交叉编译 Go 核心二进制为 arm64 动态库命名（注意必须带 -tags robin_android）
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build \
  -tags robin_android -trimpath -ldflags="-s -w" \
  -o android/app/src/main/jniLibs/arm64-v8a/librobin.so \
  ./cmd/robin2api

# 2. 使用 Gradle 构建 Release APK（android/app/build.gradle 已开启 useLegacyPackaging=true 配合 extractNativeLibs=true）
cd android
gradle :app:assembleRelease
```

构建产物位于 `android/app/build/outputs/apk/release/app-release.apk`。

---

## 桌面端 / 服务端快速启动

### 方式一：运行预编译文件

- **Windows**：双击 `start.bat`（自动编译或启动）或直接运行 `robin2api.exe`
- **Linux / macOS**：执行 `chmod +x robin2api && ./robin2api`

默认监听 `http://127.0.0.1:8787`，首次打开网页管理台按引导设置管理员密码后即可使用。

### 方式二：源码编译（Go 1.24+）

```bash
# 运行静态检查与全部单元测试
go vet ./...
go test -count=1 ./...

# 跨平台无 CGO 干净编译（剥离本机路径与调试符号）
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o robin2api.exe ./cmd/robin2api
GOOS=linux   GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o robin2api ./cmd/robin2api
GOOS=linux   GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o robin2api ./cmd/robin2api
GOOS=darwin  GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o robin2api ./cmd/robin2api
```

### 常用环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `ROBIN_HOST` | `127.0.0.1` | 监听地址 |
| `ROBIN_PORT` | `8787` | 监听端口 |
| `ROBIN_DATA_DIR` | `./data` | 配置、账号状态与本地流量日志持久化目录 |
| `ROBIN_ADMIN_PASSWORD` | 空（首次网页设置） | 可选预设管理台登录密码 |
| `ROBIN_OAUTH_CLIENT_ID` | 空 | Google OAuth Client ID（公开仓库已移除硬编码，需通过环境变量、`data/config.json` 的 `oauth_client_id` 或编译参数 `-ldflags "-X github.com/vilk/robin2api/internal/oauth.DefaultClientID=..."` 配置） |
| `ROBIN_OAUTH_CLIENT_SECRET` | 空 | Google OAuth Client Secret（公开仓库已移除硬编码，需通过环境变量、`data/config.json` 的 `oauth_client_secret` 或编译参数 `-ldflags "-X github.com/vilk/robin2api/internal/oauth.DefaultClientSecret=..."` 配置） |
| `ROBIN_DNS_SERVERS` | 空 | 可选自定义 DNS 服务器列表（Android 端自动注入） |
| `ROBIN_TZ_NAME` / `ROBIN_TZ_OFFSET_SEC` | 空 | 可选时区名称与偏移秒数（Android 端自动注入） |
| `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` | 空 | 可选环境变量代理（优先级低于网页手动代理） |

### 接口调用示例

```bash
# 查询当前账号池可用模型
curl -s http://127.0.0.1:8787/v1/models \
  -H "Authorization: Bearer vk-你的密钥"

# OpenAI Chat Completions
curl -s http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer vk-你的密钥" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini-neon","messages":[{"role":"user","content":"你好"}]}'

# Anthropic Messages API
curl -s http://127.0.0.1:8787/v1/messages \
  -H "x-api-key: vk-你的密钥" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini-neon","max_tokens":256,"messages":[{"role":"user","content":"你好"}]}'
```

---

## 免责声明

1. **仅限个人学习与技术研究**：本项目（`Robin` / `Robin2API`）仅用于个人学习、技术交流与协议互操作性研究，严禁将本项目（或其源码、编译产物、衍生服务）用于任何形式的商业售卖、API 转售、有偿代搭、代充代刷、公开或收费算力共享池，以及任何违反法律法规的用途。
2. **无官方关联**：本项目与 Google LLC、OpenAI、Anthropic 或任何其他上游平台均无任何隶属、合作、授权或背书关系。涉及的商标、产品名称及服务权益均归其各自权利人所有。
3. **合规与风险自负**：通过非官方客户端或网关调用接口可能违反上游平台的用户服务协议（ToS），并可能引发账号受限、配额清零、封禁及其他合规风险。使用者必须在遵守当地法律法规及个人自用范围内谨慎使用本项目；因使用、修改或滥用本项目产生的一切直接或间接后果（包括但不限于账号损失、数据损失及法律责任）均由使用者本人自行承担，项目作者不承担任何责任。
4. **条款生效**：任何个人或组织在下载、克隆、编译、部署或使用本项目的任意部分时，即视为已充分阅读、理解并完全同意上述全部条款；如不同意，请立即停止使用并删除本项目全部文件。
