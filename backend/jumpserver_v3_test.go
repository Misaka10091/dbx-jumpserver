package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func v3TestSession(t *testing.T) (*plugin, *int) {
	t.Helper()
	probeCalls := 0
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-JMS-ORG") != "org-1" {
			t.Error("wrong organization")
		}
		switch {
		case r.URL.Path == "/api/v1/perms/users/self/assets/" && r.URL.Query().Get("limit") == "1":
			probeCalls++
			fmt.Fprint(w, `{"count":1,"results":[]}`)
		case r.URL.Path == "/api/v1/perms/users/self/assets/":
			if r.URL.Query().Get("search") != "订单" {
				t.Error("search query missing")
			}
			fmt.Fprint(w, `{"count":3,"results":[
				{"id":"asset-1","name":"订单库","address":"10.0.0.1","category":{"value":"database","label":"Database"},"type":{"value":"mysql","label":"MySQL"}},
				{"id":"host-1","name":"应用服务器","category":{"value":"host","label":"Host"},"type":{"value":"linux","label":"Linux"}},
				{"id":"ora-1","name":"Oracle","category":{"value":"database","label":"Database"},"type":{"value":"oracle","label":"Oracle"}}
			]}`)
		case r.URL.Path == "/api/v1/perms/users/self/assets/asset-1/":
			if r.Method != "GET" {
				t.Error("detail must use GET")
			}
			fmt.Fprint(w, `{
				"id":"asset-1","name":"订单库","type":{"value":"mysql","label":"MySQL"},
				"spec_info":{"db_name":"orders"},
				"permed_protocols":[{"name":"ssh","port":22},{"name":"mysql","port":3306}],
				"permed_accounts":[
					{"id":"account-1","alias":"app_reader","name":"只读账号","username":"readonly","actions":[{"value":"connect","label":"Connect"}]},
					{"id":"account-2","alias":"upload_only","name":"仅上传","username":"uploader","actions":[{"value":"upload","label":"Upload"}]}
				]
			}`)
		case r.URL.Path == "/api/v1/terminal/endpoints/smart/":
			if r.URL.Query().Get("protocol") != "mysql" || r.URL.Query().Get("asset_id") != "asset-1" || r.URL.Query().Has("app_id") {
				t.Error("v3 smart endpoint must use asset_id and protocol")
			}
			_ = json.NewEncoder(w).Encode(object{
				"host": "", "mysql_port": 33061, "mariadb_port": 0, "postgresql_port": 0, "sqlserver_port": 0,
			})
		case r.URL.Path == "/api/v1/authentication/connection-token/":
			if r.Method != "POST" || r.Header.Get("Content-Type") != "application/json" {
				t.Error("invalid token method or content type")
			}
			var body object
			_ = json.NewDecoder(r.Body).Decode(&body)
			if text(body["asset"]) != "asset-1" || text(body["account"]) != "app_reader" || text(body["protocol"]) != "mysql" || text(body["connect_method"]) != "db_guide" {
				t.Errorf("unexpected v3 token body: %#v", body)
			}
			if body["type"] != nil || body["system_user"] != nil || body["secret"] != nil {
				t.Errorf("v3 token body contains v2 fields: %#v", body)
			}
			fmt.Fprint(w, `{"id":"server-token-1","value":"server-password-1","date_expired":"2026-11-17T08:00:00Z"}`)
		default:
			t.Errorf("unexpected endpoint %s %s", r.Method, r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(server.Close)
	c, _ := newClient(server.URL, "ak", "sk")
	c.now = func() time.Time { return time.Date(2026, 11, 17, 15, 0, 0, 0, time.FixedZone("CST", 8*3600)) }
	p := newPlugin()
	p.sessions["svc"] = &session{client: c, username: "alice", expireMinutes: 60}
	return p, &probeCalls
}

func TestV3ResourcesAccountsAndMint(t *testing.T) {
	p, probeCalls := v3TestSession(t)
	ctx := context.Background()

	raw, _ := json.Marshal(object{"connectionId": "svc", "orgId": "org-1", "kind": "asset", "search": "订单"})
	res, err := p.handle(ctx, "jumpserver/resources", raw)
	if err != nil {
		t.Fatal(err)
	}
	items := asObject(res)["items"].([]object)
	if len(items) != 2 || text(items[0]["id"]) != "asset-1" || text(items[0]["protocol"]) != "mysql" ||
		text(items[1]["id"]) != "ora-1" || text(items[1]["protocol"]) != "oracle" {
		t.Fatalf("unexpected v3 resources: %#v", items)
	}

	raw, _ = json.Marshal(object{"connectionId": "svc", "orgId": "org-1", "kind": "asset", "resourceId": "asset-1"})
	res, err = p.handle(ctx, "jumpserver/accounts", raw)
	if err != nil {
		t.Fatal(err)
	}
	accounts := asObject(res)["items"].([]object)
	if len(accounts) != 1 {
		t.Fatalf("expected only connectable account, got %#v", accounts)
	}
	account := accounts[0]
	if text(account["id"]) != "account-1" || text(account["name"]) != "只读账号" || text(account["username"]) != "readonly" ||
		text(account["protocol"]) != "mysql" || text(account["database"]) != "orders" {
		t.Fatalf("unexpected v3 account: %#v", account)
	}

	in := selection{ConnectionID: "svc", OrgID: "org-1", Kind: "asset", ResourceID: "asset-1", AccountID: "account-1", Database: "custom_db"}
	raw, _ = json.Marshal(in)
	res, err = p.handle(ctx, "jumpserver/credentials", raw)
	if err != nil {
		t.Fatal(err)
	}
	cred := res.(*credentials)
	serverURL, _ := url.Parse(p.sessions["svc"].client.base.String())
	if cred.Host != serverURL.Hostname() || cred.Port != 33061 {
		t.Fatalf("unexpected v3 endpoint fallback: %#v", cred)
	}
	if cred.Username != "server-token-1" || cred.Password != "server-password-1" || cred.Type != "mysql" ||
		cred.Name != "订单库" || cred.Database != "custom_db" || cred.ExpiresAt != "2026-11-17T08:00:00Z" {
		t.Fatalf("unexpected v3 credentials: %#v", cred)
	}
	if *probeCalls != 1 {
		t.Fatalf("flavor probe should be cached per session, calls=%d", *probeCalls)
	}

	in.AccountID = "account-2"
	raw, _ = json.Marshal(in)
	if _, err = p.handle(ctx, "jumpserver/credentials", raw); err == nil || !strings.Contains(err.Error(), "连接权限") {
		t.Fatalf("account without connect action must be rejected: %v", err)
	}

	// Kind=application is not part of JumpServer v3.10 permissions API.
	raw, _ = json.Marshal(object{"connectionId": "svc", "orgId": "org-1", "kind": "application"})
	if _, err = p.handle(ctx, "jumpserver/resources", raw); err == nil || !strings.Contains(err.Error(), "不支持应用") {
		t.Fatalf("application kind must be rejected on v3: %v", err)
	}
}

func TestV3RedisMintUsesTokenIDAndValueAsPassword(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/perms/users/self/assets/":
			fmt.Fprint(w, `{"count":0,"results":[]}`)
		case "/api/v1/perms/users/self/assets/redis-1/":
			fmt.Fprint(w, `{
				"id":"redis-1","name":"缓存库","type":{"value":"redis","label":"Redis"},
				"permed_protocols":[{"name":"redis","port":6379}],
				"permed_accounts":[{"id":"acc-1","alias":"default","name":"默认账号","username":"","actions":[{"value":"connect","label":"Connect"}]}]
			}`)
		case "/api/v1/terminal/endpoints/smart/":
			if r.URL.Query().Get("protocol") != "redis" || r.URL.Query().Get("asset_id") != "redis-1" {
				t.Error("wrong redis smart query")
			}
			fmt.Fprint(w, `{"host":"cache.proxy","redis_port":6379}`)
		case "/api/v1/authentication/connection-token/":
			var body object
			_ = json.NewDecoder(r.Body).Decode(&body)
			if text(body["asset"]) != "redis-1" || text(body["account"]) != "default" || text(body["protocol"]) != "redis" {
				t.Errorf("unexpected redis token body: %#v", body)
			}
			fmt.Fprint(w, `{"id":"redis-token-id","value":"redis-token-value","date_expired":"2026-11-17T08:00:00Z"}`)
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	c, _ := newClient(server.URL, "ak", "sk")
	c.now = func() time.Time { return time.Date(2026, 11, 17, 15, 0, 0, 0, time.FixedZone("CST", 8*3600)) }
	s := &session{client: c, username: "alice", expireMinutes: 60}
	cred, err := s.mint(context.Background(), selection{
		OrgID: "org-1", Kind: "asset", ResourceID: "redis-1", AccountID: "acc-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if cred.Type != "redis" || cred.Username != "" || cred.Password != "redis-token-id@redis-token-value" || cred.Host != "cache.proxy" || cred.Port != 6379 || cred.Name != "缓存库" {
		t.Fatalf("unexpected redis credentials: %#v", cred)
	}
	link, err := newConnectionLink(*cred)
	if err != nil {
		t.Fatal(err)
	}
	parsed, _ := url.Parse(link)
	q := parsed.Query()
	if q.Get("type") != "redis" || q.Get("user") != "" || q.Get("password") != "redis-token-id@redis-token-value" || q.Get("host") != "cache.proxy" || q.Get("port") != "6379" {
		t.Fatalf("unexpected redis DBX link query: %v", q)
	}
}

func TestConfiguredAPIVersionSkipsDetectionRequest(t *testing.T) {
	for _, tc := range []struct {
		config string
		want   apiFlavor
	}{
		{"v2", flavorV2},
		{"v3", flavorV3},
		{" V3 ", flavorV3},
	} {
		raw := json.RawMessage(`{"connection":{"id":"service","host":"https://jumpserver.example.com","external_config":{"api_version":` + fmt.Sprintf("%q", tc.config) + `},"connection_secrets":{"access_key":"ak","secret_key":"sk"}}}`)
		_, s, err := parseSession(raw)
		if err != nil {
			t.Fatal(err)
		}
		requests := 0
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			requests++
			w.WriteHeader(500)
		}))
		defer server.Close()
		c, _ := newClient(server.URL, "ak", "sk")
		s.client = c
		got, err := s.detectFlavor(context.Background(), "org-1")
		if err != nil || got != tc.want || requests != 0 {
			t.Fatalf("configured version %q: got=%v err=%v requests=%d", tc.config, got, err, requests)
		}
	}

	raw := json.RawMessage(`{"connection":{"id":"service","host":"https://jumpserver.example.com","external_config":{"api_version":"v4"},"connection_secrets":{"access_key":"ak","secret_key":"sk"}}}`)
	if _, _, err := parseSession(raw); err == nil || !strings.Contains(err.Error(), "不支持") {
		t.Fatalf("unsupported api version must be rejected: %v", err)
	}
	raw = json.RawMessage(`{"connection":{"id":"service","host":"https://jumpserver.example.com","external_config":{},"connection_secrets":{"access_key":"ak","secret_key":"sk"}}}`)
	_, s, err := parseSession(raw)
	if err != nil || s.apiVersion != "auto" {
		t.Fatalf("missing api version should default to auto: %v", err)
	}
}

func TestDBTypeMappingsAndUnifiedMagnusPort(t *testing.T) {
	for protocol, want := range map[string]string{
		"mysql": "mysql", "mariadb": "mysql", "postgresql": "postgres",
		"sqlserver": "sqlserver", "redis": "redis", "mongodb": "mongodb",
		"oracle": "oracle", "db2": "db2", "clickhouse": "clickhouse", "dameng": "dameng",
	} {
		if got := dbType(protocol); got != want {
			t.Errorf("dbType(%q)=%q, want %q", protocol, got, want)
		}
	}

	// Newer JumpServer versions expose one unified magnus_port for all proxy protocols.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"host":"proxy.test","magnus_port":5525}`)
	}))
	defer server.Close()
	c, _ := newClient(server.URL, "ak", "sk")
	host, port, err := c.databaseEndpoint(context.Background(), "org-1", "asset", "asset-1", "mongodb")
	if err != nil || host != "proxy.test" || port != 5525 {
		t.Fatalf("unified magnus_port failed: host=%s port=%d err=%v", host, port, err)
	}

	// JumpServer v3.10.5 has no MongoDB proxy port; report a clear error.
	legacy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"host":"proxy.test","mysql_port":33061,"redis_port":63790}`)
	}))
	defer legacy.Close()
	c2, _ := newClient(legacy.URL, "ak", "sk")
	if _, _, err := c2.databaseEndpoint(context.Background(), "org-1", "asset", "asset-1", "mongodb"); err == nil || !strings.Contains(err.Error(), "不支持此数据库类型") {
		t.Fatalf("expected clear MongoDB unsupported error, got %v", err)
	}
}

func TestV3SmartEndpointProtocolPorts(t *testing.T) {
	for _, tc := range []struct {
		protocol string
		key      string
		port     int
	}{
		{"mysql", "mysql_port", 33060},
		{"mariadb", "mariadb_port", 33061},
		{"postgresql", "postgresql_port", 54320},
		{"sqlserver", "sqlserver_port", 14330},
		{"redis", "redis_port", 6379},
	} {
		t.Run(tc.protocol, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/api/v1/terminal/endpoints/smart/" {
					t.Errorf("unexpected path %s", r.URL.Path)
				}
				if r.URL.Query().Get("protocol") != tc.protocol || r.URL.Query().Get("asset_id") != "asset-1" {
					t.Error("wrong smart query")
				}
				fmt.Fprintf(w, `{"host":"","mysql_port":0,"mariadb_port":0,"postgresql_port":0,"sqlserver_port":0,"redis_port":0,%q:%d}`, tc.key, tc.port)
			}))
			defer server.Close()
			c, _ := newClient(server.URL, "ak", "sk")
			host, port, err := c.databaseEndpoint(context.Background(), "org-1", "asset", "asset-1", tc.protocol)
			if err != nil {
				t.Fatal(err)
			}
			serverURL, _ := url.Parse(server.URL)
			if host != serverURL.Hostname() || port != tc.port {
				t.Fatalf("unexpected endpoint %s:%d", host, port)
			}
		})
	}
}
