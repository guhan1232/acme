package cloudflare

import (
	"net/url"
	"testing"
)

func TestIsDirectoryRequest(t *testing.T) {
	relay := &url.URL{Scheme: "https", Host: "acme.example"}
	target := func(raw string) *url.URL {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		return u
	}

	for _, tc := range []struct {
		path string
		want bool
	}{
		{"/directory", true},
		{"/acme/le/directory", true},
		{"/le", true},
		{"/le-staging", true},
		{"/healthz", false},
		{"/providers", false},
		{"/relay", false},
		{"/unknown-directory/nested", false},
	} {
		if got := isDirectoryRequest(target("https://acme.example"+tc.path), relay); got != tc.want {
			t.Errorf("%s: got %t, want %t", tc.path, got, tc.want)
		}
	}
}
