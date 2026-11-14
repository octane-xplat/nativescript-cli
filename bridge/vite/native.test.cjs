const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const native = require('./native.cjs');

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-native-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1', main: 'app.js' }));
  fs.writeFileSync(path.join(dir, 'app.js'), '// entry\n');
  return dir;
}

function payload(projectDir, extra = {}) {
  return {
    mode: 'native-bundle', platform: 'ios', configuration: 'debug',
    projectDir, appPath: projectDir,
    entry: fs.realpathSync(path.join(projectDir, 'app.js')),
    directory: path.join(projectDir, 'out'),
    cacheDirectory: path.join(projectDir, 'cache'),
    nativeInputs: [], nativeSources: [], inactiveNativeRoots: [],
    ...extra,
  };
}

function keepEnv(t) {
  const previous = process.env.NATIVESCRIPT_CONFIG_NAME;
  t.after(() => {
    if (previous === undefined) delete process.env.NATIVESCRIPT_CONFIG_NAME;
    else process.env.NATIVESCRIPT_CONFIG_NAME = previous;
  });
}

// No engine is installed in these fixture projects; helper validation and its
// environment contract run before engine resolution reports 'unavailable'.
test('native helper publishes NATIVESCRIPT_CONFIG_NAME for a supplied config file', async t => {
  keepEnv(t);
  const dir = project();
  const configFile = path.join(dir, 'ns-config.json');
  fs.writeFileSync(configFile, JSON.stringify({ id: 'org.example.app' }));
  await assert.rejects(native(payload(dir, { nsConfigName: configFile }), () => {}),
    error => error && error.code === 'unavailable');
  assert.equal(process.env.NATIVESCRIPT_CONFIG_NAME, configFile);
});

test('native helper leaves NATIVESCRIPT_CONFIG_NAME unset without a supplied config', async t => {
  keepEnv(t);
  delete process.env.NATIVESCRIPT_CONFIG_NAME;
  const dir = project();
  await assert.rejects(native(payload(dir), () => {}),
    error => error && error.code === 'unavailable');
  assert.equal(process.env.NATIVESCRIPT_CONFIG_NAME, undefined);
});

test('native helper rejects a relative supplied config path', async t => {
  keepEnv(t);
  delete process.env.NATIVESCRIPT_CONFIG_NAME;
  const dir = project();
  await assert.rejects(native(payload(dir, { nsConfigName: 'ns-config.json' }), () => {}),
    error => error && error.code === 'invalid_input');
  assert.equal(process.env.NATIVESCRIPT_CONFIG_NAME, undefined);
});
