package nativescript_test

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	ns "github.com/octane-xplat/nativescript-cli"
)

func suppliedProject(t *testing.T) string {
	t.Helper()
	root := resolutionApp(t)
	if err := os.Remove(filepath.Join(root, "nativescript.config.cjs")); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestResolveSuppliedConfig(t *testing.T) {
	root := suppliedProject(t)
	source := filepath.Join(root, "app.config.json")
	resolutionFile(t, root, "app.config.json", `{"id":"org.example.supplied"}`)
	canonical, err := filepath.EvalSymlinks(source)
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	provider := func(ctx context.Context, dir string) (*ns.ProjectConfig, error) {
		calls++
		if dir != root {
			t.Errorf("provider project directory: %s", dir)
		}
		return &ns.ProjectConfig{
			Value:   json.RawMessage(`{"id":"org.example.supplied","appPath":"app","appResourcesPath":"App_Resources","android":{"markingMode":"none"}}`),
			Sources: []string{source},
		}, nil
	}
	client, err := ns.New(ns.Options{ProjectConfig: provider})
	if err != nil {
		t.Fatal(err)
	}
	p, err := client.Resolve(context.Background(), ns.ResolveRequest{ProjectDir: root})
	if err != nil {
		t.Fatal(err)
	}
	if calls != 1 || p.ApplicationID != "org.example.supplied" || p.Config.Android.MarkingMode != "none" {
		t.Fatalf("supplied config was not used: calls=%d %+v", calls, p)
	}
	var found bool
	for _, s := range p.Sources {
		if s.Path == canonical {
			found = true
			if s.Digest != fmt.Sprintf("%x", sha256.Sum256([]byte(`{"id":"org.example.supplied"}`))) {
				t.Fatal("config source digest does not cover the supplied file")
			}
		}
	}
	if !found {
		t.Fatalf("supplied source missing from %v", p.Sources)
	}
	// The supplied source participates in revision identity.
	resolutionFile(t, root, "app.config.json", `{"id":"org.example.supplied","edited":true}`)
	changed, err := client.Resolve(context.Background(), ns.ResolveRequest{ProjectDir: root})
	if err != nil {
		t.Fatal(err)
	}
	if calls != 2 || changed.Revision == p.Revision {
		t.Fatal("supplied source edit did not change resolution identity")
	}
}

func TestResolveSuppliedConfigRejectsRootConfigFile(t *testing.T) {
	root := resolutionApp(t)
	source := filepath.Join(root, "app.config.json")
	resolutionFile(t, root, "app.config.json", `{}`)
	client, _ := ns.New(ns.Options{ProjectConfig: func(ctx context.Context, dir string) (*ns.ProjectConfig, error) {
		return &ns.ProjectConfig{Value: json.RawMessage(`{"id":"org.example.supplied","appPath":"app","appResourcesPath":"App_Resources"}`), Sources: []string{source}}, nil
	}})
	p, err := client.Resolve(context.Background(), ns.ResolveRequest{ProjectDir: root})
	if !errors.Is(err, ns.ErrInvalidInput) || !strings.Contains(err.Error(), "supplied by the caller") || p.Revision != "" {
		t.Fatalf("root config ambiguity was not rejected: %+v %v", p, err)
	}
}

func TestResolveSuppliedConfigValidation(t *testing.T) {
	for _, tc := range []struct {
		name    string
		value   json.RawMessage
		sources []string
	}{
		{"array value", json.RawMessage(`[]`), nil},
		{"scalar value", json.RawMessage(`"config"`), nil},
		{"null value", json.RawMessage(`null`), nil},
		{"malformed value", json.RawMessage(`{"id":`), nil},
		{"empty value", json.RawMessage(nil), nil},
		{"relative source", json.RawMessage(`{"id":"org.example.app"}`), []string{"app.config.json"}},
		{"missing source", json.RawMessage(`{"id":"org.example.app"}`), []string{filepath.Join(t.TempDir(), "absent.json")}},
		{"directory source", json.RawMessage(`{"id":"org.example.app"}`), []string{t.TempDir()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := suppliedProject(t)
			client, _ := ns.New(ns.Options{ProjectConfig: func(ctx context.Context, dir string) (*ns.ProjectConfig, error) {
				return &ns.ProjectConfig{Value: tc.value, Sources: tc.sources}, nil
			}})
			p, err := client.Resolve(context.Background(), ns.ResolveRequest{ProjectDir: root})
			if !errors.Is(err, ns.ErrInvalidInput) || p.Revision != "" {
				t.Fatalf("invalid supplied config accepted: %+v %v", p, err)
			}
		})
	}
}

func TestResolveSuppliedConfigProviderError(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("owned helper execution unavailable")
	}
	root := suppliedProject(t)
	cause := errors.New("caller-owned provider failure")
	client, _ := ns.New(ns.Options{ProjectConfig: func(ctx context.Context, dir string) (*ns.ProjectConfig, error) {
		return nil, cause
	}})
	p, err := client.Resolve(context.Background(), ns.ResolveRequest{ProjectDir: root})
	if !errors.Is(err, cause) || p.Revision != "" {
		t.Fatalf("provider error did not propagate: %+v %v", p, err)
	}
}

// Root-level Swift package declarations have no config file to anchor to in
// supplied mode: the first supplied source becomes their origin, and the
// declaration is rejected outright when no sources exist.
func TestResolveSuppliedConfigSPMPackagesOrigin(t *testing.T) {
	root := suppliedProject(t)
	source := filepath.Join(root, "app.config.json")
	resolutionFile(t, root, "app.config.json", `{}`)
	value := json.RawMessage(`{"id":"org.example.supplied","appPath":"app","appResourcesPath":"App_Resources","ios":{"SPMPackages":[{"name":"Example","repositoryURL":"https://github.com/example/example.git","version":"1.0.0","libs":["Example"]}]}}`)

	client, _ := ns.New(ns.Options{ProjectConfig: func(ctx context.Context, dir string) (*ns.ProjectConfig, error) {
		return &ns.ProjectConfig{Value: value, Sources: []string{source}}, nil
	}})
	p, err := client.Resolve(context.Background(), ns.ResolveRequest{ProjectDir: root})
	if err != nil {
		t.Fatal(err)
	}
	var anchored bool
	for _, c := range p.Contributions {
		if c.Kind == "spm-remote" && c.Path == source {
			anchored = true
		}
	}
	if !anchored {
		t.Fatalf("SPM declaration did not anchor to the first config source: %+v", p.Contributions)
	}

	without, _ := ns.New(ns.Options{ProjectConfig: func(ctx context.Context, dir string) (*ns.ProjectConfig, error) {
		return &ns.ProjectConfig{Value: value}, nil
	}})
	p, err = without.Resolve(context.Background(), ns.ResolveRequest{ProjectDir: root})
	if !errors.Is(err, ns.ErrInvalidInput) || !strings.Contains(err.Error(), "at least one config source") || p.Revision != "" {
		t.Fatalf("sourceless SPM declaration was not rejected: %+v %v", p, err)
	}
}

func TestResolveSuppliedConfigNilResultUsesDiscovery(t *testing.T) {
	root := resolutionApp(t)
	calls := 0
	client, _ := ns.New(ns.Options{ProjectConfig: func(ctx context.Context, dir string) (*ns.ProjectConfig, error) {
		calls++
		return nil, nil
	}})
	p, err := client.Resolve(context.Background(), ns.ResolveRequest{ProjectDir: root})
	if err != nil {
		t.Fatal(err)
	}
	if calls != 1 || p.ApplicationID != "org.example.app" {
		t.Fatalf("nil provider result did not select file discovery: calls=%d %+v", calls, p)
	}
}
