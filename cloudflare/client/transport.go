// Package cloudflare contains an HTTP transport for sending ACME requests
// through the Cloudflare Worker or Pages relay in this repository.
package cloudflare

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
)

const (
	targetHeader = "X-ACME-Target"
	methodHeader = "X-ACME-Original-Method"
	tokenHeader  = "X-ACME-Relay-Token"
)

// Transport forwards ACME HTTP requests to a Cloudflare relay while retaining
// the original CA URL in the signed JWS payload. AllowedOrigins must list the
// HTTPS origins used by the selected CA. Add other CA endpoint origins only
// when that CA documents them.
type Transport struct {
	RelayURL       string
	Token          string
	AllowedOrigins []string
	Base           http.RoundTripper
}

// RoundTrip sends req through the authenticated relay endpoint.
func (t *Transport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req == nil || req.URL == nil {
		return nil, errors.New("cloudflare relay: request URL is required")
	}
	if t.Token == "" {
		return nil, errors.New("cloudflare relay: token is required")
	}

	relayURL, err := parseRelayURL(t.RelayURL)
	if err != nil {
		return nil, err
	}
	base := t.Base
	if base == nil {
		base = http.DefaultTransport
	}
	if isDirectoryRequest(req.URL, relayURL) {
		resp, err := base.RoundTrip(req)
		if err != nil {
			return nil, err
		}
		resp.Request = req
		return resp, nil
	}
	if err := t.allowTarget(req.URL); err != nil {
		return nil, err
	}

	forwarded := req.Clone(req.Context())
	forwarded.URL = relayURL
	forwarded.Method = http.MethodPost
	forwarded.Host = ""
	forwarded.RequestURI = ""
	forwarded.Header = req.Header.Clone()
	forwarded.Header.Set(targetHeader, req.URL.String())
	forwarded.Header.Set(methodHeader, req.Method)
	forwarded.Header.Set(tokenHeader, t.Token)

	resp, err := base.RoundTrip(forwarded)
	if err != nil {
		return nil, err
	}
	resp.Request = req
	return resp, nil
}

func isDirectoryRequest(target, relay *url.URL) bool {
	if canonicalOrigin(target) != canonicalOrigin(relay) {
		return false
	}
	if target.Path == "/directory" {
		return true
	}
	if strings.HasPrefix(target.Path, "/acme/") && strings.HasSuffix(target.Path, "/directory") {
		return true
	}
	if !strings.HasSuffix(target.Path, "/") && strings.Count(target.Path, "/") == 1 {
		return target.Path != "/healthz" && target.Path != "/providers" && target.Path != "/relay"
	}
	return false
}

func parseRelayURL(raw string) (*url.URL, error) {
	relay, err := url.Parse(raw)
	if err != nil || relay.Scheme != "https" || relay.Hostname() == "" ||
		relay.User != nil || relay.RawQuery != "" || relay.Fragment != "" ||
		(relay.Path != "" && relay.Path != "/") {
		return nil, errors.New("cloudflare relay: RelayURL must be an HTTPS origin")
	}
	relay.Path = "/relay"
	return relay, nil
}

func (t *Transport) allowTarget(target *url.URL) error {
	if target.Scheme != "https" || target.Hostname() == "" ||
		target.User != nil || target.Fragment != "" {
		return errors.New("cloudflare relay: target must be a valid HTTPS URL")
	}

	targetOrigin := canonicalOrigin(target)
	for _, rawOrigin := range t.AllowedOrigins {
		origin, err := url.Parse(rawOrigin)
		if err == nil && origin.Scheme == "https" && origin.Hostname() != "" &&
			origin.User == nil && origin.Path == "" && origin.RawQuery == "" &&
			origin.Fragment == "" && canonicalOrigin(origin) == targetOrigin {
			return nil
		}
	}
	return fmt.Errorf("cloudflare relay: target origin %q is not allowed", targetOrigin)
}

func canonicalOrigin(u *url.URL) string {
	port := u.Port()
	if port == "" {
		port = "443"
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	return "https://" + net.JoinHostPort(host, port)
}
