# DBX JumpServer 插件

在 DBX 中获取 JumpServer 数据库临时凭证，并填入 DBX 数据库连接表单的插件。适合经常需要在多个 JumpServer 数据库之间切换、又不想反复复制临时用户名和密码的场景。

> **源码仓库**：<https://github.com/Misaka10091/dbx-jumpserver.git>
>
> 克隆：`git clone https://github.com/Misaka10091/dbx-jumpserver.git`

> **状态：`0.1.2` 候选版，尚未发布到 DBX 商店。** 当前产物是未签名候选包，正式安装需要经过 DBX Store 或私有插件仓库的签名流程。

## 功能

- **多凭证配置**：一个 JumpServer 连接可以保存多组具名配置，分别记录组织、应用/资产、数据库、系统账号和目标 DBX 连接；支持另存、切换、重命名和删除，并恢复最后使用的配置。
- **一键刷新并填入**：获取新的 `connection-token` 后，使用 DBX Host API 预填已保存连接的编辑表单。默认填入临时用户名和密码，填写数据库名或勾选更新地址后也会填入相应字段。新建连接通过本机 `dbx://` 链接打开表单。
- **自动发现连接地址**：通过 JumpServer `terminal/endpoints/smart/` 读取 `host` 和数据库代理端口（旧版 v3 的 `magnus_listen_db_port`；v3.10.24 的 `mysql_port` 等按协议字段；v4.10.19 起 Magnus 统一监听 5525，字段为 `magnus_port`），不需要手动填写数据库代理主机或端口。
- **兼容 JumpServer v2/v3 与 v4**：连接时自动探测接口版本；v3.10.24+ 与 v4 共用现代路由（`/perms/users/<用户ID>/assets/`、资产详情的 `permed_accounts`），旧版 v3（≤3.8）走原有路由。详见 [JumpServer API 接入参考](docs/JUMPSERVER_API.md)。
- **手动输入账号（@INPUT）**：资产授权里勾选“手动输入”时，工作台会显示数据库用户名/密码输入框，凭据只用于本次令牌，不写入配置。
- **支持数据库**：MySQL / MariaDB、PostgreSQL、SQL Server。MariaDB 映射为 DBX 的 MySQL 连接。
- **凭证不落地到配置**：AccessKey 和 AccessKey Secret 保存在 DBX Secret Store；临时密码不会写入工作台配置存储。

## 兼容的 JumpServer 版本

| JumpServer 版本 | 支持情况 | 说明 |
| --- | --- | --- |
| **v4.10.x（社区版，实测 v4.10.22）** | ✅ 已验证 | 现代路由 `/perms/users/<用户ID>/assets/`；账号取资产详情的 `permed_accounts`；令牌密钥在响应 `value`；代理端口走 `magnus_port`（v4.10.19 起统一 5525） |
| **v3.10.24（社区版，实测）** | ✅ 已验证 | 与 v4 共用现代路由与令牌格式；账号按 `alias`（账号名）匹配；代理端口使用 `mysql_port` / `postgresql_port` / `sqlserver_port` 等按协议字段 |
| v3.10.x（3.10.21 等同系列） | ✅ 预期兼容 | 接口契约与 v3.10.24 一致 |
| 旧版 v3（≤3.8） | ⚠️ 保留兼容路径 | 使用 `/perms/users/assets/`、`system-users` 与旧令牌格式，未在当前测试环境实测 |
| v2.x | ⚠️ 未验证 | 可能缺少组织/端点接口 |

使用前提与限制：

- 需要有数据库代理（magnus）且 `terminal/endpoints/smart/` 可用；容器里没有 `jms_magnus` 时令牌能创建但连不上库。
- 应用发布（`application`）仅 xpack 支持；社区版只能选普通资产。
- 手动输入账号（`@INPUT`）需要在资产授权里显式勾选；仅授权“所有账号”（`@ALL`）不包含手动输入。
- 令牌有效期由服务端 `CONNECTION_TOKEN_ONETIME_EXPIRATION` 控制（默认 300 秒），插件里的“令牌有效期”配置在 v3.10.24+/v4 上不生效。
- 支持的数据库协议：MySQL / MariaDB、PostgreSQL、SQL Server。

## 安装

### 开发环境

```bash
pnpm install
pnpm dev
```

需要 Node.js 22+ 和 pnpm。Go 后端需要 Go 1.23+，只使用标准库。

### 构建候选包

```bash
pnpm run package
```

当前生成的 Windows x64 候选包：

```text
dist/io.github.misaka10091.jumpserver-0.1.2-windows-x64.dbxp
dist/io.github.misaka10091.jumpserver-0.1.2-windows-x64.artifact.json
```

这是官方插件 CLI 生成的**未签名**候选包。正式 DBX 会校验安装包签名，不能直接当作商店已签名插件安装。macOS / Linux 需要在对应平台重新打包。

### 发布 GitHub Release

推送与 `manifest.json` 版本一致的 tag 即会触发 `.github/workflows/plugin-release.yml`：

```bash
git tag v0.1.2
git push origin v0.1.2
```

工作流会先创建 GitHub Release，再调用 DBX 官方 reusable workflow 构建并上传：

- 五个平台的未签名 `.dbxp`：Linux x64/ARM64、Windows x64、macOS Intel/Apple Silicon
- 每个包对应的 `.artifact.json`
- 汇总的 `release-candidates.json`

tag 必须是 `v<manifest.version>`，不匹配会直接失败。Release 资产不可覆盖，修改版本或内容时必须发布新的语义版本。

## 快速开始

1. 在 JumpServer 中创建个人 API Key，记录 **AccessKey ID** 和 **AccessKey Secret**。
2. 在 DBX 新建连接，选择 **JumpServer 凭证服务**。
3. 填写 JumpServer HTTPS 地址、AccessKey ID、AccessKey Secret；组织 ID 可留空，进入工作台后再选；令牌有效期由 JumpServer 服务端控制（`CONNECTION_TOKEN_ONETIME_EXPIRATION`，默认 5 分钟，可在服务端调大）。
4. 测试并连接该凭证服务，打开对应工作台。
5. 选择实际组织、资源类型（应用或资产；v4 社区版只有普通资产）、数据库和系统账号。
6. 选择目标 DBX 连接，或保留“新建数据库连接”。
7. 点击 **刷新并填入 DBX**，在打开的 DBX 连接表单中检查并保存。

## 多配置

一个 JumpServer 凭证服务可以保存多套数据库凭证配置：

1. 先选择一套完整配置。
2. 点击 **另存为配置**，输入名称；首次保存会把自动创建的“默认配置”替换为该名称。
3. 切换配置后修改选择，修改会自动保存到当前配置。
4. 需要另一套组合时，再次 **另存为配置** 复制当前选择，再修改数据库或目标连接。
5. 用顶部下拉框切换配置，然后点击 **刷新并填入 DBX**。

切换配置不会创建令牌，只有点击刷新按钮时才会生成新凭证。最后一个配置不能删除；删除配置不会删除或修改 DBX 中已有连接。最多保存 50 个配置。

旧版本的 `binding:<connectionId>` 单条选择会自动迁移为“默认配置”，只迁移一次。

## 配置字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| 连接名称 | 是 | 例如“JumpServer / MySQL” |
| JumpServer 地址 | 是 | 自己的 HTTPS 地址，例如 `https://jumpserver.example.com` |
| AccessKey ID | 是 | JumpServer 个人 API Key ID |
| AccessKey Secret | 是 | JumpServer 个人 API Key Secret |
| 初始组织 ID | 否 | 留空时在进入工作台后选择实际组织 |
| 令牌有效期 | 是 | 仅旧版 JumpServer 按此值申请；v3.10.24+/v4 由服务端 `CONNECTION_TOKEN_ONETIME_EXPIRATION` 控制，此值不生效 |

数据库代理主机和端口不需要填写，由 `terminal/endpoints/smart/` 自动返回。

## 工作方式

```text
DBX 工作台
  → Go Sidecar 调用 JumpServer API
  → 探测接口版本（旧 v3 的 /perms/users/assets/ 是否注册）
  → 读取组织、应用/资产、系统账号（v3.10.24+/v4 为资产详情的 permed_accounts）
  → terminal/endpoints/smart/ 获取 host + 数据库代理端口
  → 创建 connection-token
  → 已保存连接通过 Host API 打开编辑草稿，新建连接通过本机 dbx://connection/new 打开表单
  → 用户检查并保存
```

数据库代理登录使用 `connection-token` 响应的原始 `id` 作为用户名，密码取令牌密钥：旧版 v3 由插件生成并随请求提交，v3.10.24+/v4 由服务端生成并在响应的 `value` 字段返回；两者都不添加 `JMS-` 前缀。账号字段统一提交 `permed_accounts[].alias`（v3.10.24 为账号名，v4 为账号 UUID）。

### 关于 DBX 插件 API

插件通过 `host.connections:read` 列出已保存连接的脱敏摘要。桌面主窗口提供 `connectionEditApi` 时，插件用 `connections.getEditFields()` 检查目标支持预填的字段，再用 `connections.openEdit()` 打开编辑草稿。两者都需要 `host.connections:edit` 权限。DBX 在用户确认后保存，关闭表单会丢弃草稿。

DBX 工作台使用 `sandbox="allow-scripts"`，不放开原生表单提交，所以刷新按钮使用直接 `click` 处理，不依赖 `submit` 事件。

## 兼容与限制

- 插件声明 Host API 1.5。DBX 桌面版 v0.6.72 起，主窗口工作台可以预填已保存连接的编辑草稿。
- JumpServer 需要提供可用的数据库代理（magnus 组件）及 `terminal/endpoints/smart/` 接口；容器列表里没有 magnus 时令牌可以创建但无法连库。
- **v3.10.24+/v4 自动适配**：两者共用 `/perms/users/<用户ID>/assets/` 路由与 `permed_accounts` 账号列表，令牌请求体为 `{asset, account, protocol, ...}`，密钥在响应 `value` 中；账号字段传 `alias`（v3.10.24 为账号名，v4 为账号 UUID）。旧版 v3（≤3.8）仍走原路由与 `system_user` 令牌格式。社区版（未启用 xpack）没有应用发布接口，资源类型会自动锁定为普通资产。
- **手动输入账号需要授权**：只有当资产授权里包含“手动输入”（`@INPUT`）时才会出现该账号；仅授权“所有账号”（`@ALL`）不包含手动输入。
- 自动预填新建连接需要 Sidecar 和 DBX 桌面版运行在同一台电脑。Web / Docker 部署可用 **获取参数** 手动填入。
- 预填支持 DBX 内置 MySQL、PostgreSQL 和 SQL Server 的字段模式连接。可用字段由 DBX 根据目标连接判断。
- 已在真实 JumpServer v3.10.24 与 v4.10.22 实例上验证认证、组织、资源列表、账号列表、手动输入（@INPUT）和连接令牌创建；数据库代理的实际登录还需目标环境放行代理端口后确认。

## 安全说明

- AccessKey ID / Secret 由 DBX Secret Store 管理，Sidecar 仅在连接期间保留必要凭据。
- 工作台配置存储只包含配置名称、组织/资源/账号/目标 ID、数据库名和更新地址开关；不保存密码或令牌。
- JumpServer API 使用 HTTPS 证书校验，HTTP 跳转不会携带签名凭据继续请求。
- 已保存连接的临时凭证通过宿主桥直接传入编辑草稿。新建连接使用的 `dbx://` 链接包含临时凭证。
- “获取参数”仅在当前工作台内显示临时凭证，可点击“清除显示”；复制密码会写入系统剪贴板。

## 常见问题

| 现象 | 排查方向 |
| --- | --- |
| 401 / `Invalid signature` | 检查 AccessKey、Secret 是否正确；本机时间是否准确。请求使用 UTC 的 GMT 日期并对实际查询串签名。 |
| 报错里的接口“服务端没有该接口” | 该 JumpServer 未注册这条路由（常见于 v3/v4 差异）。报错现在会带上 `方法 + 路径`，可据此确认是哪一步；插件已自动探测 v4，若仍出现请反馈版本。 |
| 资源列表为空 | 切换实际组织；确认数据库在“我的应用”还是普通资产中，并检查该用户授权。 |
| 组织列表为空 | 插件会依次尝试 workbench_orgs、console_orgs/audit_orgs、组织接口和 org_roles（JumpServer v4.10.x 只返回组织 UUID，插件会逐个解析名称），并把已配置的初始组织加入列表；仍为空时可在工作台“手动输入组织 ID”继续，同时确认 API Key 用户已加入至少一个组织。 |
| 系统账号为空 | 检查账号授权，以及账号协议是否为 MySQL / MariaDB / PostgreSQL / SQL Server。资产本身没有账号时列表为空（`@ALL` 不会展开出手动输入）。 |
| 需要临时输入数据库账号密码 | 在 JumpServer 资产授权中添加“手动输入”（`@INPUT`）；刷新工作台后选择“手动输入”账号即可填写。 |
| 凭证服务未连接 | 先在 DBX 连接树连接“JumpServer 凭证服务”，再打开或重新加载工作台。 |
| 新建连接表单没有打开 | 检查本机是否注册了 `dbx://` 协议处理器。也可使用“获取参数”手动填入。 |
| DBX 提示先关闭连接窗口 | 处理完当前编辑表单，再回到插件重试。 |
| smart 接口没有返回地址或端口 | 检查 JumpServer 数据库代理、应用路由和协议；端口查找链为 `magnus_listen_db_port` → `magnus_port` → `<protocol>_port`（如 `mysql_port`），不会使用 HTTP / SSH 端口。 |
| 提示令牌已过期或时间格式不支持 | 两种错误会分别提示。先检查系统时间，再确认响应时间是否带时区；支持 ISO 8601 和 JumpServer v2/v4 的 `YYYY/MM/DD HH:mm:ss +0800`。 |
| 令牌生成但数据库登录失败 | 核对自动发现的代理地址、协议、防火墙是否放行代理端口。用户名应为令牌原始 `id`；旧版 v3 密码为插件生成的 `secret`，v3.10.24+/v4 为响应 `value`。令牌有效期由服务端设置决定，与插件里的“令牌有效期”配置无关。 |
| 提示数据库类型不匹配 | 目标 DBX 连接的数据库类型必须与 JumpServer 系统账号协议一致。 |
| 已保存连接的字段无法预填 | 检查是否在支持 Host API 1.5 的 DBX 桌面主窗口，以及目标是否为字段模式连接。也可使用“获取参数”手动填入。 |
| 点击按钮无反应 | 使用当前 0.1.x 版本并重新打开工作台。旧版依赖原生表单提交，会被 DBX 沙箱拦截。 |

## 项目结构

```text
.
├── manifest.json              # 插件 Manifest
├── dbx-plugin.toml            # 构建配置
├── ui/                        # 工作台界面
│   ├── index.html
│   ├── app.js
│   └── style.css
├── backend/                   # Go Sidecar
│   ├── main.go
│   ├── jumpserver.go
│   └── *_test.go
├── tests/                     # UI 与沙箱回归测试
├── .github/workflows/
│   └── plugin-release.yml     # tag 触发的 Release 工作流
├── docs/
│   └── JUMPSERVER_API.md      # JumpServer 接口开发参考
├── openapi.json               # JumpServer API 规格
└── connection_token.py        # 独立 API 验证脚本
```

## 开发与测试

```bash
pnpm run test:ui      # 多配置与界面交互测试
pnpm run test:browser # 真实 Chrome / Edge 沙箱回归
cd backend && go test ./...
cd backend && go vet ./...
pnpm run package      # 构建当前平台的未签名候选包
```

测试使用本机模拟 JumpServer 和模拟 DBX 桥接，不会创建真实服务端令牌，也不会打开真实 DBX。

## 文档

- 本文档即完整使用说明
- [JumpServer API 接入参考](docs/JUMPSERVER_API.md)
- [JumpServer OpenAPI 规格](openapi.json)
- [DBX 插件开发文档](https://dbxio.com/cn/docs/plugin-development)

## License

[Apache-2.0](LICENSE)
