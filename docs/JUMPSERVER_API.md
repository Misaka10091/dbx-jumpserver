# JumpServer API 接入参考

> 本文是插件底层接口的开发参考，不属于插件安装或使用说明。插件用户请阅读项目根目录的 [README](../README.md)。
> 示例脚本：[connection_token.py](../connection_token.py)；API 规格：[openapi.json](../openapi.json)。

## 一、接入总览

1. 准备 AccessKey
2. 认证方式：HTTP Signature 签名
3. 组织隔离：X-JMS-ORG
4. 业务接口流程
5. JumpServer v4 差异
6. 踩坑点速查表

## 二、准备 AccessKey

登录 JumpServer Web 控制台 → 右上角头像 → **个人设置** → **API Key**
（或直接访问 `/luna/#/profile`）→ 创建。

- **AccessKey ID**：UUID 格式
- **AccessKey Secret**：创建时显示一次，务必保存

接入前确认：

- AccessKey 未被禁用、未过期
- 所属用户账号未被禁用
- 该用户已登录过至少一次（某些版本 LDAP/AD 用户需要先登录初始化）

## 三、认证方式：HTTP Signature 签名

JumpServer 的 AccessKey **不是** JWT，而是 [HTTP Signature](https://datatracker.ietf.org/doc/html/draft-cavage-http-signatures) 草案风格的请求头签名：

```text
Authorization: Signature keyId="<AK>",algorithm="hmac-sha256",headers="(request-target) accept date",signature="<sig>"
```

签名字符串由三部分组成：

```text
(request-target): <小写method> <完整路径含查询字符串>
accept: application/json
date: <GMT格式时间>
```

对签名字符串做 `HMAC-SHA256(secret)` 再 `base64` 编码即得 signature。
**`accept` / `date` 两个头必须原样随请求发送**，否则服务端用实际的头值验签会失败。

Python 伪代码：

```python
import hmac, hashlib, base64, datetime
from urllib.parse import urlencode

GMT = "%a, %d %b %Y %H:%M:%S GMT"

def sign(ak, sk, method, full_path):
    date = datetime.datetime.utcnow().strftime(GMT)
    headers = {"Accept": "application/json", "Date": date}
    string_to_sign = (
        "(request-target): %s %s\n"
        "accept: application/json\n"
        "date: %s"
    ) % (method.lower(), full_path, date)
    sig = base64.b64encode(
        hmac.new(sk.encode(), string_to_sign.encode(), hashlib.sha256).digest()
    ).decode()
    headers["Authorization"] = (
        'Signature keyId="%s",algorithm="hmac-sha256",'
        'headers="(request-target) accept date",signature="%s"'
    ) % (ak, sig)
    return headers
```

### 签名相关的坑

1. **`(request-target)` 必须用完整路径**（含 `/api/v1` 前缀）
   - 正确：`/api/v1/users/profile/`
   - 错误：`/users/profile/` → `Invalid signature.`
2. **带查询参数时，查询字符串必须进入签名**，且编码方式必须与实际请求一致
   - 用 `urlencode(params)` 生成签名串，再用同样的 `params` 发请求
   - 错误：签名只含路径、请求带 `?limit=100&offset=0` → `Invalid signature.`
3. **`date` 对系统时间敏感**：本机时钟与服务端偏差过大 → 验签失败
4. **每个请求都要重新生成 `date` 并重签**，不能复用旧 header
5. 用 `Authorization: Bearer <token>` 的方式是给账号密码登录换取的 session token 用的，不适用于 AccessKey

## 四、组织隔离：X-JMS-ORG

JumpServer v3 数据按组织隔离。所有请求需要带：

```text
X-JMS-ORG: <组织ID>
```

### 组织相关坑

1. **“所有组织”（全局）的 ID 是全零 UUID**：
   ```text
   00000000-0000-0000-0000-000000000000
   ```
   不要记成 `...0001` 或 `...0002`（那是别的东西）。
2. **`Default` 组织** ID 是 `00000000-0000-0000-0000-000000000002`。如果实际资产在别的组织，用 Default 查出来会永远为空，此时返回 `{"count": 0, "results": []}` 不会报错，容易误判为“没权限”。
3. **组织列表不用手动查**：`GET /api/v1/users/profile/` 响应里通常带 `workbench_orgs` 数组，从中选择即可：
   ```json
   "workbench_orgs": [
     {"id": "000...000", "name": "所有组织", "is_root": true},
     {"id": "000...002", "name": "Default", "is_default": true},
     {"id": "11111111-1111-4111-8111-111111111111", "name": "研发组织"},
     ...
   ]
   ```
4. **v4 兼容**：部分 v4 版本（如 v4.10.x）的 profile 不再返回 `workbench_orgs`，只返回 `org_roles`（组织 UUID 数组，无名称），个别版本还带 `console_orgs` / `audit_orgs`（含 id+name）。插件按以下顺序拼装组织列表：
   - `workbench_orgs` → `console_orgs` / `audit_orgs`；
   - `GET /api/v1/orgs/orgs/` 列表（部分部署不可用，失败则跳过）；
   - `org_roles` 逐个通过 `GET /api/v1/orgs/orgs/current/`（带 `X-JMS-ORG: <id>`）解析名称；
   - 凭证服务里配置的初始组织 ID（连接时已被服务端验证）始终保留在列表中；
   - 全部失败时工作台提供“手动输入组织 ID”入口。

## 五、业务接口流程

以创建连接令牌获取某资产的连接凭证为例：

> **注意**：下面是旧 v3（≤3.8）的流程。v3.10.24+ 和 v4 的路径与令牌格式已统一，
> 详见第六节对照表。插件的版本探测会自动选路。

```text
[1] GET /api/v1/users/profile/
    → 验证签名，顺带拿 workbench_orgs

[2] 选择组织，设置 X-JMS-ORG

[3] 列出资源（二选一）：
    旧 v3:   GET /api/v1/perms/users/assets/?limit=100&offset=0[&search=xxx]
    v3.10.22、v3.10.24 和 v4: GET /api/v1/perms/users/self/assets/?limit=100&offset=0
    应用发布（仅旧 v3 + xpack）: GET /api/v1/perms/users/applications/

[4] 列出可用账号：
    旧 v3:   GET /api/v1/perms/users/assets/<asset_id>/system-users/
    v3.10.22、v3.10.24 和 v4: GET /api/v1/perms/users/self/assets/<asset_id>/
              → 响应中的 permed_accounts / permed_protocols

[5] 创建连接令牌：
    旧 v3:
    POST /api/v1/authentication/connection-token/
    {
      "id": "<uuid>",
      "type": "asset" | "application",
      "secret": "<随机串>",
      "date_expired": "2026-11-17T16:30:45.781Z",
      "asset": "<asset_id>",
      "system_user": "<系统用户id>"
    }

    v3.10.24+/v4:
    POST /api/v1/authentication/connection-token/
    {
      "asset": "<asset_id>",
      "account": "<账号ID>",
      "protocol": "mysql",
      "date_expired": "2026-11-17T16:30:45.781Z",
      "expire_time": 3600,
      "org_id": "<组织UUID>",
      "connect_method": "native",
      "from_ticket": "",
      "input_username": "",
      "input_secret": "",
      "is_reusable": false
    }
    → 响应中 value 字段即为数据库代理密码

[6] （可选）获取客户端连接 URL：
    GET /api/v1/authentication/connection-token/client-url/?id=<token_id>
```

### 手动输入账号（@INPUT）

如果资产授权里勾选了“手动输入”（alias `@INPUT`），就不需要预存账号：令牌请求改为

```json
{
  "asset": "<asset_id>",
  "account": "@INPUT",
  "protocol": "mysql",
  "input_username": "<临时数据库用户名>",
  "input_secret": "<临时数据库密码>",
  "connect_method": "native",
  "org_id": "<组织UUID>"
}
```

- 服务端仍会校验 `@INPUT` 是否在已授权账号里，否则 `400 perm_account_invalid`；
  所以“手动输入”不需要账号，但**需要授权**。
- `permed_accounts` 里 alias 为 `@INPUT` 的项就是手动输入入口，插件据此显示用户名/密码输入框。
- 用户填的用户名/密码只用于本次令牌，不要写入配置或日志。
- **账号字段传 alias 而不是 UUID**：v3.10.24 的 `Account.alias` 是账号名，v4 才是账号 UUID；
  插件统一取 `permed_accounts[].alias` 提交，两个版本都能匹配。

### 请求体 / 响应相关的坑

- **`date_expired` 必须传具体时间**（ISO 8601），不能传 `null`
  → 传 null 返回 `400 {"date_expired":["该字段不能为 null。"]}`
- **系统用户接口返回可能是纯数组**，不是统一的分页对象 `{count, results}`，解析前先判断类型
- **应用 ≠ 资产**：Web 界面“我的应用”（如 MySQL/数据库发布）走 `application` 类接口，创建 token 时 `type` 必须用 `"application"`，传 `"asset"` 会 404/400
- 资产的“名字”在 `name` 字段，`hostname` 通常只是 IP，展示时优先 `name`
- POST 请求记得 `Content-Type: application/json`，发 JSON body 而不是 form

## 六、JumpServer v3.10.24+ / v4 差异（实测）

> **关键发现（2026-12-01 两台 v3.10.24 实测）**：v3.10.24 的 API 与 v4.10.22 **几乎完全一致**。
> 旧版 v3（≤3.8）的 `/perms/users/assets/`、`system-users`、旧令牌格式在 v3.10.24 上**全部不存在**。
> 插件的版本探测（`/perms/users/assets/` → HTML 404）恰好把 v3.10.24 判为"现代 API"并走 v4 路径，
> 而 v4 路径在 v3.10.24 上完全兼容。下表中"v3"列仅适用于 ≤3.8 的旧版本。

v3.10.24+ 和 v4 的路由表与旧 v3 不兼容：`/api/v1/perms/users/assets/` 和
`/api/v1/perms/users/applications/` **根本没有注册**，Django 直接返回 HTML 404 页（`<title>Not found</title>`），
而不是 DRF 的 JSON 错误。因此"看到 HTML 404"就是路由不存在的信号，可以安全用作版本探测；
业务级的 JSON 404（如 `{"detail":"Asset object does not exist"}`）则不能。

| 用途 | 旧 v3（≤3.8） | v3.10.24+ / v4 |
| --- | --- | --- |
| 我的资产 | `GET /perms/users/assets/` | `GET /perms/users/self/assets/` |
| 资产详情 | — | `GET /perms/users/self/assets/<id>/`，包含 `permed_protocols` / `permed_accounts` |
| 应用发布 | `GET /perms/users/applications/` | 仅 xpack，CE 无此路由 |
| 可用账号 | `GET /perms/users/assets/<id>/system-users/` | 资产详情的 `permed_accounts`（`accounts/accounts/?asset=<id>` 也可，但需账号管理权限） |
| 令牌请求体 | `{id, type, secret, date_expired, asset\|application, system_user}` | `{asset, account, protocol, date_expired, expire_time, org_id, connect_method, from_ticket, input_username, input_secret, is_reusable}` |
| 令牌密钥 | 插件自定 `secret`，服务端可回显 | 服务端生成，在响应 **`value`** 字段 |
| 有效性字段 | `is_valid` | `is_expired` / `is_active` |
| 代理端口 | `magnus_listen_db_port` | v3.10.24: 按协议 `mysql_port`/`postgresql_port`/`sqlserver_port` 等；v4.10.19+: 统一 `magnus_port`（5525） |
| 枚举字段 | 字符串，如 `"type": "mysql"` | 对象，如 `"type": {"value": "mysql", "label": "MySQL"}` |

v3.10.24+ / v4 令牌请求的陷阱：

- **`account` 必须传账号 ID**。传账号名会返回 `400 {"code":"perm_account_invalid","detail":"Account not found"}`，
  容易误读成“没权限”。
- **缺字段时报错不写字段名**：`400 {"detail":"This field is required."}`。至少需要 `connect_method`、
  `from_ticket`、`input_username`、`input_secret`、`is_reusable`、`expire_time`、`org_id`；逐个试出来很费时间，
  建议直接构造全量请求体。
- `permed_accounts` 只列出了授权账号，仍需检查 `actions` 里是否有 `connect`，否则建了令牌也连不上。
- v4 的 `/users/profile/` 不再返回 `workbench_orgs` / `console_orgs` / `org_roles`（组字段全部缺失），
  组织列表只能靠 `GET /orgs/orgs/`。

数据库代理端口（参考[官方网络端口说明](https://docs.fit2cloud.com/jumpserver/v4/installation/network_port)）：

- **v4.10.19+**：Magnus 统一监听 **5525**，`MAGNUS_MYSQL_PORT` 等按协议的配置项已不再决定客户端入口，
  服务端会根据资产类型自动分流；防火墙只需放行 5525。
- **v4.10.19 之前**：按协议区分，33061 MySQL / 33062 MariaDB / 54320 PostgreSQL / 63790 Redis / 15210 Oracle。
- magnus 未部署时 `terminal/endpoints/smart/` 仍会返回 Default 端点记录里的 `magnus_port`，
  所以“能拿到端口”不等于“代理可用”，需实际 TCP 探测确认。

## 七、踩坑点速查表

| 症状 | 原因 | 解法 |
|---|---|---|
| 401 `Invalid signature.`（无参数请求） | `(request-target)` 没带 `/api/v1` 前缀 | 签名用完整路径 |
| 旧资产接口返回 404 | 服务端可能已使用新接口 | 查询 `/perms/users/self/assets/` |
| 查询本人 UUID 返回 403 | [v3.10.22 权限逻辑](https://github.com/jumpserver/jumpserver/blob/v3.10.22/apps/perms/api/user_permission/mixin.py#L19-L63) 对 UUID 检查 `perms.view_userassets` | 使用 `self` 查询当前用户自己的授权资产，若仍返回 403 则核对所选组织和 `perms.view_myassets` |
| `perm_account_invalid: Account not found`（v3.10.24 传了账号 UUID） | v3.10.24 的 `Account.alias` 是账号名，按 alias 匹配；v4 才是 UUID | 统一传 `permed_accounts[].alias`（v4 的 alias 就是 UUID） |
| `perm_account_invalid`（手动输入） | 授权里没有 `@INPUT` 账号 | 在资产授权里勾选“手动输入”，或改用普通账号 |
| 400 `This field is required.`（不说是哪个字段） | v4 令牌必填字段缺失 | 补齐 `connect_method` / `from_ticket` / `input_*` / `is_reusable` / `expire_time` / `org_id` |
| 拿不到代理端口 | v3.10.24 没有 `magnus_listen_db_port` 也没有 `magnus_port`；v4.10.19+ 没有 `magnus_listen_db_port` | 端口查找链：`magnus_listen_db_port` → `magnus_port` → `<protocol>_port`（如 `mysql_port`） |
| 401 `Invalid signature.`（带参数请求） | 查询字符串没进签名 | `urlencode(params)` 拼进签名串 |
| 401 `authentication_failed` | Secret 错 / Key 禁用 / 用户禁用 | 检查凭据与账号状态 |
| 401 时钟相关 | 本机时间偏差大 | 校准系统时间 |
| 资产列表空 | 组织不对（默认在 Default，资产在别处） | 从 `profile.workbench_orgs` 选对组织，设置 `X-JMS-ORG` |
| 资产“对不上”Web 界面 | Web 树上是应用不是资产 | type 选 `application`，走 applications 接口 |
| 400 `date_expired 不能为 null` | 请求体传了 null | 传 ISO 时间，如 `+60min` |
| `AttributeError: 'list' object has no attribute 'get'` | 接口返回纯数组 | 判断类型后取 `results` 或直接用 |
| 字段“没名字” | `hostname` 是 IP | 展示优先 `name` 字段 |

## 八、运行示例脚本

在项目根目录准备本地 `.env`（不要提交到版本库）：

```bash
# .env
JMS_ACCESS_KEY=<你的AK>
JMS_SECRET=<你的Secret>
JMS_ORG=<可选,组织ID,跳过交互选择>
```

然后运行：

```bash
python connection_token.py
```

依赖：`pip install requests`（`.env` 解析在未安装 `python-dotenv` 时用内置兜底实现）。

脚本流程：

1. 从 `.env` 读取凭据（`JMS_ACCESS_KEY` / `JMS_SECRET`，可选 `JMS_ORG`）
2. 每次请求自动生成 `date` 并按 HTTP Signature 规则签名（完整路径 + 查询串）
3. 验证 `/users/profile/`，列出 `workbench_orgs` 供选择
4. 资产 / 应用二选一，列出资源与系统用户
5. 创建 ConnectionToken，可选获取 Client URL

## 九、其它说明

- **Private Token**：如果 AccessKey 不方便，也可在服务器上用 `python manage.py shell` 生成用户的 private token，用 `Authorization: Token <token>` 方式调用（参考官方文档）
- **Session**：登录后 Cookie 的 `jms_sessionid` 也可作为认证，适合浏览器内场景
- API 文档地址：`https://jumpserver.example.com/api/docs/`（Swagger UI），OpenAPI 原始 JSON：`?format=openapi`
- 官方文档：https://docs.fit2cloud.com/jumpserver/v3/dev/rest_api/
