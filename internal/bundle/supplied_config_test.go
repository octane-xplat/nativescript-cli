package bundle

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func checkNativeConfigFile(t *testing.T, name, parent string, want json.RawMessage) {
	t.Helper()
	if name == "" {
		t.Fatal("no config path was delivered to the Vite helper")
	}
	if filepath.Dir(name) != parent {
		t.Fatalf("config file %s is not inside the operation-owned %s", name, parent)
	}
	stat, err := os.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	if stat.Mode().Perm() != 0600 {
		t.Fatalf("config file mode %o, want 0600", stat.Mode().Perm())
	}
	body, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != string(want) {
		t.Fatalf("config file holds %s, want %s", body, want)
	}
}

// A caller-supplied project config is written into each operation's owned
// directory and delivered to the Vite helper by absolute path; a discovered
// config leaves the helper environment untouched.
func TestSuppliedConfigDeliveredToViteHelper(t *testing.T) {
	_, r, p, lease := fixture(t)
	supplied := json.RawMessage(`{"id":"org.example.fixture","appPath":"app","appResourcesPath":"App_Resources"}`)
	r.ConfigSupplied = true
	r.Config.NativeConfig = supplied

	q, err := request(r, p, lease)
	if err != nil {
		t.Fatal(err)
	}
	checkNativeConfigFile(t, q.NSConfigName, lease.Layout().GeneratedRoot, supplied)

	dev, root, err := developmentRequest(r, lease.Layout().Identity.Target, Request{Port: 5173, HMRHost: "127.0.0.1"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	checkNativeConfigFile(t, dev.NSConfigName, root, supplied)
}

func TestDiscoveredConfigDeliversNoConfigPath(t *testing.T) {
	_, r, p, lease := fixture(t)
	q, err := request(r, p, lease)
	if err != nil {
		t.Fatal(err)
	}
	if q.NSConfigName != "" {
		t.Fatalf("file-discovered config delivered helper path %s", q.NSConfigName)
	}
	dev, root, err := developmentRequest(r, lease.Layout().Identity.Target, Request{Port: 5173, HMRHost: "127.0.0.1"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	if dev.NSConfigName != "" {
		t.Fatalf("file-discovered config delivered helper path %s", dev.NSConfigName)
	}
}
