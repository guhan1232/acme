package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
)

type config struct {
	DefaultCA    string            `json:"default_ca"`
	Providers    map[string]string `json:"providers"`
	ExtraTargets []string          `json:"extra_targets,omitempty"`
}

type gateway struct {
	config
	client     *http.Client
	targets    map[string]bool
	proxyToken *[sha256.Size]byte
	tunnels    chan struct{}
}

var reservedProviderNames = map[string]struct{}{
	"directory": {},
	"healthz":   {},
	"providers": {},
}

func httpsURL(raw string) (*url.URL, bool) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" ||
		u.User != nil || u.Fragment != "" {
		return nil, false
	}
	return u, true
}

func loadConfig(path string) (config, map[string]bool, error) {
	var cfg config
	file, err := os.Open(path)
	if err != nil {
		return cfg, nil, err
	}
	defer file.Close()

	decoder := json.NewDecoder(file)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&cfg); err != nil {
		return cfg, nil, err
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return cfg, nil, fmt.Errorf("configuration must contain one JSON object")
	}
	if _, exists := cfg.Providers[cfg.DefaultCA]; !exists {
		return cfg, nil, fmt.Errorf("default_ca must refer to a configured provider")
	}

	targets := make(map[string]bool)
	validName := regexp.MustCompile("^[a-z0-9][a-z0-9-]{0,62}$")
	for name, raw := range cfg.Providers {
		if _, reserved := reservedProviderNames[name]; reserved {
			return cfg, nil, fmt.Errorf("provider name %q is reserved", name)
		}
		u, valid := httpsURL(raw)
		if !validName.MatchString(name) || !valid {
			return cfg, nil, fmt.Errorf("invalid provider name or HTTPS directory for %q", name)
		}
		port := u.Port()
		if port == "" {
			port = "443"
		}
		targets[net.JoinHostPort(strings.ToLower(u.Hostname()), port)] = true
	}
	for _, address := range cfg.ExtraTargets {
		host, port, err := net.SplitHostPort(address)
		if err != nil || host == "" || port != "443" {
			return cfg, nil, fmt.Errorf("extra_targets requires host:443, got %q", address)
		}
		targets[net.JoinHostPort(strings.ToLower(host), port)] = true
	}
	return cfg, targets, nil
}

func (g *gateway) directory(w http.ResponseWriter, r *http.Request, name string) {
	w.Header().Set("Cache-Control", "no-store")
	target, exists := g.Providers[name]
	if !exists {
		http.NotFound(w, r)
		return
	}
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target, nil)
	if err != nil {
		http.Error(w, "invalid directory configuration", http.StatusInternalServerError)
		return
	}
	req.Header.Set("Accept", "application/json")
	resp, err := g.client.Do(req)
	if err != nil {
		log.Printf("directory %s: %v", name, err)
		http.Error(w, "CA directory unavailable", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusTooManyRequests, http.StatusServiceUnavailable:
		if value := resp.Header.Get("Retry-After"); value != "" {
			w.Header().Set("Retry-After", value)
		}
		http.Error(w, "CA directory temporarily unavailable", resp.StatusCode)
		return
	default:
		log.Printf("directory %s: upstream status %d", name, resp.StatusCode)
		http.Error(w, "unexpected CA directory response", http.StatusBadGateway)
		return
	}

	const maxDirectorySize = 1 << 20
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxDirectorySize+1))
	var fields struct {
		NewNonce   string `json:"newNonce"`
		NewAccount string `json:"newAccount"`
		NewOrder   string `json:"newOrder"`
	}
	if err != nil || len(body) > maxDirectorySize || json.Unmarshal(body, &fields) != nil {
		http.Error(w, "invalid CA directory response", http.StatusBadGateway)
		return
	}
	for _, endpoint := range []string{fields.NewNonce, fields.NewAccount, fields.NewOrder} {
		if _, valid := httpsURL(endpoint); !valid {
			http.Error(w, "invalid ACME endpoint in directory", http.StatusBadGateway)
			return
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(body)
}

func proxyToken(password string) [sha256.Size]byte {
	encoded := base64.StdEncoding.EncodeToString([]byte("acme:" + password))
	return sha256.Sum256([]byte(encoded))
}

func (g *gateway) connect(w http.ResponseWriter, r *http.Request) {
	if g.proxyToken == nil {
		http.Error(w, "proxy disabled", http.StatusForbidden)
		return
	}
	scheme, token, _ := strings.Cut(r.Header.Get("Proxy-Authorization"), " ")
	digest := sha256.Sum256([]byte(token))
	if !strings.EqualFold(scheme, "Basic") ||
		subtle.ConstantTimeCompare(digest[:], g.proxyToken[:]) != 1 {
		w.Header().Set("Proxy-Authenticate", "Basic realm=\"acme-relay\"")
		http.Error(w, "proxy authentication required", http.StatusProxyAuthRequired)
		return
	}
	address := strings.ToLower(r.URL.Host)
	if !g.targets[address] || !strings.EqualFold(r.RequestURI, address) {
		http.Error(w, "proxy target is not configured", http.StatusForbidden)
		return
	}
	hijacker, valid := w.(http.Hijacker)
	if !valid {
		http.Error(w, "CONNECT requires HTTP/1.1", http.StatusNotImplemented)
		return
	}
	select {
	case g.tunnels <- struct{}{}:
		defer func() { <-g.tunnels }()
	default:
		http.Error(w, "proxy connection limit reached", http.StatusServiceUnavailable)
		return
	}

	dialer := net.Dialer{Timeout: 6 * time.Second}
	upstream, err := dialer.DialContext(r.Context(), "tcp", address)
	if err != nil {
		http.Error(w, "CA connection unavailable", http.StatusBadGateway)
		return
	}
	defer upstream.Close()
	client, buffered, err := hijacker.Hijack()
	if err != nil {
		return
	}
	defer client.Close()
	deadline := time.Now().Add(5 * time.Minute)
	_ = client.SetDeadline(deadline)
	_ = upstream.SetDeadline(deadline)
	if _, err := buffered.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}
	if err := buffered.Flush(); err != nil {
		return
	}

	done := make(chan error, 2)
	go forward(upstream, buffered.Reader, done)
	go forward(client, upstream, done)
	if err := <-done; err != nil {
		_ = client.Close()
		_ = upstream.Close()
	}
	<-done
}

func forward(dst net.Conn, src io.Reader, done chan<- error) {
	_, err := io.Copy(dst, src)
	if err == nil {
		if conn, ok := dst.(interface{ CloseWrite() error }); ok {
			err = conn.CloseWrite()
		} else {
			err = dst.Close()
		}
	}
	done <- err
}

func (g *gateway) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /directory", func(w http.ResponseWriter, r *http.Request) {
		g.directory(w, r, g.DefaultCA)
	})
	mux.HandleFunc("GET /acme/{ca}/directory", func(w http.ResponseWriter, r *http.Request) {
		g.directory(w, r, r.PathValue("ca"))
	})
	mux.HandleFunc("GET /{ca}", func(w http.ResponseWriter, r *http.Request) {
		g.directory(w, r, r.PathValue("ca"))
	})
	mux.HandleFunc("GET /providers", func(w http.ResponseWriter, _ *http.Request) {
		paths := make(map[string]string, len(g.Providers))
		for name := range g.Providers {
			paths[name] = "/" + name
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(config{DefaultCA: g.DefaultCA, Providers: paths})
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodConnect {
			g.connect(w, r)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func main() {
	configPath := flag.String("config", "config.json", "configuration file")
	listen := flag.String("listen", "127.0.0.1:8080", "listen address")
	cert := flag.String("tls-cert", "", "certificate chain in PEM format")
	key := flag.String("tls-key", "", "private key in PEM format")
	flag.Parse()

	if (*cert == "") != (*key == "") {
		log.Fatal("-tls-cert and -tls-key must be provided together")
	}
	host, _, err := net.SplitHostPort(*listen)
	if err != nil {
		log.Fatal(err)
	}
	cfg, targets, err := loadConfig(*configPath)
	if err != nil {
		log.Fatal(err)
	}
	g := &gateway{
		config:  cfg,
		targets: targets,
		tunnels: make(chan struct{}, 64),
		client: &http.Client{
			Timeout: 8 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
	if password := os.Getenv("ACME_PROXY_PASSWORD"); password != "" {
		if *cert == "" && !net.ParseIP(host).IsLoopback() {
			log.Fatal("a non-loopback proxy listener requires TLS")
		}
		token := proxyToken(password)
		g.proxyToken = &token
	}

	srv := &http.Server{
		Addr:              *listen,
		Handler:           g.handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
		TLSConfig:         &tls.Config{MinVersion: tls.VersionTLS12},
	}
	if g.proxyToken != nil {
		srv.TLSNextProto = map[string]func(*http.Server, *tls.Conn, http.Handler){}
	}
	log.Printf("acme-relay listening on %s, default CA %s", *listen, g.DefaultCA)
	if *cert != "" {
		log.Fatal(srv.ListenAndServeTLS(*cert, *key))
	}
	log.Fatal(srv.ListenAndServe())
}
