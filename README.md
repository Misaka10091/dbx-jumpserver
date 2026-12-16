# DBX JumpServer 插件

在 DBX 工作台中浏览 JumpServer 授权资产，连接 SSH 终端、管理文件、打开 Web 应用，或获取并填入数据库临时凭证。

> **0.4.1 候选版**。本地构建的包未经签名。正式安装需要经过 DBX Store 或私有插件仓库的签名流程。

## 资产工作台

- 在左侧切换组织、展开目录、查看类型树或搜索资产。可以在连接设置中填写「工作台资产默认搜索词」。
- 单击主机并选择授权账号即可打开终端。再次单击会切回已有会话，右键「新建 SSH 标签」可再开一个会话。文件管理跟随当前标签，保留各自的目录和选择。
- 在终端中选中文字后按 `Ctrl+C` 复制，无选区时仍会中断命令。`Ctrl+V` 使用系统粘贴事件，粘贴多行前请确认内容，部分终端会按换行执行命令。
- 单击数据库、Nacos 等应用默认用系统浏览器打开 JumpServer 原生连接页。右键数据库还可选择「获取数据库凭证」，不会自动覆盖已保存的凭证配置。
- Windows x64 可右键指定 Chrome 或独立的 WebView2 多标签窗口。内置窗口按连接、站点和用户隔离浏览数据，首次访问可能需要登录。跨站单点登录请使用系统浏览器。升级自 0.4.0 本地版后，单击恢复为系统浏览器，需要时在「Web 应用默认打开方式」中重新选择并重连。

### SSH、SFTP 与 MCP

旧连接默认使用 AccessKey，SSH 通过 KoKo 原生网关连接。首次连接需核对主机密钥指纹。使用「账号密码（SSH）」时通过 KoKo 网页终端连接。也可启用「AccessKey 模式使用网页终端」，此时网页账号必须与 AccessKey 属于同一 JumpServer 用户。

MCP 功能默认关闭。需要时在对应连接中开启「允许 MCP 只读巡检」或「启用 SSH 和 SFTP 的 MCP 工具」，并在 DBX 单独授予所需工具权限。工作台和 MCP 都受 JumpServer 授权限制。同一资产和账号同时打开多个终端时，无法唯一定位的终端输入和关闭操作会被拒绝。

## 数据库凭证

- **多凭证配置**：一个 JumpServer 连接可以保存多组具名配置，分别记录组织、应用/资产、数据库、系统账号和目标 DBX 连接；支持另存、切换、重命名和删除，并恢复最后使用的配置。
- **一键刷新并填入**：获取新的 `connection-token` 后，使用 DBX Host API 预填已保存连接的编辑表单。默认填入临时用户名和密码，填写数据库名或勾选更新地址后也会填入相应字段。新建连接通过本机 `dbx://` 链接打开表单。
- 通过 JumpServer `terminal/endpoints/smart/` 获取代理主机和端口，兼容 `magnus_listen_db_port`、`magnus_port` 和按数据库协议返回的端口。
- 资产授权包含 `@INPUT` 时，可临时输入数据库账号和密码用于本次令牌申请。
- **支持数据库**：MySQL / MariaDB、PostgreSQL、SQL Server。MariaDB 映射为 DBX 的 MySQL 连接。
- **凭证不落地到配置**：AccessKey 和 AccessKey Secret 保存在 DBX Secret Store；临时密码不会写入工作台配置存储。

## 安装

### 开发环境

```bash
pnpm install
pnpm dev
```

需要 Node.js 22.13+、pnpm 11 和 Go 1.26+。构建会复制 xterm.js 和许可证。Windows x64 还需要 PowerShell 7 和 .NET Framework 4.8，首次构建会下载并校验固定版本的 WebView2 SDK。使用内置浏览器需要 Microsoft Edge WebView2 Runtime。

### 构建候选包

```bash
pnpm run package
```

当前生成的 Windows x64 候选包：

```text
dist/io.github.misaka10091.jumpserver-0.4.1-windows-x64.dbxp
dist/io.github.misaka10091.jumpserver-0.4.1-windows-x64.artifact.json
```

这是官方插件 CLI 生成的**未签名**候选包。正式 DBX 会校验安装包签名，不能直接当作商店已签名插件安装。macOS / Linux 需要在对应平台重新打包。

### 发布 GitHub Release

推送与 `manifest.json` 版本一致的 tag 即会触发 `.github/workflows/plugin-release.yml`：

```bash
git tag v0.4.1
git push origin v0.4.1
```

工作流会先创建 GitHub Release，再调用 DBX 官方 reusable workflow 构建并上传：

- 五个平台的未签名 `.dbxp`：Linux x64/ARM64、Windows x64、macOS Intel/Apple Silicon
- 每个包对应的 `.artifact.json`
- 汇总的 `release-candidates.json`

tag 必须是 `v<manifest.version>`，不匹配会直接失败。Release 资产不可覆盖，修改版本或内容时必须发布新的语义版本。

## 快速开始

1. 在 JumpServer 中创建个人 API Key，记录 **AccessKey ID** 和 **AccessKey Secret**。
2. 在 DBX 新建连接，选择 **JumpServer 凭证服务**。
3. 填写 JumpServer HTTPS 地址、AccessKey ID、AccessKey Secret；组织 ID 可留空，进入工作台后再选；令牌有效期默认 60 分钟。
4. 测试并连接该凭证服务，打开对应工作台。
5. 打开「数据库凭证」，选择实际组织、资源类型（应用或资产）、数据库和系统账号。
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
| AccessKey ID | AccessKey 模式 | JumpServer 个人 API Key ID |
| AccessKey Secret | AccessKey 模式 | JumpServer 个人 API Key Secret |
| JumpServer 登录账号和密码 | 网页终端模式 | 登录 KoKo 网页终端 |
| 初始组织 ID | 否 | 留空时在进入工作台后选择实际组织 |
| 令牌有效期 | 是 | 默认 60 分钟，范围 1–1440 分钟 |

数据库代理主机和端口不需要填写，由 `terminal/endpoints/smart/` 自动返回。

## 工作方式

```text
DBX 工作台
  → Go Sidecar 调用 JumpServer API
  → 读取组织、应用/资产、系统账号
  → terminal/endpoints/smart/ 获取 host 和数据库代理端口
  → 创建 connection-token
  → 已保存连接通过 Host API 打开编辑草稿，新建连接通过本机 dbx://connection/new 打开表单
  → 用户检查并保存
```

数据库代理登录使用 `connection-token` 响应的原始 `id` 作为用户名。旧接口使用请求中的 `secret`，新接口使用响应中的 `value` 作为密码。

### 关于 DBX 插件 API

插件通过 `host.connections:read` 列出已保存连接的脱敏摘要。桌面主窗口提供 `connectionEditApi` 时，插件用 `connections.getEditFields()` 检查目标支持预填的字段，再用 `connections.openEdit()` 打开编辑草稿。两者都需要 `host.connections:edit` 权限。DBX 在用户确认后保存，关闭表单会丢弃草稿。

DBX 工作台使用 `sandbox="allow-scripts"`，不放开原生表单提交，所以刷新按钮使用直接 `click` 处理，不依赖 `submit` 事件。

## 兼容与限制

- 插件声明 Host API 1.5。DBX 桌面版 v0.6.72 起，主窗口工作台可以预填已保存连接的编辑草稿。
- JumpServer 需要提供可用的数据库代理及 `terminal/endpoints/smart/` 接口。
- 保留旧接口的 `system_user` 模型。新接口通过 `/api/v1/perms/users/self/assets/` 查询当前用户授权资产，从详情的 `permed_accounts` 读取账号。若返回 403，请核对组织和资产授权。详见 [JumpServer API 接入参考](docs/JUMPSERVER_API.md)。
- 自动预填新建连接需要 Sidecar 和 DBX 桌面版运行在同一台电脑。Web / Docker 部署可用 **获取参数** 手动填入。
- 预填支持 DBX 内置 MySQL、PostgreSQL 和 SQL Server 的字段模式连接。可用字段由 DBX 根据目标连接判断。
- 尚未使用真实 JumpServer 凭据做完整端到端验证，也未在已签名安装的 DBX 客户端中完成最终验证。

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
| 资源列表为空 | 切换实际组织；确认数据库在“我的应用”还是普通资产中，并检查该用户授权。 |
| 系统账号为空 | 检查账号授权，以及账号协议是否为 MySQL / MariaDB / PostgreSQL / SQL Server。 |
| 凭证服务未连接 | 先在 DBX 连接树连接“JumpServer 凭证服务”，再打开或重新加载工作台。 |
| 新建连接表单没有打开 | 检查本机是否注册了 `dbx://` 协议处理器。也可使用“获取参数”手动填入。 |
| DBX 提示先关闭连接窗口 | 处理完当前编辑表单，再回到插件重试。 |
| smart 接口没有返回地址或端口 | 检查 JumpServer 数据库代理、应用路由和协议。插件不会使用 HTTP 或 SSH 端口连接数据库。 |
| 提示令牌已过期或时间格式不支持 | 两种错误会分别提示。先检查系统时间，再确认响应时间是否带时区；支持 ISO 8601 和 JumpServer v2 的 `YYYY/MM/DD HH:mm:ss +0800`。 |
| 令牌生成但数据库登录失败 | 核对自动发现的代理地址、协议、令牌有效期和部署的数据库代理认证方式。 |
| 提示数据库类型不匹配 | 目标 DBX 连接的数据库类型必须与 JumpServer 系统账号协议一致。 |
| 已保存连接的字段无法预填 | 检查是否在支持 Host API 1.5 的 DBX 桌面主窗口，以及目标是否为字段模式连接。也可使用“获取参数”手动填入。 |
| 点击按钮无反应 | 升级插件后重新连接 JumpServer 并打开工作台。 |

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
├── browser/                   # Windows WebView2 窗口
├── scripts/                   # 终端资源和浏览器构建脚本
├── tests/                     # UI、沙箱与 WebView2 回归测试
├── .github/workflows/
│   └── plugin-release.yml     # tag 触发的 Release 工作流
├── docs/
│   └── JUMPSERVER_API.md      # JumpServer 接口开发参考
├── openapi.json               # JumpServer API 规格
└── connection_token.py        # 独立 API 验证脚本
```

## 开发与测试

```powershell
pnpm run build
pnpm run test:ui      # 多配置与界面交互测试
pnpm run test:browser # 真实 Chrome / Edge 沙箱回归
go -C backend test ./...
go -C backend vet ./...
pwsh -NoProfile -File scripts/build-browser.ps1 -Test # 仅 Windows x64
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
