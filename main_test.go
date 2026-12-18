package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDirectoryPreservesUpstreamURLs(t *testing.T) {
	const directory = `{"newNonce":"https://ca.example/nonce","newAccount":"https://ca.example/account","newOrder":"https://ca.example/order","meta":{"externalAccountRequired":true},"renewalInfo":"https://ca.example/ari"}`
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/directory" {
			http.NotFound(w, r)
			return
		}
		_, _ = io.WriteString(w, directory)
	}))
	defer upstream.Close()

	g := gateway{
		config: config{DefaultCA: "test", Providers: map[string]string{"test": upstream.URL + "/directory"}},
		client: upstream.Client(),
	}
	handler := g.handler()
	for _, path := range []string{"/directory", "/acme/test/directory", "/test"} {
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, httptest.NewRequest(http.MethodGet, path, nil))
		if res.Code != http.StatusOK || res.Body.String() != directory {
			t.Errorf("%s: status %d, body %q", path, res.Code, res.Body.String())
		}
	}
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/acme/missing/directory", nil))
	if res.Code != http.StatusNotFound {
		t.Errorf("unknown CA: status %d", res.Code)
	}

	res = httptest.NewRecorder()
	handler.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/providers", nil))
	if res.Code != http.StatusOK {
		t.Fatalf("providers: status %d", res.Code)
	}
	var body struct {
		Providers map[string]string `json:"providers"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Providers["test"] != "/test" {
		t.Errorf("providers: got %q, want %q", body.Providers["test"], "/test")
	}
}

func TestLoadConfigRejectsReservedProviderNames(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	const config = `{"default_ca":"directory","providers":{"directory":"https://ca.example/directory"}}`
	if err := os.WriteFile(path, []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := loadConfig(path); err == nil {
		t.Fatal("expected reserved provider name to be rejected")
	}
}

func TestConnectOnlyAllowsAuthenticatedConfiguredTargets(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS == nil || r.Header.Get("Proxy-Authorization") != "" {
			t.Error("TLS or proxy header was not isolated to its connection")
		}
		_, _ = io.WriteString(w, "nonce")
	}))
	defer upstream.Close()

	token := proxyToken("test-password")
	g := gateway{
		targets:    map[string]bool{strings.TrimPrefix(upstream.URL, "https://"): true},
		proxyToken: &token,
		tunnels:    make(chan struct{}, 1),
	}
	relay := httptest.NewTLSServer(g.handler())
	defer relay.Close()

	for _, tc := range []struct {
		name, password, target, want string
	}{
		{"incorrect password", "incorrect", upstream.URL, "Proxy Authentication Required"},
		{"unlisted target", "test-password", "https://unlisted.invalid:443", "Forbidden"},
		{"authenticated tunnel", "test-password", upstream.URL, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			proxyURL, err := url.Parse(relay.URL)
			if err != nil {
				t.Fatal(err)
			}
			proxyURL.User = url.UserPassword("acme", tc.password)
			transport := relay.Client().Transport.(*http.Transport).Clone()
			transport.Proxy = http.ProxyURL(proxyURL)
			defer transport.CloseIdleConnections()
			client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
			resp, err := client.Get(tc.target)
			if tc.want != "" {
				if err == nil {
					resp.Body.Close()
					t.Fatal("expected proxy rejection")
				}
				if !strings.Contains(err.Error(), tc.want) {
					t.Fatal(err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			body, err := io.ReadAll(resp.Body)
			if err != nil || resp.StatusCode != http.StatusOK || string(body) != "nonce" {
				t.Fatalf("status %d, body %q, error %v", resp.StatusCode, body, err)
			}
		})
	}
}
