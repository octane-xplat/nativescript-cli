// Package resolve consumes the embedded helper without installing dependencies.
package resolve

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/octane-xplat/nativescript-cli/internal/jsbridge"
	"github.com/octane-xplat/nativescript-cli/internal/project"
	"github.com/octane-xplat/nativescript-cli/internal/workflow"
)

// Diagnostic contains only resolver-authored remediation, never dependency output.
type Diagnostic struct {
	Message string
	Kind    error
}

func (e *Diagnostic) Error() string { return e.Message }
func (e *Diagnostic) Unwrap() error { return e.Kind }

type Resolver struct {
	Host jsbridge.Host
	// ProjectConfig supplies the application NativeScript config in place of a
	// project-root nativescript.config.* file. A nil result selects ordinary
	// file discovery; its error reaches the caller unchanged.
	ProjectConfig func(ctx context.Context, projectDir string) (*project.SuppliedConfig, error)
}

func (r Resolver) Resolve(ctx context.Context, dir string) (project.Resolved, error) {
	if err := ctx.Err(); err != nil {
		return project.Resolved{}, err
	}
	if stat, err := os.Stat(dir); err != nil || !stat.IsDir() {
		return project.Resolved{}, fmt.Errorf("project directory must exist: %w", workflow.ErrInvalid)
	}
	var supplied *project.SuppliedConfig
	if r.ProjectConfig != nil {
		c, err := r.ProjectConfig(ctx, dir)
		if err != nil {
			return project.Resolved{}, err
		}
		if c != nil {
			if err := validateSuppliedConfig(c); err != nil {
				return project.Resolved{}, err
			}
			supplied = c
		}
	}
	host := r.Host
	host.ProjectDir = dir
	if host.CacheDir == "" {
		cache, err := os.UserCacheDir()
		if err != nil {
			return project.Resolved{}, err
		}
		host.CacheDir = filepath.Join(cache, "octane-xplat", "nativescript-cli", "helper")
	}
	payload := struct {
		ProjectDir    string          `json:"projectDir"`
		Config        json.RawMessage `json:"config,omitempty"`
		ConfigSources []string        `json:"configSources,omitempty"`
	}{ProjectDir: dir}
	if supplied != nil {
		payload.Config = supplied.Value
		payload.ConfigSources = supplied.Sources
	}
	b, _ := json.Marshal(payload)
	frame, err := host.Call(ctx, jsbridge.Request{Version: jsbridge.ProtocolVersion, ID: "resolve", Feature: "resolve", Operation: "project", Payload: b}, nil)
	if err != nil {
		var remote *jsbridge.RemoteError
		if errors.As(err, &remote) {
			kind := workflow.ErrInvalid
			if remote.Failure.Code == "unavailable" {
				kind = workflow.ErrUnavailable
			}
			return project.Resolved{}, &Diagnostic{Message: remote.Failure.Message, Kind: kind}
		}
		return project.Resolved{}, err
	}
	var result project.Resolved
	if json.Unmarshal(frame.Payload, &result) != nil || result.Directory != dir || len(result.Sources) == 0 || !filepath.IsAbs(result.Config.AppPath) || !filepath.IsAbs(result.Config.AppResourcesPath) {
		return project.Resolved{}, workflow.ErrHandoff
	}
	result.ConfigSupplied = supplied != nil
	return result, nil
}

// validateSuppliedConfig enforces the supplied-config contract before the
// helper sees it: an object value plus absolute, existing regular-file sources.
func validateSuppliedConfig(c *project.SuppliedConfig) error {
	var value map[string]json.RawMessage
	if err := json.Unmarshal(c.Value, &value); err != nil || value == nil {
		return fmt.Errorf("supplied project config must be a JSON object: %w", workflow.ErrInvalid)
	}
	for _, source := range c.Sources {
		if !filepath.IsAbs(source) {
			return fmt.Errorf("supplied project config sources must be absolute paths: %w", workflow.ErrInvalid)
		}
		if stat, err := os.Stat(source); err != nil || !stat.Mode().IsRegular() {
			return fmt.Errorf("supplied project config source must be an existing regular file: %w", workflow.ErrInvalid)
		}
	}
	return nil
}
