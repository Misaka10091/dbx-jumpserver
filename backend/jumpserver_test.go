package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestSignatureUsesExactEncodedRequestAndGMT(t *testing.T) {
	u := "https://example.test/api/v1/perms/users/applications/?" + url.Values{"search": {"数据库 + /"}, "offset": {"100"}}.Encode()
	req, _ := http.NewRequest("GET", u, nil)
	now := time.Date(2026, 11, 17, 15, 0, 0, 0, time.FixedZone("CST", 8*3600))
	signHeaders(req, "ak", "secret", "org", now)
	canonical := "(request-target): get " + req.URL.RequestURI() + "\naccept: application/json\ndate: Tue, 17 Nov 2026 07:00:00 GMT"
	mac := hmac.New(sha256.New, []byte("secret"))
	_, _ = mac.Write([]byte(canonical))
	want := `Signature keyId="ak",algorithm="hmac-sha256",headers="(request-target) accept date",signature="` + base64.StdEncoding.EncodeToString(mac.Sum(nil)) + `"`
	if req.Header.Get("Authorization") != want {
		t.Fatal("signature does not cover the exact URI and RFC 1123 UTC date")
	}
	if req.Header.Get("Accept") != "application/json" || req.Header.Get("X-JMS-ORG") != "org" {
		t.Fatal("missing signed accept or organization")
	}
}

func TestClientPathNormalizationAndRedirectRefusal(t *testing.T) {
	for _, path := range []string{"", "/api", "/api/v1", "/api/v1/"} {
		c, err := newClient("https://example.test"+path, "ak", "sk")
		if err != nil {
			t.Fatal(err)
		}
		if c.base.Path != "/api/v1" {
			t.Fatal(c.base.Path)
		}
	}
	for _, endpoint := range []string{"http://example.test", "https://ak:sk@example.test", "https://example.test?secret=x", "file:///tmp/api"} {
		if _, err := newClient(endpoint, "ak", "sk"); err == nil {
			t.Fatalf("accepted %s", endpoint)
		}
	}
	followed := false
	dest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { followed = true; fmt.Fprint(w, `{}`) }))
	defer dest.Close()
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, dest.URL, 302) }))
	defer source.Close()
	c, _ := newClient(source.URL, "ak", "sk")
	_, err := c.profile(context.Background(), "")
	if err == nil || followed {
		t.Fatal("redirect was followed with signed credentials")
	}
}

func TestPaginationSupportsArraysWrappedAssetsAndUntrustedNext(t *testing.T) {
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		if r.Header.Get("X-JMS-ORG") != "org" {
			t.Error("organization omitted")
		}
		if r.URL.Query().Get("offset") == "0" {
			fmt.Fprint(w, `{"count":101,"next":"https://attacker.invalid/steal","results":[{"asset":{"id":"first","name":"db"}}]}`)
		} else {
			fmt.Fprint(w, `{"count":101,"next":null,"results":[{"asset":{"id":"last"}}]}`)
		}
	}))
	defer server.Close()
	c, _ := newClient(server.URL, "ak", "sk")
	items, err := c.list(context.Background(), "/perms/users/assets/", "org", nil)
	if err != nil || len(items) != 2 || items[0]["id"] != "first" || requests != 2 {
		t.Fatalf("unexpected list: %#v %v requests=%d", items, err, requests)
	}
	array := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `[{"id":"account"}]`) }))
	defer array.Close()
	c, _ = newClient(array.URL, "ak", "sk")
	items, err = c.list(context.Background(), "/accounts/", "org", nil)
	if err != nil || len(items) != 1 {
		t.Fatal(items, err)
	}
}

func TestRepeatedPaginationFailsInsteadOfLooping(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"count":1000,"results":[{"id":"same"}]}`)
	}))
	defer server.Close()
	c, _ := newClient(server.URL, "ak", "sk")
	if _, err := c.list(context.Background(), "/assets/", "org", nil); err == nil {
		t.Fatal("duplicate pages accepted")
	}
}

type apiScenario struct {
	expiry      string
	endpoint    object
	smartStatus int
}

func testSession(t *testing.T, accountProtocol string, scenarios ...apiScenario) (*session, *[]object) {
	t.Helper()
	var scenario apiScenario
	if len(scenarios) != 0 {
		scenario = scenarios[0]
	}
	bodies := []object{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-JMS-ORG") != "org-1" {
			t.Error("wrong organization")
		}
		switch r.URL.Path {
		case "/api/v1/perms/users/applications/":
			fmt.Fprint(w, `{"count":1,"results":[{"id":"db-1","name":"订单数据库","type":"mysql"}]}`)
		case "/api/v1/perms/users/applications/db-1/system-users/":
			fmt.Fprintf(w, `[{"id":"account-1","username":"readonly","protocol":%q}]`, accountProtocol)
		case "/api/v1/terminal/endpoints/smart/":
			if r.URL.Query().Get("protocol") != accountProtocol || r.URL.Query().Get("app_id") != "db-1" || r.URL.Query().Has("asset_id") {
				t.Error("smart endpoint must use the selected application's ID and account protocol")
			}
			if scenario.smartStatus != 0 {
				w.WriteHeader(scenario.smartStatus)
				return
			}
			endpoint := scenario.endpoint
			if endpoint == nil {
				endpoint = object{"host": "proxy.test", "magnus_listen_db_port": "33061", "ssh_port": 2222}
			}
			_ = json.NewEncoder(w).Encode(endpoint)
		case "/api/v1/authentication/connection-token/":
			if r.Method != "POST" || r.Header.Get("Content-Type") != "application/json" {
				t.Error("invalid token method or content type")
			}
			var body object
			_ = json.NewDecoder(r.Body).Decode(&body)
			bodies = append(bodies, body)
			expiry := body["date_expired"]
			if scenario.expiry != "" {
				expiry = scenario.expiry
			}
			_ = json.NewEncoder(w).Encode(object{"id": body["id"], "date_expired": expiry, "is_valid": true})
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(server.Close)
	c, _ := newClient(server.URL, "ak", "sk")
	c.now = func() time.Time { return time.Date(2026, 11, 17, 15, 0, 0, 0, time.FixedZone("CST", 8*3600)) }
	return &session{client: c, username: "alice", expireMinutes: 60}, &bodies
}
func validSelection() selection {
	return selection{OrgID: "org-1", Kind: "application", ResourceID: "db-1", AccountID: "account-1"}
}

func TestMintVerifiesPermissionsAndUsesUTCWithRandomSecrets(t *testing.T) {
	s, bodies := testSession(t, "mysql")
	c, err := s.mint(context.Background(), validSelection())
	if err != nil {
		t.Fatal(err)
	}
	if c.ExpiresAt != "2026-11-17T08:00:00Z" {
		t.Fatal(c.ExpiresAt)
	}
	body := (*bodies)[0]
	if body["type"] != "application" || body["application"] != "db-1" || body["system_user"] != "account-1" || body["asset"] != nil {
		t.Fatal("incorrect resource type", body)
	}
	if c.Username != text(body["id"]) || len(c.Password) < 32 || c.Host != "proxy.test" {
		t.Fatal("incorrect proxy credentials")
	}
	next, err := s.mint(context.Background(), validSelection())
	if err != nil {
		t.Fatal(err)
	}
	if next.Username == c.Username || next.Password == c.Password {
		t.Fatal("credentials were reused")
	}
	in := validSelection()
	in.AccountID = "revoked"
	if _, err = s.mint(context.Background(), in); err == nil {
		t.Fatal("revoked account accepted")
	}
	if len(*bodies) != 2 {
		t.Fatal("token was minted for a revoked account")
	}
}

func TestProtocolMismatchDoesNotMintToken(t *testing.T) {
	s, bodies := testSession(t, "mysql")
	in := validSelection()
	in.TargetID = "saved"
	in.TargetType = "postgres"
	if _, err := s.mint(context.Background(), in); err == nil {
		t.Fatal("mismatched database type accepted")
	}
	if len(*bodies) != 0 {
		t.Fatal("token created before target validation")
	}
}

func TestNewConnectionLinkEncodesFields(t *testing.T) {
	c := credentials{Host: "proxy.test", Port: 33061, Username: "token id +&", Password: " secret+&= ", Type: "mysql", Name: "Orders"}
	link, err := newConnectionLink(c)
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(link)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	if u.Scheme != "dbx" || u.Host != "connection" || u.Path != "/new" || q.Has("id") {
		t.Fatal("new-connection link invalid")
	}
	if q.Get("type") != c.Type || q.Get("host") != c.Host || q.Get("port") != "33061" || q.Get("name") != "Orders · JumpServer" || q.Has("database") {
		t.Fatal("new-connection fields were not encoded correctly")
	}
	if q.Get("password") != c.Password || q.Get("user") != c.Username {
		t.Fatal("credentials were trimmed or incorrectly encoded")
	}
}

func TestErrorsNeverEchoServerSecrets(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(401)
		fmt.Fprint(w, `{"secret":"DO_NOT_LEAK"}`)
	}))
	defer server.Close()
	c, _ := newClient(server.URL, "ak", "sk")
	_, err := c.profile(context.Background(), "")
	if err == nil || strings.Contains(err.Error(), "DO_NOT_LEAK") {
		t.Fatal("server error leaked secrets")
	}
}

func TestRPCInitializationAndMissingSession(t *testing.T) {
	input := strings.NewReader("{bad}\n" + `{"jsonrpc":"2.0","id":1,"method":"plugin/initialize","params":{"host":{"protocolVersions":[1]}}}` + "\n" + `{"jsonrpc":"2.0","id":2,"method":"jumpserver/profile","params":{"connectionId":"missing"}}` + "\n")
	var output bytes.Buffer
	if err := serve(input, &output, newPlugin()); err != nil {
		t.Fatal(err)
	}
	scanner := json.NewDecoder(&output)
	results := map[string]object{}
	for scanner.More() {
		var row object
		if err := scanner.Decode(&row); err != nil {
			t.Fatal(err)
		}
		results[fmt.Sprint(row["id"])] = row
	}
	result := asObject(results["1"]["result"])
	if text(asObject(result["plugin"])["id"]) != pluginID {
		t.Fatal("sidecar identity mismatch")
	}
	if result["capabilities"] == nil {
		t.Fatal("capabilities must be an array")
	}
	if asObject(results["2"]["error"]) == nil {
		t.Fatal("disconnected session accepted")
	}
}

func TestProfileFallsBackToOrganizationsEndpoint(t *testing.T) {
	called := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/users/profile/":
			fmt.Fprint(w, `{"username":"alice"}`)
		case "/api/v1/orgs/orgs/":
			called = true
			fmt.Fprint(w, `{"count":2,"results":[{"id":"org-a","name":"研发组织"},{"id":"org-b"}]}`)
		case "/api/v1/perms/users/assets/":
			// Version probe: this scenario runs against a v3 server.
			fmt.Fprint(w, `{"count":0,"results":[]}`)
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	c, _ := newClient(server.URL, "ak", "sk")
	p := newPlugin()
	p.sessions["svc"] = &session{client: c, username: "alice", expireMinutes: 60}
	raw, _ := json.Marshal(object{"connectionId": "svc"})
	result, err := p.handle(context.Background(), "jumpserver/profile", raw)
	if err != nil {
		t.Fatal(err)
	}
	orgs, _ := asObject(result)["organizations"].([]object)
	if !called || len(orgs) != 2 || orgs[0]["id"] != "org-a" || orgs[0]["name"] != "研发组织" || orgs[1]["name"] != "org-b" {
		t.Fatalf("organization fallback failed: %#v", orgs)
	}
}

func TestProfilePrefersWorkbenchOrgsAndKeepsEmptyListOnFallbackFailure(t *testing.T) {
	fallbackCalls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/users/profile/":
			fmt.Fprint(w, `{"username":"alice","workbench_orgs":[{"id":"root","name":"所有组织"}]}`)
		case "/api/v1/orgs/orgs/":
			fallbackCalls++
			w.WriteHeader(403)
		default:
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	c, _ := newClient(server.URL, "ak", "sk")
	p := newPlugin()
	p.sessions["svc"] = &session{client: c, username: "alice", expireMinutes: 60}
	raw, _ := json.Marshal(object{"connectionId": "svc"})
	result, err := p.handle(context.Background(), "jumpserver/profile", raw)
	if err != nil {
		t.Fatal(err)
	}
	orgs, _ := asObject(result)["organizations"].([]object)
	if fallbackCalls != 0 || len(orgs) != 1 || orgs[0]["id"] != "root" {
		t.Fatalf("workbench_orgs must win without a fallback call: %#v", orgs)
	}
	// Without workbench_orgs and with a failing fallback the list stays empty
	// instead of failing, so the workbench can offer manual organization entry.
	empty := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/users/profile/" {
			fmt.Fprint(w, `{"username":"alice"}`)
			return
		}
		w.WriteHeader(403)
	}))
	defer empty.Close()
	c2, _ := newClient(empty.URL, "ak", "sk")
	p.sessions["svc2"] = &session{client: c2, username: "alice", expireMinutes: 60}
	raw, _ = json.Marshal(object{"connectionId": "svc2"})
	result, err = p.handle(context.Background(), "jumpserver/profile", raw)
	if err != nil {
		t.Fatal(err)
	}
	if orgs, ok := asObject(result)["organizations"].([]object); !ok || len(orgs) != 0 {
		t.Fatalf("failed fallback must keep an empty organization list: %#v", orgs)
	}
}

func TestProfileUsesConsoleAndAuditOrganizations(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/users/profile/":
			fmt.Fprint(w, `{"username":"alice","console_orgs":[{"id":"org-c","name":"控制台组织"}],"audit_orgs":[{"id":"org-a","name":"审计组织"}]}`)
		case "/api/v1/perms/users/assets/":
			fmt.Fprint(w, `{"count":0,"results":[]}`)
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	c, _ := newClient(server.URL, "ak", "sk")
	p := newPlugin()
	p.sessions["svc"] = &session{client: c, username: "alice", expireMinutes: 60}
	raw, _ := json.Marshal(object{"connectionId": "svc"})
	result, err := p.handle(context.Background(), "jumpserver/profile", raw)
	if err != nil {
		t.Fatal(err)
	}
	orgs, _ := asObject(result)["organizations"].([]object)
	if len(orgs) != 2 || orgs[0]["id"] != "org-c" || orgs[1]["id"] != "org-a" || orgs[1]["name"] != "审计组织" {
		t.Fatalf("console/audit organizations not used: %#v", orgs)
	}
}

func TestProfileResolvesV4OrgRolesThroughCurrentEndpoint(t *testing.T) {
	names := map[string]string{"org-a": "研发组织", "org-b": "生产组织"}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/users/profile/":
			fmt.Fprint(w, `{"username":"alice","org_roles":["org-a","org-b"]}`)
		case "/api/v1/orgs/orgs/":
			// v4 builds may not expose the organization list endpoint.
			w.WriteHeader(403)
		case "/api/v1/perms/users/assets/":
			// Route missing with an HTML page: the probe selects the v4 layout.
			w.Header().Set("Content-Type", "text/html")
			w.WriteHeader(404)
			fmt.Fprint(w, `<!DOCTYPE html><html><body>Not found</body></html>`)
		case "/api/v1/orgs/orgs/current/":
			org := r.Header.Get("X-JMS-ORG")
			name, ok := names[org]
			if !ok {
				w.WriteHeader(403)
				return
			}
			fmt.Fprintf(w, `{"id":%q,"name":%q}`, org, name)
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	c, _ := newClient(server.URL, "ak", "sk")
	p := newPlugin()
	p.sessions["svc"] = &session{client: c, username: "alice", expireMinutes: 60}
	raw, _ := json.Marshal(object{"connectionId": "svc"})
	result, err := p.handle(context.Background(), "jumpserver/profile", raw)
	if err != nil {
		t.Fatal(err)
	}
	orgs, _ := asObject(result)["organizations"].([]object)
	if len(orgs) != 2 || orgs[0]["id"] != "org-a" || orgs[0]["name"] != "研发组织" || orgs[1]["name"] != "生产组织" {
		t.Fatalf("v4 org_roles were not resolved through current endpoint: %#v", orgs)
	}
}

func TestProfileKeepsConfiguredOrganizationWhenServerListsNothing(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/users/profile/":
			fmt.Fprint(w, `{"username":"alice"}`)
		case "/api/v1/orgs/orgs/current/":
			org := r.Header.Get("X-JMS-ORG")
			fmt.Fprintf(w, `{"id":%q,"name":"初始组织"}`, org)
		default:
			w.WriteHeader(403)
		}
	}))
	defer server.Close()
	c, _ := newClient(server.URL, "ak", "sk")
	p := newPlugin()
	p.sessions["svc"] = &session{client: c, username: "alice", expireMinutes: 60, orgID: "org-init"}
	raw, _ := json.Marshal(object{"connectionId": "svc"})
	result, err := p.handle(context.Background(), "jumpserver/profile", raw)
	if err != nil {
		t.Fatal(err)
	}
	orgs, _ := asObject(result)["organizations"].([]object)
	if len(orgs) != 1 || orgs[0]["id"] != "org-init" || orgs[0]["name"] != "初始组织" {
		t.Fatalf("configured organization missing from the list: %#v", orgs)
	}
}

func TestParseSessionKeepsOnlyValidConfiguredOrgID(t *testing.T) {
	template := `{"connection":{"id":"service","host":"https://jumpserver.example.com","external_config":{"org_id":%q},"connection_secrets":{"access_key":"ak","secret_key":"sk"}}}`
	for value, expected := range map[string]string{
		"00000000-0000-0000-0000-000000000002": "00000000-0000-0000-0000-000000000002",
		"":                                     "",
		"bad org id!":                          "",
	} {
		_, saved, err := parseSession(json.RawMessage(fmt.Sprintf(template, value)))
		if err != nil || saved.orgID != expected {
			t.Fatalf("configured org %q: got %q err=%v", value, saved.orgID, err)
		}
	}
}

func TestFillOpensOnlyGeneratedLocalDBXURL(t *testing.T) {
	s, bodies := testSession(t, "mysql")
	p := newPlugin()
	p.sessions["profile"] = s
	opened := ""
	p.open = func(link string) error { opened = link; return nil }
	in := validSelection()
	in.ConnectionID = "profile"
	in.TargetID = "saved-id"
	in.TargetType = "mysql"
	raw, _ := json.Marshal(in)
	if _, err := p.handle(context.Background(), "jumpserver/fill", raw); err == nil || opened != "" || len(*bodies) != 0 {
		t.Fatal("existing connection must use the host editor")
	}
	in.TargetID = ""
	raw, _ = json.Marshal(in)
	result, err := p.handle(context.Background(), "jumpserver/fill", raw)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(opened, "dbx://connection/new?") {
		t.Fatal("non DBX URL opened")
	}
	openedURL, err := url.Parse(opened)
	if err != nil {
		t.Fatal(err)
	}
	query := openedURL.Query()
	if len(*bodies) != 1 || query.Get("user") != text((*bodies)[0]["id"]) {
		t.Fatal("DBX must receive the raw ConnectionToken ID as its username")
	}
	encoded, _ := json.Marshal(result)
	if bytes.Contains(encoded, []byte("password")) || bytes.Contains(encoded, []byte(query.Get("user"))) || bytes.Contains(encoded, []byte(query.Get("password"))) {
		t.Fatal("fill result exposed credentials")
	}
}

// v4Session serves the layout verified against a JumpServer v4 community
// instance: the v3 permission routes are absent, assets are listed per user and
// accounts arrive as {"value": ...} choice objects.
func v4Session(t *testing.T, actions string, tokenResponse ...string) (*session, *[]object) {
	t.Helper()
	bodies := []object{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-JMS-ORG") != "org-1" {
			t.Error("v4 requests must stay scoped to the selected organization")
		}
		switch {
		case r.URL.Path == "/api/v1/perms/users/assets/":
			w.Header().Set("Content-Type", "text/html")
			w.WriteHeader(404)
			fmt.Fprint(w, `<!DOCTYPE html><html><body>Not found</body></html>`)
		case r.URL.Path == "/api/v1/users/profile/":
			fmt.Fprint(w, `{"id":"user-1","username":"alice"}`)
		case r.URL.Path == "/api/v1/perms/users/self/assets/":
			if r.URL.Query().Get("id") != "db-1" {
				t.Error("v4 must confirm the selected resource through an id filter")
			}
			fmt.Fprint(w, `{"count":1,"results":[{"id":"db-1","name":"订单数据库","type":{"value":"mysql","label":"MySQL"}}]}`)
		case r.URL.Path == "/api/v1/perms/users/self/assets/db-1/":
			fmt.Fprintf(w, `{"id":"db-1","name":"订单数据库","permed_protocols":[{"name":"ssh","port":22},{"name":"mysql","port":3306}],"permed_accounts":[{"id":"account-1","name":"root","username":"root","actions":[%s]}]}`, actions)
		case r.URL.Path == "/api/v1/terminal/endpoints/smart/":
			if r.URL.Query().Get("asset_id") != "db-1" || r.URL.Query().Get("protocol") != "mysql" {
				t.Error("smart endpoint must use the selected asset and its database protocol")
			}
			fmt.Fprint(w, `{"host":"proxy.test","magnus_port":5525,"ssh_port":2222}`)
		case r.URL.Path == "/api/v1/authentication/connection-token/" && r.Method == "POST":
			var body object
			_ = json.NewDecoder(r.Body).Decode(&body)
			bodies = append(bodies, body)
			resp := `{"id":"token-1","value":"server-issued-secret","is_expired":false,"date_expired":"2026-11-17 16:00:00 +0800"}`
			if len(tokenResponse) != 0 {
				resp = tokenResponse[0]
			}
			fmt.Fprint(w, resp)
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(server.Close)
	c, err := newClient(server.URL, "ak", "sk")
	if err != nil {
		t.Fatal(err)
	}
	c.now = func() time.Time { return time.Date(2026, 11, 17, 15, 0, 0, 0, time.FixedZone("CST", 8*3600)) }
	return &session{client: c, username: "alice", expireMinutes: 60}, &bodies
}

func connectV4(t *testing.T, s *session) {
	t.Helper()
	if _, err := s.client.profile(context.Background(), "org-1"); err != nil {
		t.Fatal(err)
	}
	s.client.detectAPIVersion(context.Background(), "org-1")
	if !s.client.v4 {
		t.Fatal("missing v3 route must select the v4 layout")
	}
}

func TestV4RouteDetectionUsesSelfAndPreservesLegacyRoutes(t *testing.T) {
	s, _ := v4Session(t, `{"value":"connect"}`)
	connectV4(t, s)
	path, err := s.client.resourcePath("asset")
	if err != nil || path != "/perms/users/self/assets/" {
		t.Fatal("incorrect v4 resource route", path, err)
	}
	if _, err := s.client.resourcePath("application"); err == nil {
		t.Fatal("application publication must not be offered on a v4 community server")
	}
	// The v3 layout keeps its original routes and still supports applications.
	v3 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"count":0,"results":[]}`)
	}))
	defer v3.Close()
	c, _ := newClient(v3.URL, "ak", "sk")
	c.detectAPIVersion(context.Background(), "org-1")
	if c.v4 || !c.probed {
		t.Fatal("v3 server misdetected")
	}
	if path, err := c.resourcePath("asset"); err != nil || path != "/perms/users/assets/" {
		t.Fatal("legacy asset route changed", path, err)
	}
	if path, err := c.resourcePath("application"); err != nil || path != "/perms/users/applications/" {
		t.Fatal("v3 application route changed", path, err)
	}
}

func TestV31022MyAssetsUsesSelfForListAndDetails(t *testing.T) {
	for _, id := range []string{"12345678-1234-4000-8000-123456789012", ""} {
		t.Run("profile-id-"+id, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" || r.Header.Get("X-JMS-ORG") != "org-1" || r.Header.Get("Authorization") == "" {
					t.Error("expected signed GET for the selected organization")
				}
				switch r.URL.Path {
				case "/api/v1/users/profile/":
					fmt.Fprintf(w, `{"id":%q,"username":"alice"}`, id)
				case "/api/v1/perms/users/assets/":
					http.NotFound(w, r)
				case "/api/v1/perms/users/self/assets/":
					if r.URL.Query().Get("search") != "orders" || r.URL.Query().Get("limit") != "100" {
						t.Error("search and pagination must be preserved")
					}
					fmt.Fprint(w, `{"count":1,"results":[{"id":"db-1","name":"orders","type":{"value":"mysql"}}]}`)
				case "/api/v1/perms/users/self/assets/db-1/":
					fmt.Fprint(w, `{"permed_protocols":[{"name":"mysql"}],"permed_accounts":[{"id":"acc-1","alias":"dbrole","actions":[{"value":"connect"}]}]}`)
				default:
					t.Errorf("should only request the current user's assets, got %s", r.URL.Path)
					w.WriteHeader(http.StatusForbidden)
				}
			}))
			defer server.Close()
			c, err := newClient(server.URL, "ak", "sk")
			if err != nil {
				t.Fatal(err)
			}
			ctx := context.Background()
			if _, err := c.profile(ctx, "org-1"); err != nil {
				t.Fatal(err)
			}
			c.detectAPIVersion(ctx, "org-1")
			p := newPlugin()
			p.sessions["svc"] = &session{client: c}
			raw := json.RawMessage(`{"connectionId":"svc","orgId":"org-1","kind":"asset","search":"orders","resourceId":"db-1"}`)
			for _, tc := range []struct{ method, id string }{{"jumpserver/resources", "db-1"}, {"jumpserver/accounts", "acc-1"}} {
				result, err := p.handle(ctx, tc.method, raw)
				if err != nil {
					t.Fatal(err)
				}
				rows, _ := asObject(result)["items"].([]object)
				if len(rows) != 1 || rows[0]["id"] != tc.id || rows[0]["protocol"] != "mysql" {
					t.Fatalf("%s returned %v", tc.method, rows)
				}
			}
		})
	}
}

func TestSelfAssetsForbiddenStopsBeforeMint(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/api/v1/perms/users/self/assets/" || r.URL.Query().Get("id") != "db-1" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
		}
		http.Error(w, "hidden server detail", http.StatusForbidden)
	}))
	defer server.Close()
	c, err := newClient(server.URL, "ak", "sk")
	if err != nil {
		t.Fatal(err)
	}
	c.v4, c.probed = true, true
	s := &session{client: c}
	_, err = s.mint(context.Background(), selection{OrgID: "org-1", Kind: "asset", ResourceID: "db-1", AccountID: "acc-1"})
	if err == nil || !strings.Contains(err.Error(), "/perms/users/self/assets/：HTTP 403") || strings.Contains(err.Error(), "hidden server detail") {
		t.Fatalf("expected a redacted 403 from the self route, got %v", err)
	}
}

func TestV4MintUsesAccountIDServerSecretAndMagnusPort(t *testing.T) {
	s, bodies := v4Session(t, `{"value":"connect","label":"Connect"},{"value":"download","label":"Download"}`)
	connectV4(t, s)
	c, err := s.mint(context.Background(), selection{OrgID: "org-1", Kind: "asset", ResourceID: "db-1", AccountID: "account-1"})
	if err != nil {
		t.Fatal(err)
	}
	if c.Username != "token-1" || c.Password != "server-issued-secret" {
		t.Fatal("v4 must use the server-issued token ID and value", c)
	}
	if c.Host != "proxy.test" || c.Port != 5525 || c.Type != "mysql" {
		t.Fatal("v4 proxy port must come from magnus_port", c)
	}
	if c.ExpiresAt != "2026-11-17T08:00:00Z" {
		t.Fatal("localized v4 expiry must be normalized", c.ExpiresAt)
	}
	body := (*bodies)[0]
	if body["account"] != "account-1" || body["asset"] != "db-1" || body["protocol"] != "mysql" || body["org_id"] != "org-1" {
		t.Fatal("incorrect v4 token body", body)
	}
	if number(body["expire_time"]) != 3600 || body["is_reusable"] != false || text(body["connect_method"]) != "native" {
		t.Fatal("v4 requires expire_time, is_reusable and connect_method", body)
	}
	if body["type"] != nil || body["system_user"] != nil || body["secret"] != nil {
		t.Fatal("v3-only fields must not be sent to v4", body)
	}
}

func TestV4AccountWithoutConnectActionIsRejected(t *testing.T) {
	s, bodies := v4Session(t, `{"value":"download","label":"Download"}`)
	connectV4(t, s)
	if _, err := s.mint(context.Background(), selection{OrgID: "org-1", Kind: "asset", ResourceID: "db-1", AccountID: "account-1"}); err == nil {
		t.Fatal("account without connect permission accepted")
	}
	if len(*bodies) != 0 {
		t.Fatal("token minted for an unusable account")
	}
}

func TestV4ExpiredTokenIsRejected(t *testing.T) {
	s, bodies := v4Session(t, `{"value":"connect"}`, `{"id":"token-1","value":"secret","is_expired":true}`)
	connectV4(t, s)
	if _, err := s.mint(context.Background(), selection{OrgID: "org-1", Kind: "asset", ResourceID: "db-1", AccountID: "account-1"}); err == nil || !strings.Contains(err.Error(), "已过期") {
		t.Fatal("expired token accepted", err)
	}
	if len(*bodies) != 1 {
		t.Fatal("the token must still have been requested once")
	}
}

func TestV4MissingSecretDoesNotFillCredentials(t *testing.T) {
	s, bodies := v4Session(t, `{"value":"connect"}`, `{"id":"token-1","is_expired":false}`)
	connectV4(t, s)
	if _, err := s.mint(context.Background(), selection{OrgID: "org-1", Kind: "asset", ResourceID: "db-1", AccountID: "account-1"}); err == nil || !strings.Contains(err.Error(), "未返回令牌密钥") {
		t.Fatal("missing v4 secret accepted", err)
	}
	if len(*bodies) != 1 {
		t.Fatal("token must be requested once")
	}
}

// v31024Session mocks a v3.10.24 server: modern routes, account aliases that
// equal the account name, and per-protocol proxy ports (mysql_port).
func v31024Session(t *testing.T, permedAccount string) (*session, *[]object) {
	t.Helper()
	bodies := []object{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-JMS-ORG") != "org-1" {
			t.Error("wrong organization")
		}
		switch r.URL.Path {
		case "/api/v1/perms/users/assets/":
			w.Header().Set("Content-Type", "text/html")
			w.WriteHeader(404)
			fmt.Fprint(w, `<!DOCTYPE html><html><body>Not found</body></html>`)
		case "/api/v1/users/profile/":
			fmt.Fprint(w, `{"id":"user-1","username":"alice"}`)
		case "/api/v1/perms/users/self/assets/":
			fmt.Fprint(w, `{"count":1,"results":[{"id":"db-1","name":"订单数据库"}]}`)
		case "/api/v1/perms/users/self/assets/db-1/":
			fmt.Fprintf(w, `{"id":"db-1","name":"订单数据库","permed_protocols":[{"name":"mysql","port":3306}],"permed_accounts":[%s]}`, permedAccount)
		case "/api/v1/terminal/endpoints/smart/":
			fmt.Fprint(w, `{"host":"proxy.test","mysql_port":33061}`)
		case "/api/v1/authentication/connection-token/":
			if r.Method != "POST" {
				t.Error("token must be POST")
			}
			var body object
			_ = json.NewDecoder(r.Body).Decode(&body)
			bodies = append(bodies, body)
			fmt.Fprint(w, `{"id":"token-1","value":"srv-secret","is_expired":false,"date_expired":"2026-11-17 16:00:00 +0800"}`)
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(server.Close)
	c, _ := newClient(server.URL, "ak", "sk")
	c.now = func() time.Time { return time.Date(2026, 11, 17, 15, 0, 0, 0, time.FixedZone("CST", 8*3600)) }
	s := &session{client: c, username: "alice", expireMinutes: 60}
	if _, err := c.profile(context.Background(), "org-1"); err != nil {
		t.Fatal(err)
	}
	c.detectAPIVersion(context.Background(), "org-1")
	if !c.v4 {
		t.Fatal("v3.10.24 must use the modern route layout")
	}
	return s, &bodies
}

func TestV31024MintUsesAccountAliasAndProtocolPort(t *testing.T) {
	s, bodies := v31024Session(t, `{"id":"acc-1","alias":"root","name":"root","username":"root","actions":[{"value":"connect","label":"连接"}]}`)
	cred, err := s.mint(context.Background(), selection{OrgID: "org-1", Kind: "asset", ResourceID: "db-1", AccountID: "acc-1"})
	if err != nil {
		t.Fatal(err)
	}
	if len(*bodies) != 1 || (*bodies)[0]["account"] != "root" {
		t.Fatal("v3.10.24 must send the account alias, not the UUID", *bodies)
	}
	if cred.Host != "proxy.test" || cred.Port != 33061 {
		t.Fatal("v3.10.24 proxy port must fall back to mysql_port", cred)
	}
	if cred.Username != "token-1" || cred.Password != "srv-secret" {
		t.Fatal("token id/value must be used", cred)
	}
}

func TestV31024ManualInputSendsUserCredentials(t *testing.T) {
	s, bodies := v31024Session(t, `{"id":"acc-input","alias":"@INPUT","name":"@INPUT","username":"@INPUT","actions":[{"value":"connect","label":"连接"}]}`)
	cred, err := s.mint(context.Background(), selection{OrgID: "org-1", Kind: "asset", ResourceID: "db-1", AccountID: "acc-input", InputUsername: " dba ", InputSecret: "p@ss"})
	if err != nil {
		t.Fatal(err)
	}
	body := (*bodies)[0]
	if body["account"] != "@INPUT" || body["input_username"] != "dba" || body["input_secret"] != "p@ss" {
		t.Fatal("manual input must be forwarded to the token API", body)
	}
	if cred.Password != "srv-secret" {
		t.Fatal("the proxy password must stay the server-issued token value", cred)
	}
}

func TestV31024ManualInputRequiresUsername(t *testing.T) {
	s, bodies := v31024Session(t, `{"id":"acc-input","alias":"@INPUT","name":"@INPUT","username":"@INPUT","actions":[{"value":"connect","label":"连接"}]}`)
	if _, err := s.mint(context.Background(), selection{OrgID: "org-1", Kind: "asset", ResourceID: "db-1", AccountID: "acc-input"}); err == nil || !strings.Contains(err.Error(), "用户名") {
		t.Fatal("empty manual username accepted", err)
	}
	if len(*bodies) != 0 {
		t.Fatal("token must not be requested without a manual username")
	}
}
