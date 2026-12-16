package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func workbenchFixture(t *testing.T, handler http.HandlerFunc) (*plugin, *jmsClient) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client, err := newClient(server.URL+"/api/v1", "test-key", "mock-secret")
	if err != nil {
		t.Fatal(err)
	}
	p := newPlugin()
	p.sessions["c"] = &session{client: client, terminalWeb: client}
	t.Cleanup(func() { p.mu.Lock(); p.closeTerminals("c"); p.mu.Unlock(); client.http.CloseIdleConnections() })
	return p, client
}

func TestAssetTreeRetainsMembershipsAndUsesServerOffset(t *testing.T) {
	_, c := workbenchFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1"+nodeTree || r.Header.Get("X-JMS-ORG") != "o" || r.Method != "GET" {
			t.Errorf("wrong resource: %s", r.URL)
		}
		switch r.URL.Query().Get("offset") {
		case "":
			w.Header().Set("X-JMS-TREE-OFFSET", "10000")
			fmt.Fprint(w, `[
    {"id":"1","name":"Default (2)","isParent":true,"open":true,"meta":{"type":"node","data":{"id":"folder-uuid"}}},
    {"id":"1:2","pId":"1","isParent":true,"name":"Demo (1)"},
    {"id":"host","pId":"1:2","name":"app","meta":{"type":"asset","data":{"address":"host.local","platform_type":"linux"}}},
    {"id":"host","pId":"1:2","name":"app","iconSkin":"linux"},
    {"id":"host","pId":"fav","name":"app","iconSkin":"linux"},
    {"id":"db","pId":"1","name":"test","chkDisabled":true,"meta":{"type":"asset","data":{"platform_type":"mysql"}}}
   ]`)
		case "10000":
			w.Header().Set("X-JMS-TREE-OFFSET", "10001")
			fmt.Fprint(w, `[{"id":"app","pId":"1","name":"Nacos","meta":{"type":"asset","data":{"platform_type":"website"}}}]`)
		default:
			t.Errorf("bad offset: %s", r.URL)
		}
	})
	data, err := c.assetTree(t.Context(), "jumpserver/ssh/tree", sshSelection{OrgID: "o"})
	if err != nil {
		t.Fatal(err)
	}
	rows := data["items"].([]object)
	if len(rows) != 6 || rows[0]["id"] != "1" || rows[0]["open"] != true || rows[1]["name"] != "Demo (1)" || rows[2]["kind"] != "ssh" || rows[2]["address"] != "host.local" || rows[3]["parent"] != "fav" || rows[4]["disabled"] != true || rows[4]["kind"] != "database" || rows[5]["kind"] != "web" {
		t.Fatalf("bad tree: %+v", rows)
	}
}

func TestSearchTypesAndMissingTreeUseOnlyOwnAssets(t *testing.T) {
	_, c := workbenchFixture(t, func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, "/api/v1")
		switch path {
		case nodeTree:
			http.NotFound(w, r)
		case ownAssets:
			fmt.Fprint(w, `[{"id":"a","name":"host","category":{"value":"host"},"permed_protocols":["ssh"]}]`)
		case typeTree:
			if r.URL.Query().Get("sync") != "1" {
				t.Error("missing sync")
			}
			fmt.Fprint(w, `[{"id":"ROOT_HOST_linux","isParent":false,"meta":{"type":"type"}}]`)
		case searchTree:
			if r.URL.Query().Get("search") != "北 京&x" {
				t.Errorf("wrong keyword: %s", r.URL)
			}
			fmt.Fprint(w, `[{"id":"a","name":"db","iconSkin":"mysql"}]`)
		default:
			t.Errorf("unexpected request %s", path)
		}
	})
	for method, kind := range map[string]string{"tree": "ssh", "search": "database", "types": "folder"} {
		v, err := c.assetTree(t.Context(), "jumpserver/ssh/"+method, sshSelection{OrgID: "o", Search: "北 京&x"})
		if err != nil || v["items"].([]object)[0]["kind"] != kind || v["flat"] != (method == "tree") {
			t.Fatal(method, v, err)
		}
	}
}

func TestNativePageIsBoundToSavedOriginAndAuthorizedAsset(t *testing.T) {
	p, c := workbenchFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-JMS-ORG") != "o" || r.Method != "GET" {
			t.Error("unexpected request")
		}
		switch r.URL.Path {
		case "/gateway/api/v1" + ownAssets + "db/":
			fmt.Fprint(w, `{"id":"db","is_active":true}`)
		case "/gateway/api/v1" + ownAssets + "off/":
			fmt.Fprint(w, `{"id":"off","is_active":false}`)
		case "/gateway/api/v1" + nodeTree, "/gateway/api/v1" + ownAssets + "deny/":
			http.Error(w, "denied", 403)
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
	})
	c.base.Path = "/gateway/api/v1"
	var opened []string
	p.openBrowser = func(link string) error { opened = append(opened, link); return nil }
	for _, id := range []string{"db", "off", "deny", "../jump", "xx&x=y"} {
		raw, _ := json.Marshal(object{"connectionId": "c", "orgId": "o", "assetId": id, "openMode": "external", "url": "https://other.example/"})
		_, err := p.handle(t.Context(), "jumpserver/ssh/native", raw)
		if (err == nil) != (id == "db") {
			t.Fatalf("native id %s: %v", id, err)
		}
	}
	if len(opened) != 1 {
		t.Fatal(opened)
	}
	link, err := url.Parse(opened[0])
	if err != nil || link.Host != c.base.Host || link.Scheme != c.base.Scheme || link.Path != "/gateway/luna/connect" || link.Query().Get("login_to") != "db" || link.Query().Get("type") != "asset" || link.Query().Get("oid") != "o" || len(link.Query()) != 3 || link.User != nil || link.Fragment != "" {
		t.Fatal("wrong native link", link)
	}
	if _, err := c.assetTree(t.Context(), "jumpserver/ssh/tree", sshSelection{OrgID: "o"}); err == nil || !strings.Contains(err.Error(), "403") {
		t.Fatal("tree access denial lost", err)
	}
}

func TestWorkbenchTerminalsOpenIndependentlyAndCloseByOwner(t *testing.T) {
	upgrader := websocket.Upgrader{Subprotocols: []string{"JMS-KOKO"}}
	p, _ := workbenchFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1" + ownAssets + "a/", "/api/v1" + ownAssets + "b/":
			fmt.Fprint(w, `{"permed_protocols":[{"name":"ssh"}],"permed_accounts":[{"alias":"u","username":"tester"}]}`)
		case "/api/v1/authentication/connection-token/":
			var body object
			if json.NewDecoder(r.Body).Decode(&body) != nil {
				t.Error("invalid body")
			}
			_ = json.NewEncoder(w).Encode(object{"id": body["asset"]})
		case "/koko/ws/terminal/":
			ws, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				t.Error(err)
				return
			}
			defer ws.Close()
			asset := r.URL.Query().Get("token")
			_ = ws.WriteJSON(kokoMessage{ID: asset, Type: "CONNECT"})
			var message kokoMessage
			for ws.ReadJSON(&message) == nil {
				if message.Type == "TERMINAL_DATA" {
					_ = ws.WriteMessage(websocket.BinaryMessage, []byte(asset+":"+message.Data))
				}
			}
		default:
			t.Errorf("unexpected %s", r.URL.Path)
		}
	})
	p.sessions["other"] = &session{}
	call := func(method string, args object) (object, error) {
		args["connectionId"] = "c"
		raw, _ := json.Marshal(args)
		v, err := p.handle(t.Context(), "jumpserver/ssh/"+method, raw)
		return asObject(v), err
	}
	open := func(asset string) string {
		r, err := call("open", object{"orgId": "o", "assetId": asset, "accountId": "u", "cols": 80, "rows": 24})
		if err != nil {
			t.Fatal(err)
		}
		return text(r["terminalId"])
	}
	a, b, a2 := open("a"), open("b"), open("a")
	if a == a2 || a == b || len(p.terminals) != 3 {
		t.Fatal("terminal replaced")
	}
	for _, tool := range []string{"ssh_close", "ssh_terminal_input"} {
		_, err := p.runOperation(t.Context(), "c", p.sessions["c"], tool, operationsArgs{sshSelection: sshSelection{OrgID: "o", AssetID: "a", AccountID: "u"}, Input: "mock"})
		if err == nil || !strings.Contains(err.Error(), "多个终端") {
			t.Fatal("ambiguous action was accepted", err)
		}
	}
	wrong, _ := json.Marshal(object{"connectionId": "other", "terminalId": a})
	if _, err := p.handle(t.Context(), "jumpserver/ssh/close", wrong); err == nil {
		t.Fatal("cross-connection close allowed")
	}
	if _, err := call("close", object{"terminalId": a2}); err != nil {
		t.Fatal(err)
	}
	if _, err := call("read", object{"terminalId": a2}); err == nil {
		t.Fatal("closed tab still present")
	}
	for id, name := range map[string]string{a: "a", b: "b"} {
		if _, err := call("write", object{"terminalId": id, "data": "echo"}); err != nil {
			t.Fatal(err)
		}
		reply, err := call("read", object{"terminalId": id})
		if err != nil || string(reply["data"].([]byte)) != name+":echo" {
			t.Fatal("output mixed", reply, err)
		}
	}
	first, second := p.terminals[a], p.terminals[b]
	if _, err := p.handle(context.Background(), "connection/disconnect", json.RawMessage(`{"connection":{"id":"c"}}`)); err != nil {
		t.Fatal(err)
	}
	if len(p.terminals) != 0 || p.sessions["other"] == nil {
		t.Fatal("wrong connection cleanup")
	}
	for _, tab := range []*terminal{first, second} {
		select {
		case <-tab.done:
		case <-time.After(2 * time.Second):
			t.Fatal("websocket still running")
		}
	}
}

func TestReadPollsLeaveInteractiveSlotsAvailable(t *testing.T) {
	p := newPlugin()
	p.sessions["c"] = &session{}
	var requests, responses bytes.Buffer
	next := json.NewEncoder(&requests)
	send := func(id int, method string, params object) {
		if err := next.Encode(object{"jsonrpc": "2.0", "id": id, "method": method, "params": params}); err != nil {
			t.Fatal(err)
		}
	}
	send(1, "plugin/initialize", object{"host": object{"protocolVersions": []int{1}}})
	// 模拟十个空闲标签同时等输出，留出普通 RPC 容量。
	for i := 2; i < 12; i++ {
		id := fmt.Sprint(i)
		p.terminals[id] = &terminal{target: sshSelection{Connection: "c"}, id: id, stop: func() {}}
		send(i, "jumpserver/ssh/read", object{"connectionId": "c", "terminalId": id})
	}
	send(12, "mcp/tools", object{})
	if err := serve(&requests, &responses, p); err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(&responses)
	ids := map[int]bool{}
	for decoder.More() {
		var reply object
		if err := decoder.Decode(&reply); err != nil {
			t.Fatal(err)
		}
		if reply["error"] != nil {
			t.Fatal(reply)
		}
		ids[number(reply["id"])] = true
	}
	if len(ids) != 12 || len(p.terminals) != 0 {
		t.Fatal("missing responses or leaked terminals", ids)
	}
}

func TestDefaultBrowserAndProfileIsolation(t *testing.T) {
	parse := func(config object) (*session, error) {
		raw, _ := json.Marshal(object{"connection": object{"id": "c", "host": "https://example.test", "connection_secrets": object{"access_key": "mock", "secret_key": "mock"}, "external_config": config}})
		_, s, err := parseSession(raw)
		return s, err
	}
	s, err := parse(object{})
	if err != nil || s.webMode != "external" || s.newWebTab {
		t.Fatal("existing connection defaults", err)
	}
	for _, old := range []string{"embedded", "chrome", "external"} {
		s, err = parse(object{"web_open_mode": old})
		if err != nil || s.webMode != "external" {
			t.Fatal("upgrade must use the system browser", old, err)
		}
	}
	s, err = parse(object{"asset_open_mode": "embedded", "web_open_mode": "external"})
	if err != nil || s.webMode != "embedded" {
		t.Fatal("explicit WebView2 preference", err)
	}
	s, err = parse(object{"asset_open_mode": "chrome", "web_reuse_tab": false})
	if err != nil || s.webMode != "chrome" || !s.newWebTab {
		t.Fatal("saved browser options", err)
	}
	if _, err = parse(object{"asset_open_mode": "invalid"}); err == nil {
		t.Fatal("invalid mode accepted")
	}
	s.profileID = "profile"
	s.username = "local"
	key := s.browserScope("c")
	if len(key) != 64 || key == s.browserScope("other") {
		t.Fatal("scope collision")
	}
	s.username = "changed"
	if key == s.browserScope("c") {
		t.Fatal("username collision")
	}
	s.username = "local"
	s.profileID = "different"
	if key == s.browserScope("c") {
		t.Fatal("profile collision")
	}
	s.profileID = "profile"
	s.client.base.Host = "other.example.test"
	if key == s.browserScope("c") {
		t.Fatal("origin collision")
	}
}

func TestNativeDefaultUsesSystemBrowser(t *testing.T) {
	p, c := workbenchFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1" + ownAssets + "web/":
			fmt.Fprint(w, "{\"id\":\"web\",\"name\":\"Nacos\"}")
		case "/api/v1" + ownAssets + "db/":
			fmt.Fprint(w, "{\"id\":\"db\",\"name\":\"MySQL\"}")
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
	})
	var links []string
	p.openBrowser = func(link string) error { links = append(links, link); return nil }
	p.chrome = func(string) error { t.Fatal("unexpected Chrome override"); return nil }
	for _, asset := range []string{"web", "db"} {
		raw, _ := json.Marshal(object{"connectionId": "c", "orgId": "o", "assetId": asset, "openMode": ""})
		v, err := p.handle(t.Context(), "jumpserver/ssh/native", raw)
		if err != nil || asObject(v)["openMode"] != "external" || asObject(v)["opened"] != true {
			t.Fatal("default dispatch", err, v)
		}
	}
	base := c.base.Scheme + "://" + c.base.Host + "/luna/connect?login_to="
	if len(links) != 2 || links[0] != base+"web&oid=o&type=asset" || links[1] != base+"db&oid=o&type=asset" {
		t.Fatal("unexpected browser links", links)
	}
}

func TestBrowserOverridesAndNoFallbackOnDeniedAsset(t *testing.T) {
	p, c := workbenchFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1"+ownAssets+"db/" {
			fmt.Fprint(w, `{"id":"db","name":"MySQL","is_active":true}`)
			return
		}
		http.Error(w, "denied", 403)
	})
	var launches []string
	p.chrome = func(link string) error { launches = append(launches, "chrome:"+link); return nil }
	p.openBrowser = func(link string) error { launches = append(launches, "default:"+link); return nil }
	s := p.sessions["c"]
	s.webMode = "chrome"
	call := func(mode, asset string, force bool) error {
		raw, _ := json.Marshal(object{"connectionId": "c", "orgId": "o", "assetId": asset, "openMode": mode, "forceNewTab": force, "url": "https://other.example/", "title": "ignored"})
		_, err := p.handle(t.Context(), "jumpserver/ssh/native", raw)
		return err
	}
	if err := call("", "db", false); err != nil {
		t.Fatal(err)
	}
	if err := call("external", "db", false); err != nil {
		t.Fatal(err)
	}
	s.webMode = "external"
	if err := call("chrome", "db", false); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"chrome", "external", "embedded"} {
		if err := call(mode, "denied", false); err == nil || !strings.Contains(err.Error(), "403") {
			t.Fatal("denial lost", mode, err)
		}
	}
	if call("external", "db", true) == nil || call("bad", "db", false) == nil {
		t.Fatal("invalid override")
	}
	link := c.base.Scheme + "://" + c.base.Host + "/luna/connect?login_to=db&oid=o&type=asset"
	if len(launches) != 3 || launches[0] != "chrome:"+link || launches[1] != "default:"+link || launches[2] != launches[0] {
		t.Fatal(launches)
	}
}
