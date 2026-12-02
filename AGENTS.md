# AGENTS.md

This file provides guidance to Lingma (lingma.aliyun.com) when working with code in this repository.

## 仓库概览

DBX 的 JumpServer 插件：从 JumpServer 获取数据库临时连接凭证，并填入 DBX 连接表单。由三部分组成——`ui/`（沙箱工作台页面）、`backend/`（Go sidecar，仅用标准库）、以及打包/发布配置（`manifest.json`、`dbx-plugin.toml`）。

## 常用命令

```bash
pnpm install                                        # 依赖（Node 22+，pnpm 由 packageManager 字段锁定）
pnpm run test:ui                                    # jsdom UI 回归
node --test --test-isolation=none --test-name-pattern="v4" tests/ui.test.mjs   # 单条 UI 测试
cd backend && go test ./...                         # Go 测试
cd backend && go test -count=1 -run TestV4Mint ./...  # 单条 Go 测试
cd backend && go vet ./... && gofmt -l .            # 静态检查 + 格式
cd backend && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go vet ./...   # Windows 分支也会编译，必须一起检查
pnpm run package                                    # 构建当前平台的未签名 .dbxp 候选包
pnpm run dev                                        # 本地浏览器开发宿主（不启动 DBX）
```

### 本机环境已验证的三个坑

1. **`pnpm` 是 corepack shim**：执行前会联网下载 pnpm 二进制并弹交互确认，非交互场景需 `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`。
2. **`pnpm run <script>` 可能要求删掉重装 `node_modules`**：`node_modules/.modules.yaml` 缺少 `pnpmVersion` 时触发。用 `pnpm --config.verify-deps-before-run=false run package` 绕过，**不要答 Y**（重装很慢，且会复现下面的权限问题）。
3. **`node_modules` 里的原生 CLI 二进制可能丢失可执行位**，`dbx-plugin` 报 `spawnSync ... EACCES`。修复：`chmod +x node_modules/.bin/* node_modules/@dbx-app/plugin-cli-linux-x64-gnu/bin/dbx-plugin`。

**不要跨平台打包**：`dbx-plugin package --target windows-x64` 在非 Windows 主机上直接报错（CLI 无跨平台开关），其他平台产物靠 `.github/workflows/plugin-release.yml` 的 5 目标矩阵或对应平台本机构建。

**升级 pnpm 主版本要单独开一次改动**：pnpm 12 会重写 v9 lockfile（引入 `packageManagerDependencies`），中途中断会留下含两个 YAML 文档的损坏文件，使 CI 的 `pnpm install --frozen-lockfile` 直接失败。

### 联调环境要点

- 插件只接受 **HTTPS 或 `http://localhost` / `http://127.0.0.1`**（`newClient`），自签证书会因 TLS 校验失败；测内网 HTTP 实例要用本机端口转发。
- `terminal/endpoints/smart/` 返回的 `host` **取自请求的 `Host` 头**（除非在服务端点里显式填了主机名），所以走 localhost 隧道时代理主机也会变成 localhost，需同时转发数据库代理端口，或在「系统设置 → 终端设置 → 服务端点」固定 host。
- JumpServer 安装脚本 `scripts/gists/service.sh` 把 `magnus` 归在 `xpack_services`，仅 `USE_XPACK=1` 时才纳入 compose；CE 下 `MAGNUS_PORT=5525` 不会让容器出现，`MAGNUS_ENABLED=0` 只能关不能开。判断依据是 `jmsctl.sh status` 里有无 `jms_magnus`。
- v4.10.19 起 Magnus 统一对外 5525（旧版按协议 33061/54320/63790/15210），见官方《网络端口说明》。

## 架构

### 三层调用链

```
ui/app.js  ──window.dbxPlugin.invoke(method, params)──▶  backend sidecar  ──HTTP Signature──▶  JumpServer API
```

- **transport 是 `stdio-jsonl`**（`manifest.json` 的 `entrypoints.backend`）：`backend/main.go` 的 `serve()` 逐行读 JSON-RPC 2.0，先 `plugin/initialize` 校验宿主协议版本，再分发到 `plugin.handle()`。
- **会话状态**：只有 `connection/connect` 会把 session 存进 `plugin.sessions[connectionId]`；`connection/test` 做同样的认证但**不保存**，所以驱动 sidecar 测工作台方法时必须先 `connect`。
- **凭证来源**：`connection_secrets`（AccessKey ID / Secret，DBX Secret Store）与 `external_config`（`org_id`、`expire_minutes`）由宿主注入，UI 不接触密钥；`ui/app.js` 的配置存储只放 ID 类字段。
- **填入 DBX 的两条路径**：已保存连接走 Host API（`connections.getEditFields()` + `openEdit()`，需要 `host.connections:edit`）；新建连接走本机 `dbx://connection/new?...` 链接（`newConnectionLink`）。

### JumpServer v3 / v4 双契约（关键）

`jmsClient` 用 `v4` / `probed` 两个字段承载版本状态，`detectAPIVersion()` 通过探测 v3 路由 `/perms/users/assets/` 是否注册来选路——**HTML 404 = 路由不存在**（Django），JSON 404 = DRF 业务错误，两者必须区分（见 `apiError.routeMissing`）。权限/网络类错误不改变判定。

版本差异集中在 `backend/jumpserver.go` 的四处：`resourcePath()`（v4 是 `/perms/users/<profile.id>/assets/`，且社区版无应用发布路由）、`accounts()`（v3 走 `system-users/`，v4 读资产详情的 `permed_protocols` / `permed_accounts` 并用 `permitted()` 过滤 `connect` 动作）、`mint()` 的请求体与密钥字段（v3 插件自生成 `secret`；v4 传 `account`=账号 ID，密钥在响应 `value`）、`databaseEndpoint()` 的端口（v3 `magnus_listen_db_port`，v4 回退 `magnus_port`）。枚举字段 v3 是字符串、v4 是 `{"value":...}`，一律用 `enumValue()` 读。

改动任何 JumpServer 调用点，都要同时覆盖 `jumpserver_test.go` 里的两套 mock：`testSession()`（v3）和 `v4Session()`（v4）。完整的 v3/v4 路由与字段对照表在 **`docs/JUMPSERVER_API.md` 第六节**，那是接口层唯一的权威参考；`openapi.json` 和 `connection_token.py` 仍是 v3 时代的契约，不要拿它们推断 v4。

### 由测试兜底的行为约束

- 错误信息**绝不回显服务端响应体**（`TestErrorsNeverEchoServerSecrets`）：`apiError` 只允许携带 method、path、status。
- HTTP 客户端设置了 `CheckRedirect: ErrUseLastResponse`，签名凭证不得跟随重定向。
- 数据库代理登录用户名必须是 `connection-token` 响应 `id` 的原值，不能加前缀、不能自行生成。
- 校验顺序不可颠倒：先确认资源/账号授权与代理端点，最后才创建令牌（`TestInvalidSmartEndpointDoesNotCreateToken`）。

### 打包与发布

- `dbx-plugin.toml` 描述后端语言/目录/产物名和 `[package].include`（`assets`、`ui`）。
- CLI 打包时会**重写包内 `manifest.json`**：`entrypoints.backend.executable` 变成 `bin/<target>/<binary>[.exe]`，且只保留 `executable` 一个键——仓库里的 `manifest.json` 不是包内文件内容。
- 包内 `checksums.json` 为 `{"algorithm":"sha256","files":{相对路径: sha256}}`，不含自身；zip 条目时间为 1980-01-01，因此同源码可复现出相同 sha256。
- 产物是**未签名候选包**，正式签名由 DBX Store 审核后完成。
- 发布：推送 `v<manifest.version>` 的 tag 触发 workflow；tag 与 `manifest.json` 版本不一致会失败；Release 资产不可覆盖。
- **版本号在三处重复**：`manifest.json`、`package.json`、`backend/main.go` 的 `const version`（`pluginID` 同样重复），发版需一起改。
