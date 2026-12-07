// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestSidecar_MethodAndAuthEnforcement(t *testing.T) {
	srv := &Server{
		cfg: Config{
			SessionToken: "sidecar-test-token",
		},
	}

	// 1. OPTIONS returns 204
	reqOpt := httptest.NewRequest(http.MethodOptions, "/_sidecar/send-message", nil)
	recOpt := httptest.NewRecorder()
	srv.handleSidecarProxy(recOpt, reqOpt)
	if recOpt.Code != http.StatusNoContent {
		t.Fatalf("OPTIONS expected 204, got %d", recOpt.Code)
	}

	// 2. Non-POST returns 405
	reqGet := httptest.NewRequest(http.MethodGet, "/_sidecar/send-message", nil)
	recGet := httptest.NewRecorder()
	srv.handleSidecarProxy(recGet, reqGet)
	if recGet.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET expected 405, got %d", recGet.Code)
	}

	// 3. Unauthenticated POST returns 401
	reqUnauth := httptest.NewRequest(http.MethodPost, "/_sidecar/send-message", bytes.NewBufferString("{}"))
	recUnauth := httptest.NewRecorder()
	srv.handleSidecarProxy(recUnauth, reqUnauth)
	if recUnauth.Code != http.StatusUnauthorized {
		t.Fatalf("Unauthenticated POST expected 401, got %d", recUnauth.Code)
	}

	// 4. Invalid JSON body returns 400
	reqBadJSON := httptest.NewRequest(http.MethodPost, "/_sidecar/send-message", bytes.NewBufferString("not-valid-json"))
	reqBadJSON.Header.Set("Authorization", "Bearer sidecar-test-token")
	reqBadJSON.Header.Set("Content-Type", "application/json")
	recBadJSON := httptest.NewRecorder()
	srv.handleSidecarProxy(recBadJSON, reqBadJSON)
	if recBadJSON.Code != http.StatusBadRequest {
		t.Fatalf("Invalid JSON expected 400, got %d", recBadJSON.Code)
	}

	// 5. Unknown sidecar route returns 404
	reqUnknown := httptest.NewRequest(http.MethodPost, "/_sidecar/unknown-route", bytes.NewBufferString("{}"))
	reqUnknown.Header.Set("Authorization", "Bearer sidecar-test-token")
	reqUnknown.Header.Set("Content-Type", "application/json")
	recUnknown := httptest.NewRecorder()
	srv.handleSidecarProxy(recUnknown, reqUnknown)
	if recUnknown.Code != http.StatusNotFound {
		t.Fatalf("Unknown route expected 404, got %d", recUnknown.Code)
	}

	// 6. Disallowed Origin returns 403
	reqBadOrigin := httptest.NewRequest(http.MethodPost, "/_sidecar/send-message", bytes.NewBufferString(`{"message":"hi"}`))
	reqBadOrigin.Header.Set("Authorization", "Bearer sidecar-test-token")
	reqBadOrigin.Header.Set("Origin", "https://evil.example.com")
	recBadOrigin := httptest.NewRecorder()
	srv.handleSidecarProxy(recBadOrigin, reqBadOrigin)
	if recBadOrigin.Code != http.StatusForbidden {
		t.Fatalf("Disallowed origin expected 403, got %d", recBadOrigin.Code)
	}

	// 7. Missing CSRF token returns 403 when CSRFToken is configured
	srvCSRF := &Server{
		cfg: Config{
			SessionToken: "sidecar-test-token",
			CSRFToken:    "csrf-secret",
		},
	}
	reqNoCSRF := httptest.NewRequest(http.MethodPost, "/_sidecar/send-message", bytes.NewBufferString(`{"message":"hi"}`))
	reqNoCSRF.Header.Set("Authorization", "Bearer sidecar-test-token")
	recNoCSRF := httptest.NewRecorder()
	srvCSRF.handleSidecarProxy(recNoCSRF, reqNoCSRF)
	if recNoCSRF.Code != http.StatusForbidden {
		t.Fatalf("Missing CSRF token expected 403, got %d", recNoCSRF.Code)
	}

	// 8. Empty message and leading-dash conversationId/model return 400
	for _, tc := range []struct {
		name     string
		endpoint string
		body     string
	}{
		{"empty send-message", "/_sidecar/send-message", `{"message":"   "}`},
		{"empty new-conversation", "/_sidecar/new-conversation", `{"message":""}`},
		{"dash conversationId", "/_sidecar/send-message", `{"message":"hi","conversationId":"--flag"}`},
		{"dash model", "/_sidecar/new-conversation", `{"message":"hi","model":"--evil"}`},
		{"dash metadata conversationId", "/_sidecar/get-conversation-metadata", `{"conversationId":"--help"}`},
	} {
		req := httptest.NewRequest(http.MethodPost, tc.endpoint, bytes.NewBufferString(tc.body))
		req.Header.Set("Authorization", "Bearer sidecar-test-token")
		rec := httptest.NewRecorder()
		srv.handleSidecarProxy(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s expected 400, got %d", tc.name, rec.Code)
		}
	}
}

func TestSidecar_UnconfiguredBinaryHandling(t *testing.T) {
	// Restrict PATH to an empty directory so agentapi cannot be found
	tempEmptyDir := t.TempDir()
	t.Setenv("PATH", tempEmptyDir)
	t.Setenv("HOME", tempEmptyDir)        // ensure ~/.gemini lookup also fails on Unix
	t.Setenv("USERPROFILE", tempEmptyDir) // ensure %USERPROFILE%\.gemini lookup also fails on Windows

	srv := &Server{
		cfg: Config{
			SessionToken: "sidecar-test-token",
		},
	}

	bodyBytes, _ := json.Marshal(map[string]any{
		"message": "hello",
	})
	req := httptest.NewRequest(http.MethodPost, "/_sidecar/send-message", bytes.NewReader(bodyBytes))
	req.Header.Set("Authorization", "Bearer sidecar-test-token")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()

	srv.handleSidecarProxy(rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 when agentapi is unconfigured, got %d", rec.Code)
	}

	var errResp map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil {
		t.Fatalf("failed to decode error JSON: %v", err)
	}
	if errResp["error"] == "" {
		t.Fatalf("expected error message in response body, got %v", errResp)
	}
}

func TestSidecar_ProxyRoundTrip(t *testing.T) {
	// Compile a real cross-platform mock "agentapi" executable (.exe on Windows).
	binDir := t.TempDir()
	srcDir := t.TempDir()
	mockSrc := filepath.Join(srcDir, "main.go")
	goSource := `package main

import (
	"encoding/json"
	"os"
)

func main() {
	_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
		"status":    "ok",
		"delivered": true,
		"args":      os.Args[1:],
		"projectId": os.Getenv("ANTIGRAVITY_PROJECT_ID"),
	})
}
`
	if err := os.WriteFile(mockSrc, []byte(goSource), 0644); err != nil {
		t.Fatalf("failed to write mock agentapi source: %v", err)
	}
	binName := "agentapi"
	if runtime.GOOS == "windows" {
		binName = "agentapi.exe"
	}
	mockBin := filepath.Join(binDir, binName)
	if out, err := exec.Command("go", "build", "-o", mockBin, mockSrc).CombinedOutput(); err != nil {
		t.Fatalf("failed to compile mock agentapi (%v): %s", err, string(out))
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("ANTIGRAVITY_PROJECT_ID", "stale-inherited-project")

	srv := &Server{
		cfg: Config{
			SessionToken: "valid-sidecar-token",
		},
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/_sidecar/", srv.handleSidecarProxy)
	ts := httptest.NewServer(mux)
	defer ts.Close()

	client := ts.Client()

	routes := []struct {
		endpoint      string
		payload       map[string]any
		wantArgs      []string
		wantProjectID string
	}{
		{
			endpoint: "/_sidecar/send-message",
			payload: map[string]any{
				"message":        "ping",
				"conversationId": "conv-1",
				"title":          "Test Title",
				"projectId":      "proj-1",
			},
			wantArgs:      []string{"send-message", "--title=Test Title", "--", "conv-1", "ping"},
			wantProjectID: "proj-1",
		},
		{
			endpoint: "/_sidecar/new-conversation",
			payload: map[string]any{
				"message":   "start conversation",
				"model":     "test-model",
				"title":     "New Conv",
				"projectId": "proj-2",
			},
			wantArgs:      []string{"new-conversation", "--model=test-model", "--title=New Conv", "--", "start conversation"},
			wantProjectID: "proj-2",
		},
		{
			endpoint: "/_sidecar/get-conversation-metadata",
			payload: map[string]any{
				"conversationId": "conv-2",
			},
			// get-conversation-metadata takes a positional conversationId without a "--" separator.
			wantArgs:      []string{"get-conversation-metadata", "conv-2"},
			wantProjectID: "stale-inherited-project",
		},
	}

	for _, route := range routes {
		t.Run(route.endpoint, func(t *testing.T) {
			jsonBytes, err := json.Marshal(route.payload)
			if err != nil {
				t.Fatalf("marshal error: %v", err)
			}
			req, err := http.NewRequest(http.MethodPost, ts.URL+route.endpoint, bytes.NewReader(jsonBytes))
			if err != nil {
				t.Fatalf("NewRequest error: %v", err)
			}
			req.Header.Set("Authorization", "Bearer valid-sidecar-token")
			req.Header.Set("Content-Type", "application/json")

			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("client.Do error: %v", err)
			}
			defer resp.Body.Close()

			if resp.StatusCode != http.StatusOK {
				t.Fatalf("expected 200 OK from %s, got %d", route.endpoint, resp.StatusCode)
			}

			var result struct {
				Status    string   `json:"status"`
				Delivered bool     `json:"delivered"`
				Args      []string `json:"args"`
				ProjectID string   `json:"projectId"`
			}
			if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
				t.Fatalf("failed to decode response JSON: %v", err)
			}
			if result.Status != "ok" || !result.Delivered {
				t.Fatalf("unexpected mock agentapi response: %+v", result)
			}
			if !reflect.DeepEqual(result.Args, route.wantArgs) {
				t.Fatalf("agentapi args = %#v, want %#v", result.Args, route.wantArgs)
			}
			if result.ProjectID != route.wantProjectID {
				t.Fatalf("ANTIGRAVITY_PROJECT_ID = %q, want %q", result.ProjectID, route.wantProjectID)
			}
		})
	}

	// Verify chunked request (ContentLength == -1) decodes body properly
	t.Run("chunked-body-without-content-length", func(t *testing.T) {
		pr, pw := io.Pipe()
		defer pr.Close()
		go func() {
			_, _ = pw.Write([]byte(`{"message":"chunked ping","conversationId":"conv-chunk"}`))
			_ = pw.Close()
		}()
		req, err := http.NewRequest(http.MethodPost, ts.URL+"/_sidecar/send-message", pr)
		if err != nil {
			t.Fatalf("NewRequest error: %v", err)
		}
		req.ContentLength = -1
		req.Header.Set("Authorization", "Bearer valid-sidecar-token")
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("chunked client.Do error: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 OK for chunked request, got %d", resp.StatusCode)
		}
	})
}

// TestSidecar_GatewayReverseProxyProof proves that tightened CORS and handleIndex
// auth rules work end-to-end behind a sidecar reverse-proxy gateway (which
// preserves Host for proxied/localhost requests, strips Cookie, and injects
// X-Sidecar-Token on every forwarded request) while blocking cross-origin attacks.
func TestSidecar_GatewayReverseProxyProof(t *testing.T) {
	userDataDir := filepath.Join(t.TempDir(), "user-data")
	srv, err := NewServer(Config{
		Host:           "127.0.0.1",
		Port:           0,
		RepoRoot:       t.TempDir(),
		UserDataDir:    userDataDir,
		UserConfigPath: filepath.Join(userDataDir, "config.json"),
		UserStatePath:  filepath.Join(userDataDir, "state.json"),
		UserSecretPath: filepath.Join(userDataDir, "secrets.json"),
		SidecarToken:   "sidecar-ui-token-secret",
		CSRFToken:      "sidecar-csrf-secret",
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	if err := srv.Listen(); err != nil {
		t.Fatalf("Listen: %v", err)
	}
	go func() { _ = srv.Start() }()
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Close(ctx)
	}()

	// Simulate a sidecar reverse-proxy gateway: forwards to 127.0.0.1:<innerPort>,
	// preserves incoming req.Host, strips Cookie, and injects X-Sidecar-Token.
	target, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", srv.Port()))
	proxy := httputil.NewSingleHostReverseProxy(target)
	baseDirector := proxy.Director
	proxy.Director = func(req *http.Request) {
		baseDirector(req)
		req.Header.Del("Cookie")
		req.Header.Set("X-Sidecar-Token", "sidecar-ui-token-secret")
	}
	gateway := httptest.NewServer(proxy)
	defer gateway.Close()

	client := gateway.Client()
	proxyHost := "sidecar-gateway.example.com"
	proxyOrigin := "https://" + proxyHost

	// 1. Proxied GET / through gateway (proxied host, no query token, no cookie) -> 200 OK
	reqIndex, _ := http.NewRequest(http.MethodGet, gateway.URL+"/", nil)
	reqIndex.Host = proxyHost
	respIndex, err := client.Do(reqIndex)
	if err != nil {
		t.Fatalf("gateway GET / failed: %v", err)
	}
	indexBytes, _ := io.ReadAll(respIndex.Body)
	respIndex.Body.Close()
	if respIndex.StatusCode != http.StatusOK {
		t.Fatalf("gateway GET / expected 200, got %d", respIndex.StatusCode)
	}
	if !strings.Contains(string(indexBytes), `"csrfToken":"sidecar-csrf-secret"`) {
		t.Fatalf("gateway GET / missing injected csrfToken in __JJ_VIEW_CONFIG__")
	}

	// 2. Proxied POST /api/rpc from iframe Origin matching Host -> 200 OK + matching CORS
	reqRPC, _ := http.NewRequest(http.MethodPost, gateway.URL+"/api/rpc", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"system.info"}`))
	reqRPC.Host = proxyHost
	reqRPC.Header.Set("Origin", proxyOrigin)
	reqRPC.Header.Set("Content-Type", "application/json")
	reqRPC.Header.Set("X-CSRF-Token", "sidecar-csrf-secret")
	respRPC, err := client.Do(reqRPC)
	if err != nil {
		t.Fatalf("gateway POST /api/rpc failed: %v", err)
	}
	respRPC.Body.Close()
	if respRPC.StatusCode != http.StatusOK {
		t.Fatalf("gateway POST /api/rpc expected 200, got %d", respRPC.StatusCode)
	}
	if got := respRPC.Header.Get("Access-Control-Allow-Origin"); got != proxyOrigin {
		t.Fatalf("Access-Control-Allow-Origin = %q, want %q", got, proxyOrigin)
	}

	// 3. Server-side proxied fetch (empty Origin, injected X-Sidecar-Token) -> 200 OK
	reqServerFetch, _ := http.NewRequest(http.MethodPost, gateway.URL+"/api/rpc", strings.NewReader(`{"jsonrpc":"2.0","id":2,"method":"system.info"}`))
	reqServerFetch.Header.Set("Content-Type", "application/json")
	reqServerFetch.Header.Set("X-CSRF-Token", "sidecar-csrf-secret")
	respServerFetch, err := client.Do(reqServerFetch)
	if err != nil {
		t.Fatalf("server-side proxy POST /api/rpc failed: %v", err)
	}
	respServerFetch.Body.Close()
	if respServerFetch.StatusCode != http.StatusOK {
		t.Fatalf("server-side proxy POST /api/rpc expected 200, got %d", respServerFetch.StatusCode)
	}

	// 4. Direct unauthenticated cross-origin attack against loopback port -> 401 and NO CORS
	reqEvil, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/", srv.Port()), nil)
	reqEvil.Header.Set("Origin", "https://attacker.example.com")
	respEvil, err := client.Do(reqEvil)
	if err != nil {
		t.Fatalf("evil GET / failed: %v", err)
	}
	respEvil.Body.Close()
	if respEvil.StatusCode != http.StatusUnauthorized {
		t.Fatalf("direct unauthenticated GET / expected 401, got %d", respEvil.StatusCode)
	}
	if got := respEvil.Header.Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("evil origin must not receive CORS header, got %q", got)
	}

	// 5. Sandboxed iframe Origin: null attack -> 403 Forbidden
	reqNull, _ := http.NewRequest(http.MethodPost, gateway.URL+"/api/rpc", strings.NewReader(`{"jsonrpc":"2.0","id":3,"method":"system.info"}`))
	reqNull.Host = proxyHost
	reqNull.Header.Set("Origin", "null")
	reqNull.Header.Set("Content-Type", "application/json")
	reqNull.Header.Set("X-CSRF-Token", "sidecar-csrf-secret")
	respNull, err := client.Do(reqNull)
	if err != nil {
		t.Fatalf("null origin POST /api/rpc failed: %v", err)
	}
	respNull.Body.Close()
	if respNull.StatusCode != http.StatusForbidden {
		t.Fatalf("Origin: null expected 403, got %d", respNull.StatusCode)
	}
}
