package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const allOrgs = "00000000-0000-0000-0000-000000000000"
const maxBody = 8 << 20

// aliasInput is the JumpServer alias for the "manual input" account.  When a
// permission grants it, the token carries the end user's database username and
// password instead of a stored account.
const aliasInput = "@INPUT"

var safeID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

type object = map[string]any

type jmsClient struct {
	inlineCaptcha bool
	// 数据库和 SSH 两个页面会并发读取同一连接的接口版本。
	apiMu  sync.RWMutex
	base   *url.URL
	ak, sk string
	http   *http.Client
	now    func() time.Time
	// v4 drops the v3 user permission routes; probed once per session.
	v4     bool
	probed bool
}

type apiError struct {
	method, path string
	status       int
	routeMissing bool
}

func (e *apiError) Error() string {
	hint := "请检查请求参数及服务端版本"
	switch e.status {
	case 401:
		hint = "请检查 AccessKey、Secret 及本机时间"
	case 403:
		hint = "当前用户无权限，请检查组织及资产授权"
	case 404:
		if e.routeMissing {
			hint = "服务端没有该接口，JumpServer 版本可能不受支持"
		} else {
			hint = "资源不存在，请确认资产/应用类型及组织"
		}
	case 429:
		hint = "请求过于频繁，请稍后重试"
	}
	return fmt.Sprintf("JumpServer %s /api/v1%s：HTTP %d：%s", e.method, e.path, e.status, hint)
}

func newClient(endpoint, ak, sk string) (*jmsClient, error) {
	if strings.TrimSpace(ak) == "" || sk == "" || strings.ContainsAny(ak, "\r\n\"") {
		return nil, errors.New("请填写 AccessKey ID 和 Secret")
	}
	return newClientWithAuth(endpoint, ak, sk)
}

func newClientWithAuth(endpoint, ak, sk string) (*jmsClient, error) {
	u, err := url.Parse(strings.TrimSpace(endpoint))
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("JumpServer 地址无效，请填写 HTTPS 地址")
	}
	host := u.Hostname()
	ip := net.ParseIP(host)
	if u.Scheme != "https" && !(u.Scheme == "http" && (host == "localhost" || (ip != nil && ip.IsLoopback()))) {
		return nil, errors.New("JumpServer 必须使用 HTTPS（本机调试除外）")
	}
	path := strings.TrimRight(u.Path, "/")
	if strings.HasSuffix(path, "/api/v1") {
		path = strings.TrimSuffix(path, "/api/v1")
	} else if strings.HasSuffix(path, "/api") {
		path = strings.TrimSuffix(path, "/api")
	}
	u.Path, u.RawPath = path+"/api/v1", ""
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxConnsPerHost = 4
	return &jmsClient{base: u, ak: ak, sk: sk, now: time.Now, http: &http.Client{
		Timeout: 25 * time.Second, Transport: transport,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

func signHeaders(req *http.Request, ak, sk, org string, now time.Time) {
	if org == "" {
		org = allOrgs
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Date", now.UTC().Format(http.TimeFormat))
	req.Header.Set("X-JMS-ORG", org)
	target := req.URL.EscapedPath()
	if req.URL.RawQuery != "" {
		target += "?" + req.URL.RawQuery
	}
	canonical := "(request-target): " + strings.ToLower(req.Method) + " " + target +
		"\naccept: application/json\ndate: " + req.Header.Get("Date")
	mac := hmac.New(sha256.New, []byte(sk))
	_, _ = mac.Write([]byte(canonical))
	signature := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	req.Header.Set("Authorization", fmt.Sprintf(`Signature keyId="%s",algorithm="hmac-sha256",headers="(request-target) accept date",signature="%s"`, ak, signature))
}

func (c *jmsClient) request(ctx context.Context, method, path, org string, query url.Values, body any) (any, error) {
	return c.requestWithOffset(ctx, method, path, org, query, body, nil)
}

func (c *jmsClient) requestWithOffset(ctx context.Context, method, path, org string, query url.Values, body any, offset *int) (any, error) {
	u := *c.base
	u.Path += path
	u.RawQuery = query.Encode()
	var data io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return nil, errors.New("请求参数无法编码")
		}
		data = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), data)
	if err != nil {
		return nil, errors.New("无法创建 JumpServer 请求")
	}
	if c.http.Jar == nil {
		signHeaders(req, c.ak, c.sk, org, c.now())
	} else {
		req.Header.Set("Accept", "application/json")
		if org == "" {
			org = allOrgs
		}
		req.Header.Set("X-JMS-ORG", org)
		if method != http.MethodGet {
			for _, cookie := range c.http.Jar.Cookies(req.URL) {
				if strings.HasSuffix(cookie.Name, "csrftoken") {
					req.Header.Set("X-CSRFToken", cookie.Value)
					break
				}
			}
			req.Header.Set("Origin", c.base.Scheme+"://"+c.base.Host)
		}
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, errors.New("无法连接 JumpServer，请检查地址、证书、网络和系统时间")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// The response body may hold credentials, so only its content type is
		// inspected: Django answers an unregistered route with an HTML page
		// while a REST route reports business errors as JSON.
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, &apiError{method: method, path: path, status: resp.StatusCode,
			routeMissing: resp.StatusCode == 404 &&
				!strings.Contains(resp.Header.Get("Content-Type"), "json") &&
				bytes.Contains(snippet, []byte("<!DOCTYPE"))}
	}
	if offset != nil {
		if value := resp.Header.Get("X-JMS-TREE-OFFSET"); value != "" {
			next, err := strconv.Atoi(value)
			if err != nil || next < 0 {
				return nil, errors.New("JumpServer 资产树分页标记无效")
			}
			*offset = next
		}
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
	if err != nil || len(raw) > maxBody {
		return nil, errors.New("JumpServer 响应过大或读取失败")
	}
	var result any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&result); err != nil {
		return nil, errors.New("JumpServer 返回了非 JSON 数据")
	}
	return result, nil
}

func urlValues(search string) url.Values {
	values := url.Values{}
	if search != "" {
		values.Set("search", search)
	}
	return values
}
func text(v any) string     { s, _ := v.(string); return s }
func asObject(v any) object { m, _ := v.(map[string]any); return m }

// enumValue reads a choice field that JumpServer v4 serializes as
// {"value": "mysql", "label": "MySQL"} instead of the bare v3 string.
func enumValue(v any) string {
	if m := asObject(v); m != nil {
		return text(m["value"])
	}
	return text(v)
}
func number(v any) int {
	switch n := v.(type) {
	case json.Number:
		i, _ := strconv.Atoi(n.String())
		return i
	case float64:
		return int(n)
	case int:
		return n
	case string:
		i, _ := strconv.Atoi(n)
		return i
	}
	return 0
}
func (c *jmsClient) profile(ctx context.Context, org string) (object, error) {
	v, err := c.request(ctx, "GET", "/users/profile/", org, nil, nil)
	if err != nil {
		return nil, err
	}
	m := asObject(v)
	if m == nil {
		return nil, errors.New("用户信息格式异常")
	}
	return m, nil
}

func (c *jmsClient) usesModernAPI() bool {
	c.apiMu.RLock()
	defer c.apiMu.RUnlock()
	return c.v4
}

// 旧接口返回 404 时使用 v3.10 和 v4 的资产接口。权限或网络错误不改变版本判断。
func (c *jmsClient) detectAPIVersion(ctx context.Context, org string) {
	c.apiMu.Lock()
	defer c.apiMu.Unlock()
	if c.probed {
		return
	}
	_, err := c.request(ctx, "GET", legacyAssets, org, url.Values{"limit": {"1"}, "offset": {"0"}}, nil)
	var apiErr *apiError
	if err == nil {
		c.probed = true
		return
	}
	if errors.As(err, &apiErr) && apiErr.status == 404 {
		c.v4 = true
		c.probed = true
	}
}

// orgs lists the organizations the AccessKey user can see. Newer JumpServer
// versions may omit workbench_orgs from /users/profile/, so the organization
// endpoint is queried as a fallback for the workbench selector.
func (c *jmsClient) orgs(ctx context.Context) ([]object, error) {
	rows, err := c.list(ctx, "/orgs/orgs/", "", nil)
	if err != nil {
		return nil, err
	}
	items := []object{}
	for _, r := range rows {
		id := text(r["id"])
		if id == "" {
			continue
		}
		name := text(r["name"])
		if name == "" {
			name = id
		}
		items = append(items, object{"id": id, "name": name})
	}
	return items, nil
}

// orgName resolves a single organization through the current-organization
// endpoint, which is available on JumpServer versions that no longer embed a
// full organization list in the user profile.
func (c *jmsClient) orgName(ctx context.Context, orgID string) (string, error) {
	if !safeID.MatchString(orgID) {
		return "", errors.New("组织 ID 无效")
	}
	v, err := c.request(ctx, "GET", "/orgs/orgs/current/", orgID, nil, nil)
	if err != nil {
		return "", err
	}
	m := asObject(v)
	if m == nil {
		return "", errors.New("组织信息格式异常")
	}
	if id := text(m["id"]); id != "" && id != orgID {
		return "", errors.New("组织信息不匹配")
	}
	name := text(m["name"])
	if name == "" {
		return "", errors.New("组织缺少名称")
	}
	return name, nil
}

func (c *jmsClient) list(ctx context.Context, path, org string, query url.Values) ([]object, error) {
	if query == nil {
		query = url.Values{}
	}
	items := []object{}
	seen := map[string]bool{}
	const pageSize = 100
	for page := 0; page < 1000; page++ {
		query.Set("limit", strconv.Itoa(pageSize))
		query.Set("offset", strconv.Itoa(page*pageSize))
		v, err := c.request(ctx, "GET", path, org, query, nil)
		if err != nil {
			return nil, err
		}
		rows, plain := v.([]any)
		count := -1
		hasNext := false
		if !plain {
			m := asObject(v)
			if m == nil {
				return nil, errors.New("资源列表格式异常")
			}
			var ok bool
			rows, ok = m["results"].([]any)
			if !ok {
				return nil, errors.New("资源列表缺少 results 数组")
			}
			if m["count"] != nil {
				count = number(m["count"])
			}
			hasNext = text(m["next"]) != ""
		}
		added := 0
		for _, row := range rows {
			m := asObject(row)
			if m == nil {
				return nil, errors.New("资源条目格式异常")
			}
			if nested := asObject(m["asset"]); text(m["id"]) == "" && nested != nil {
				m = nested
			}
			id := text(m["id"])
			if id == "" {
				return nil, errors.New("资源条目缺少 ID")
			}
			if !seen[id] {
				items = append(items, m)
				seen[id] = true
				added++
			}
		}
		if plain || len(rows) == 0 || (count >= 0 && (page*pageSize+len(rows) >= count)) || (!hasNext && count < 0 && len(rows) < pageSize) {
			return items, nil
		}
		if added == 0 {
			return nil, errors.New("分页返回重复数据，已停止；请缩小搜索范围")
		}
	}
	return nil, errors.New("资源数量超出上限，请缩小搜索范围")
}

func (c *jmsClient) resourcePath(kind string) (string, error) {
	modern := c.usesModernAPI()
	switch kind {
	case "application":
		if modern {
			return "", errors.New("该 JumpServer 未开放应用发布接口（需 xpack），请改用普通资产")
		}
		return "/perms/users/applications/", nil
	case "asset":
		if !modern {
			return legacyAssets, nil
		}
		// JumpServer 对本人 UUID 也检查 view_userassets，self 才按“我的资产”授权。
		return ownAssets, nil
	}
	return "", errors.New("资源类型必须为 application 或 asset")
}

// accounts lists the accounts usable on a resource together with its database
// protocols.  Legacy v3 (≤3.8) returns them from the system-user route;
// v3.10.24+ and v4 both embed permission-filtered lists in the asset detail
// (`permed_accounts` / `permed_protocols`).
func (c *jmsClient) accounts(ctx context.Context, org, kind, resourceID string) ([]object, []string, error) {
	base, err := c.resourcePath(kind)
	if err != nil {
		return nil, nil, err
	}
	if base != ownAssets {
		rows, err := c.list(ctx, base+resourceID+"/system-users/", org, nil)
		return rows, nil, err
	}
	if !safeID.MatchString(resourceID) {
		return nil, nil, errors.New("请先选择组织、资源和系统账号")
	}
	v, err := c.request(ctx, "GET", base+resourceID+"/", org, nil, nil)
	if err != nil {
		return nil, nil, err
	}
	detail := asObject(v)
	if detail == nil {
		return nil, nil, errors.New("资源详情格式异常")
	}
	protocols := []string{}
	for _, row := range asList(detail["permed_protocols"]) {
		if name := text(asObject(row)["name"]); name != "" {
			protocols = append(protocols, name)
		}
	}
	items := []object{}
	for _, row := range asList(detail["permed_accounts"]) {
		m := asObject(row)
		if m == nil || !permitted(m["actions"]) {
			continue
		}
		// alias is what the connection-token API matches on: the account name
		// on v3.10.24 and the account UUID on v4.
		items = append(items, object{"id": text(m["id"]), "alias": text(m["alias"]), "name": text(m["name"]), "username": text(m["username"]), "protocol": ""})
	}
	return items, protocols, nil
}

func asList(v any) []any {
	rows, _ := v.([]any)
	return rows
}

// permitted reports whether a v4 permed account grants an interactive connect.
func permitted(actions any) bool {
	for _, row := range asList(actions) {
		if enumValue(row) == "connect" {
			return true
		}
	}
	// v4 always serializes actions, so an absent list must not widen access.
	return false
}
func dbType(protocol string) string {
	switch strings.ToLower(protocol) {
	case "mysql", "mariadb":
		return "mysql"
	case "postgresql", "postgres":
		return "postgres"
	case "sqlserver", "mssql":
		return "sqlserver"
	}
	return ""
}

// databaseProtocol picks the protocol usable as a database from the protocols
// permitted on a v4 asset, ignoring ssh and similar administration protocols.
func databaseProtocol(protocols []string) string {
	for _, protocol := range protocols {
		if dbType(protocol) != "" {
			return protocol
		}
	}
	return ""
}
func randomUUID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	b[6] = (b[6] & 15) | 64
	b[8] = (b[8] & 63) | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:]), nil
}

type credentials struct {
	Host      string `json:"host"`
	Port      int    `json:"port"`
	Username  string `json:"username"`
	Password  string `json:"password"`
	Database  string `json:"database"`
	Type      string `json:"type"`
	Name      string `json:"name"`
	ExpiresAt string `json:"expiresAt"`
}

type selection struct {
	ConnectionID   string `json:"connectionId"`
	OrgID          string `json:"orgId"`
	Kind           string `json:"kind"`
	ResourceID     string `json:"resourceId"`
	AccountID      string `json:"accountId"`
	TargetID       string `json:"targetId"`
	TargetType     string `json:"targetType"`
	Database       string `json:"database"`
	InputUsername  string `json:"inputUsername"`
	InputSecret    string `json:"inputSecret"`
	UpdateEndpoint bool   `json:"updateEndpoint"`
}

func (s *session) mint(ctx context.Context, in selection) (*credentials, error) {
	if !safeID.MatchString(in.ResourceID) || !safeID.MatchString(in.AccountID) || !safeID.MatchString(in.OrgID) {
		return nil, errors.New("请先选择组织、资源和系统账号")
	}
	base, err := s.client.resourcePath(in.Kind)
	if err != nil {
		return nil, err
	}
	resources, err := s.client.list(ctx, base, in.OrgID, url.Values{"id": {in.ResourceID}})
	if err != nil {
		return nil, err
	}
	var resource object
	for _, r := range resources {
		if text(r["id"]) == in.ResourceID {
			resource = r
			break
		}
	}
	if resource == nil {
		return nil, errors.New("所选组织中找不到该资源，请重新加载")
	}
	accounts, protocols, err := s.client.accounts(ctx, in.OrgID, in.Kind, in.ResourceID)
	if err != nil {
		return nil, err
	}
	var account object
	for _, a := range accounts {
		if text(a["id"]) == in.AccountID {
			account = a
			break
		}
	}
	if account == nil {
		return nil, errors.New("所选系统账号已不可用，请重新选择")
	}
	protocol := text(account["protocol"])
	if protocol == "" {
		protocol = databaseProtocol(protocols)
	}
	if protocol == "" {
		protocol = enumValue(resource["type"])
	}
	kind := dbType(protocol)
	if kind == "" {
		return nil, errors.New("自动填入支持 MySQL、MariaDB、PostgreSQL 和 SQL Server")
	}
	if in.TargetID != "" && in.TargetType != kind {
		return nil, errors.New("目标 DBX 连接类型与 JumpServer 数据库协议不匹配")
	}
	host, port, err := s.client.databaseEndpoint(ctx, in.OrgID, in.Kind, in.ResourceID, protocol)
	if err != nil {
		return nil, err
	}
	expiry := s.client.now().UTC().Add(time.Duration(s.expireMinutes) * time.Minute).Format(time.RFC3339Nano)
	var body object
	modern := base == ownAssets
	if modern {
		// v4 derives the secret itself and identifies the account by the value
		// the API matches on: the account name on v3.10.24 (where Account.alias
		// is the name) and the account UUID on v4 (where Account.alias is the id).
		accountRef := text(account["alias"])
		if accountRef == "" {
			accountRef = in.AccountID
		}
		inputUsername, inputSecret := "", ""
		if accountRef == aliasInput {
			// Manual input: the permission only grants the @INPUT alias, so the
			// end user supplies the database credentials for this one token.
			inputUsername = strings.TrimSpace(in.InputUsername)
			if inputUsername == "" {
				return nil, errors.New("该账号为手动输入，请填写数据库用户名")
			}
			if utf8.RuneCountInString(inputUsername) > 128 {
				return nil, errors.New("数据库用户名不能超过 128 个字符")
			}
			if utf8.RuneCountInString(in.InputSecret) > 4096 {
				return nil, errors.New("数据库密码过长")
			}
			inputSecret = in.InputSecret
		}
		body = object{"asset": in.ResourceID, "account": accountRef, "protocol": protocol,
			"date_expired": expiry, "expire_time": s.expireMinutes * 60, "org_id": in.OrgID,
			"connect_method": "native", "from_ticket": "", "input_username": inputUsername, "input_secret": inputSecret,
			"is_reusable": false}
	} else {
		id, err := randomUUID()
		if err != nil {
			return nil, errors.New("无法生成令牌 ID")
		}
		secretBytes := make([]byte, 32)
		if _, err = rand.Read(secretBytes); err != nil {
			return nil, errors.New("无法生成令牌密钥")
		}
		body = object{"id": id, "type": in.Kind, "system_user": in.AccountID, "secret": base64.RawURLEncoding.EncodeToString(secretBytes),
			"date_expired": expiry, in.Kind: in.ResourceID}
	}
	v, err := s.client.request(ctx, "POST", "/authentication/connection-token/", in.OrgID, nil, body)
	if err != nil {
		return nil, err
	}
	token := asObject(v)
	if token == nil {
		return nil, errors.New("令牌响应格式异常，未填入 DBX")
	}
	// Use the exact ConnectionToken response ID for database proxy login.
	username := text(token["id"])
	if username == "" {
		return nil, errors.New("令牌响应缺少 ID，未填入 DBX")
	}
	if modern {
		if expired, ok := token["is_expired"].(bool); ok && expired {
			return nil, errors.New("JumpServer 返回的令牌已过期")
		}
	}
	secret := text(token["value"])
	if !modern {
		if text(token["id"]) != text(body["id"]) {
			return nil, errors.New("令牌响应 ID 不一致，未填入 DBX")
		}
		if valid, ok := token["is_valid"].(bool); ok && !valid {
			return nil, errors.New("JumpServer 返回的令牌无效")
		}
		// v3 stores the secret the plugin generated, so an empty echo keeps it.
		secret = text(body["secret"])
		if returned := text(token["secret"]); returned != "" {
			secret = returned
		}
	}
	if secret == "" {
		return nil, errors.New("JumpServer 未返回令牌密钥，未填入 DBX")
	}
	if returned := text(token["date_expired"]); returned != "" {
		parsed, err := parseTokenExpiry(returned)
		if err != nil {
			return nil, err
		}
		if !parsed.After(s.client.now()) {
			return nil, errors.New("JumpServer 返回的令牌已过期，请检查服务端和本机时间")
		}
		expiry = parsed.UTC().Format(time.RFC3339Nano)
	}
	name := text(resource["name"])
	if name == "" {
		name = text(resource["hostname"])
	}
	return &credentials{Host: host, Port: port, Username: username, Password: secret, Database: in.Database, Type: kind, Name: name, ExpiresAt: expiry}, nil
}

// JumpServer v2 can serialize dates with DATETIME_FORMAT as
// "2006/01/02 15:04:05 +0800", rather than RFC 3339. Require an explicit zone
// instead of guessing the server's timezone from the plugin's local timezone.
func parseTokenExpiry(value string) (time.Time, error) {
	for _, layout := range []string{
		time.RFC3339Nano,
		"2006/01/02 15:04:05 -0700",
		"2006/01/02 15:04:05 -07:00",
		"2006-01-02 15:04:05 -0700",
		"2006-01-02 15:04:05 -07:00",
		"2006-01-02T15:04:05Z0700",
		"2006-01-02 15:04:05Z07:00",
	} {
		if parsed, err := time.Parse(layout, strings.TrimSpace(value)); err == nil {
			return parsed, nil
		}
	}
	return time.Time{}, errors.New("JumpServer 返回的令牌时间格式不受支持，需要包含时区")
}

func validateDiscoveredEndpoint(host string, port int) error {
	if host == "" || strings.ContainsAny(host, "/\\@?#\r\n\t ") || (strings.Contains(host, ":") && net.ParseIP(host) == nil) {
		return errors.New("JumpServer smart 接口未返回有效的数据库代理主机，未填入连接")
	}
	if port < 1 || port > 65535 {
		return errors.New("JumpServer smart 接口未返回有效的数据库代理端口（magnus_listen_db_port / magnus_port / <protocol>_port），未填入连接")
	}
	return nil
}

// endpointPortField maps a database protocol name to the per-protocol port
// field used by JumpServer v3.10.24's EndpointSerializer (mysql_port,
// postgresql_port, etc.).  v4 replaced these with a single magnus_port.
func endpointPortField(protocol string) string {
	switch strings.ToLower(protocol) {
	case "postgres":
		return "postgresql_port"
	case "mssql":
		return "sqlserver_port"
	default:
		return strings.ToLower(protocol) + "_port"
	}
}

func (c *jmsClient) databaseEndpoint(ctx context.Context, org, kind, resourceID, protocol string) (string, int, error) {
	if !safeID.MatchString(resourceID) || dbType(protocol) == "" {
		return "", 0, errors.New("数据库资源或协议无效")
	}
	query := url.Values{"protocol": {protocol}}
	switch kind {
	case "application":
		query.Set("app_id", resourceID)
	case "asset":
		query.Set("asset_id", resourceID)
	default:
		return "", 0, errors.New("资源类型必须为 application 或 asset")
	}
	value, err := c.request(ctx, "GET", "/terminal/endpoints/smart/", org, query, nil)
	if err != nil {
		return "", 0, err
	}
	endpoint := asObject(value)
	host := strings.TrimSpace(text(endpoint["host"]))
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		host = strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
	}
	// Port lookup chain:
	//   1. magnus_listen_db_port  – old v3 (≤3.8)
	//   2. magnus_port            – v4.10.19+ unified port
	//   3. <protocol>_port        – v3.10.24 per-protocol fields
	port := number(endpoint["magnus_listen_db_port"])
	if port == 0 {
		port = number(endpoint["magnus_port"])
	}
	if port == 0 {
		port = number(endpoint[endpointPortField(protocol)])
	}
	if err := validateDiscoveredEndpoint(host, port); err != nil {
		return "", 0, err
	}
	return host, port, nil
}

func newConnectionLink(c credentials) (string, error) {
	return connectionLink(c, selection{})
}

func connectionLink(c credentials, in selection) (string, error) {
	if in.TargetID == "" || in.UpdateEndpoint {
		if err := validateDiscoveredEndpoint(c.Host, c.Port); err != nil {
			return "", err
		}
	}
	q := url.Values{"v": {"1"}, "user": {c.Username}, "password": {c.Password}}
	if in.TargetID != "" {
		if len(in.TargetID) > 128 || strings.ContainsAny(in.TargetID, "\r\n\x00") {
			return "", errors.New("目标连接 ID 无效")
		}
		q.Set("id", in.TargetID)
		if in.UpdateEndpoint {
			q.Set("host", c.Host)
			q.Set("port", strconv.Itoa(c.Port))
		}
	} else {
		q.Set("type", c.Type)
		q.Set("host", c.Host)
		q.Set("port", strconv.Itoa(c.Port))
		q.Set("name", c.Name+" · JumpServer")
	}
	// An empty database must preserve an existing connection's database setting.
	if c.Database != "" {
		q.Set("database", c.Database)
	}
	for _, values := range q {
		if len(values[0]) > 4096 {
			return "", errors.New("连接参数过长")
		}
	}
	link := "dbx://connection/new?" + q.Encode()
	if len(link) > 16384 {
		return "", errors.New("连接链接过长")
	}
	return link, nil
}
