package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
)

const (
	nodeTree   = "/perms/users/self/nodes/all-with-assets/tree/"
	typeTree   = "/perms/users/self/nodes/children-with-assets/category/tree/"
	searchTree = ownAssets + "tree/"
)

// 目录用 key 建立父子关系。只返回工作台显示所需字段，不转发原始详情。
func treeRow(row object) (object, error) {
	meta := asObject(row["meta"])
	data := asObject(meta["data"])
	id, parent := text(row["id"]), text(row["pId"])
	name := text(row["name"])
	if name == "" {
		name = text(row["hostname"])
	}
	if name == "" {
		name = id
	}
	if id == "" || len(id) > 2048 {
		return nil, errors.New("资产树条目缺少有效 ID")
	}
	if row["isParent"] == true || meta["type"] == "node" || meta["type"] == "category" || meta["type"] == "type" {
		return object{"id": id, "parent": parent, "name": name, "kind": "folder", "open": row["open"] == true}, nil
	}
	if !safeID.MatchString(id) {
		return nil, errors.New("资产 ID 无效")
	}
	if data == nil {
		data = row
	}
	platform := strings.ToLower(enumValue(data["platform_type"]))
	if platform == "" {
		platform = strings.ToLower(enumValue(data["type"]))
	}
	if platform == "" {
		platform = strings.ToLower(text(row["iconSkin"]))
	}
	category := enumValue(data["category"])
	address := text(data["address"])
	if address == "" {
		address = text(data["ip"])
	}
	kind := "other"
	switch platform {
	case "mysql", "mariadb", "postgresql", "postgres", "sqlserver", "mssql", "oracle", "redis", "mongodb", "clickhouse", "db2", "dameng", "opengauss", "tidb":
		kind = "database"
	case "website", "web", "http", "https", "browser":
		kind = "web"
	case "linux", "unix", "macos", "bsd", "ssh", "switch", "router", "firewall":
		kind = "ssh"
	default:
		switch {
		case category == "database":
			kind = "database"
		case category == "web":
			kind = "web"
		case category == "host" && platform != "windows", data["sftp"] == true, supportsSSH(data["protocols"]), supportsSSH(data["protocol"]):
			kind = "ssh"
		}
	}
	if permitted, ok := data["permed_protocols"]; ok && kind != "database" && kind != "web" {
		if supportsSSH(permitted) {
			kind = "ssh"
		} else {
			kind = "other"
		}
	}
	return object{"id": id, "parent": parent, "name": name, "kind": kind, "platform": platform, "address": address,
		"disabled": row["chkDisabled"] == true || row["is_active"] == false || data["is_active"] == false}, nil
}

func (c *jmsClient) assetTree(ctx context.Context, method string, in sshSelection) (object, error) {
	if !validOrg(in.OrgID) || len(in.Search) > 256 {
		return nil, errors.New("请选择有效组织，搜索词最多 256 字节")
	}
	path := nodeTree
	query := url.Values{}
	switch method {
	case "jumpserver/ssh/types":
		path = typeTree
		query.Set("sync", "1")
	case "jumpserver/ssh/search":
		if strings.TrimSpace(in.Search) == "" {
			return nil, errors.New("请填写搜索词")
		}
		path = searchTree
		query.Set("search", in.Search)
	}
	items := []object{}
	seen := map[[3]string]bool{}
	offset := 0
	for page := 0; page < 100; page++ {
		next := 0
		value, err := c.requestWithOffset(ctx, "GET", path, in.OrgID, query, nil, &next)
		var rows []any
		flat := false
		if page == 0 && missingEndpoint(err) && path != typeTree {
			// 旧服务没有树接口时，仍按原授权列表显示。403 不降级。
			list, listErr := c.list(ctx, ownAssets, in.OrgID, urlValues(in.Search))
			if missingEndpoint(listErr) {
				list, listErr = c.list(ctx, legacyAssets, in.OrgID, urlValues(in.Search))
			}
			if listErr != nil {
				return nil, listErr
			}
			for _, item := range list {
				rows = append(rows, item)
			}
			flat = true
		} else if err != nil {
			return nil, err
		} else {
			var ok bool
			rows, ok = value.([]any)
			if !ok {
				return nil, errors.New("JumpServer 资产树格式异常")
			}
		}
		for _, raw := range rows {
			item, err := treeRow(asObject(raw))
			if err != nil {
				return nil, err
			}
			// 同一资产可同时属于收藏夹和多个节点。
			key := [3]string{text(item["parent"]), text(item["kind"]), text(item["id"])}
			if seen[key] {
				continue
			}
			seen[key] = true
			items = append(items, item)
		}
		// v3.10 最后一页可能重复返回上次的 offset 和空数组。
		if next == 0 || next == offset && len(rows) == 0 || next > offset && next-offset < 10000 {
			return object{"items": items, "flat": flat, "limited": path == searchTree && len(rows) >= 999 && !flat}, nil
		}
		if next <= offset {
			return nil, errors.New("JumpServer 资产树分页没有前进，请刷新")
		}
		offset = next
		query.Set("offset", strconv.Itoa(next))
	}
	return nil, errors.New("资产树过大，请使用搜索")
}

func validWebMode(mode string) bool {
	return mode == "embedded" || mode == "chrome" || mode == "external"
}

// 目录只使用摘要，连接改站点或改账号后不能继续使用上一个身份的浏览数据。
func (s *session) browserScope(connection string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(strings.Join([]string{connection, s.client.base.String(), s.profileID, s.username}, "\x00"))))
}

// 浏览器使用自己的登录状态。地址只能从当前连接生成，不接受前端提供的 URL。
func (p *plugin) openNative(ctx context.Context, s *session, in sshSelection, mode string, forceNew bool) (object, error) {
	if mode == "" {
		mode = s.webMode
	}
	if mode == "" {
		mode = defaultWebMode
	}
	if !validWebMode(mode) || (forceNew && mode != "embedded") {
		return nil, errors.New("无效的网页打开方式")
	}
	if !validOrg(in.OrgID) || !safeID.MatchString(in.AssetID) {
		return nil, errors.New("请选择有效的组织和资产")
	}
	detail, err := s.client.request(ctx, "GET", ownAssets+in.AssetID+"/", in.OrgID, nil, nil)
	if err != nil {
		return nil, err
	}
	asset := asObject(detail)
	if text(asset["id"]) != in.AssetID || asset["is_active"] == false || asset["chkDisabled"] == true {
		return nil, errors.New("该资产已停用或不可用，请刷新资产树")
	}
	// 与切换及断开服务串行，不在网络请求期间持有连接锁。
	p.browser.mu.Lock()
	defer p.browser.mu.Unlock()
	p.mu.RLock()
	current := p.sessions[in.Connection] == s
	p.mu.RUnlock()
	if !current {
		return nil, errors.New("JumpServer 连接已切换")
	}
	u := *s.client.base
	u.Path = strings.TrimSuffix(u.Path, "/api/v1") + "/luna/connect"
	u.RawQuery = url.Values{"login_to": {in.AssetID}, "type": {"asset"}, "oid": {in.OrgID}}.Encode()
	if ctx.Err() != nil {
		return nil, errors.New("应用打开请求已超时")
	}
	reused := false
	switch mode {
	case "embedded":
		name := text(asset["name"])
		if name == "" {
			name = in.AssetID
		}
		reused, err = p.browser.open(ctx, browserRequest{
			Action: "open", Scope: s.browserScope(in.Connection), Org: in.OrgID, Asset: in.AssetID,
			Title: name, URL: u.String(), NewTab: forceNew || s.newWebTab,
		})
	case "chrome":
		err = p.chrome(u.String())
	case "external":
		if p.openBrowser(u.String()) != nil {
			err = errors.New("无法打开系统默认浏览器，请检查浏览器设置")
		}
	}
	if err != nil {
		return nil, err
	}
	return object{"opened": true, "openMode": mode, "reused": reused}, nil
}
