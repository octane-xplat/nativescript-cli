'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { stripTypeScriptTypes, createRequire } = require('node:module');
const coreAdapter=require('./core.cjs');
const legacyHooks=require('./hooks.cjs');
const expandNativeSources=require('./native-sources.cjs');
const swiftPackages=require('./swift-packages.cjs');
const masonMetadata=require('./mason.cjs');
const gestureMetadata=require('./gesturehandler.cjs');
const { pathToFileURL } = require('node:url');
const configNames = ['nativescript.config.ts', 'nativescript.config.js', 'nativescript.config.cjs', 'nativescript.config.mjs', 'nativescript.config.json'];
const safeFailures = new WeakSet();
function fail(code, message) {
  const error = Object.assign(new Error(message), { code, safeResolve: true });
  safeFailures.add(error);
  throw error;
}
function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_input', `${label} must be an object`);
  return value;
}
async function resolve({ projectDir, config: supplied, configSources = [] }) {
  if (!path.isAbsolute(projectDir || '')) fail('invalid_input', 'Project directory must be absolute');
  const sources = new Map(), packages = new Map(), edges = [], contributions = [], nativeSourceGroups = [];
  function read(file) {
    const bytes = fs.readFileSync(file);
    sources.set(fs.realpathSync(file), crypto.createHash('sha256').update(bytes).digest('hex'));
    return bytes.toString('utf8');
  }
  function json(file) {
    try { return object(JSON.parse(read(file)), 'package/config JSON'); }
    catch (e) { if (safeFailures.has(e)) throw e; fail('invalid_input', 'Cannot read valid package/config JSON; check the selected project and installed packages'); }
  }
  async function config(dir, required) {
    const found = configNames.filter(name => fs.existsSync(path.join(dir, name)));
    const compiledPair = found.length === 2 && found[0] === 'nativescript.config.ts' && found[1] === 'nativescript.config.js';
    if (found.length > 1 && !compiledPair) fail('invalid_input', 'Multiple NativeScript config files; retain one config or the TypeScript/JavaScript producer pair');
    if (!found.length) {
      if (required) fail('invalid_input', 'NativeScript config missing; create nativescript.config.js, .cjs, .mjs, .ts or .json');
      return {};
    }
    const file = path.join(dir, found[0]);
    // NativeScript 9.1.1 selects TS over a published JS companion. Retain both
    // source identities, but never execute the inactive companion or fall back
    // to it when evaluation of the authored config fails.
    if (compiledPair) read(path.join(dir, 'nativescript.config.js'));
    let value;
    try {
      const text = read(file);
      if (file.endsWith('.json')) value = JSON.parse(text);
      else if (file.endsWith('.ts')) {
        // NativeScript configs commonly use regular imports for names used only
        // as types. Node's eraser preserves those imports; a project-installed
        // TypeScript compiler removes them with the same CommonJS contract used
        // by the canonical config evaluator. Never install or find a global one.
        let compiler, incompatibleCompiler = false;
        for (const base of [...new Set([dir, root])]) {
          const req = createRequire(path.join(base, 'package.json'));
          for (const name of ['typescript-classic', 'typescript']) {
            let installed;
            try { installed = req.resolve(name); } catch (e) { if(e.code==='MODULE_NOT_FOUND')continue; throw e; }
            const candidate = req(installed);
            // An isolated workspace may install the native TypeScript checker,
            // whose entry only exports a version. Try the app's installed
            // classic compiler before rejecting that unsupported API shape.
            if(typeof candidate.transpileModule!=='function'||!candidate.ModuleKind){incompatibleCompiler=true;continue;}
            compiler = candidate;
            break;
          }
          if(compiler)break;
        }
        if (!compiler && incompatibleCompiler) fail('unavailable','Installed TypeScript config compiler is incompatible');
        if (!compiler && !stripTypeScriptTypes) fail('unavailable', 'TypeScript config needs a project-installed TypeScript compiler or Node with stripTypeScriptTypes support (22.13 or newer); use JavaScript config on older Node');
        const code = compiler ? compiler.transpileModule(text, {fileName:file,compilerOptions:{module:compiler.ModuleKind.CommonJS}}).outputText : stripTypeScriptTypes(text, { mode: 'strip' });
        const module = new (require('node:module').Module)(file);
        module.filename = file;
        module.paths = require('node:module').Module._nodeModulePaths(dir);
        // Native Node ESM loading supports type-only config imports without a compiler install.
        if (!compiler && /\b(?:import|export)\b/.test(code)) value = await import(pathToFileURL(file).href);
        else { module._compile(code, file); value = module.exports; }
      } else value = await import(pathToFileURL(file).href);
      value = value.default ?? value;
      if (typeof value === 'function') value = await value({ ...process.env });
      return object(value, 'NativeScript config');
    } catch (e) {
      if (safeFailures.has(e)) throw e;
      if (e.code === 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING') fail('unavailable', 'Installed plugin TypeScript config requires a project-installed TypeScript compiler on this Node version');
      fail('invalid_input', 'NativeScript config evaluation failed; check syntax and installed config imports (no installation was attempted)');
    }
  }
  function keys(value, allowed, label) {
    object(value, label);
    for (const key of Object.keys(value)) if (!allowed.includes(key)) fail('unavailable', `Unsupported ${label} field ${key.replace(/[^a-zA-Z0-9_-]/g, '?')}; migrate it to a supported native contribution before preparing`);
  }
  function directory(dir, value, fallback) {
    if (value !== undefined && (typeof value !== 'string' || !value)) fail('invalid_input', 'Config paths must be nonempty strings');
    const resolved = path.resolve(dir, value ?? fallback);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) fail('invalid_input', 'Configured app/resources directory does not exist; create it or correct its config path');
    return fs.realpathSync(resolved);
  }
  function inactiveApple(value,platform){
    if(value===undefined)return undefined;
    keys(value,['SPMPackages','discardUncaughtJsExceptions'],platform+' declaration');
    const declared={};
    if(value.discardUncaughtJsExceptions!==undefined){
      if(typeof value.discardUncaughtJsExceptions!=='boolean')fail('invalid_input',platform+' discardUncaughtJsExceptions must be boolean');
      declared.discardUncaughtJsExceptions=value.discardUncaughtJsExceptions;
    }
    if(value.SPMPackages!==undefined){
      try{declared.spmPackages=swiftPackages.parse(value.SPMPackages);}catch{fail('invalid_input',platform+' Swift package declaration is invalid');}
    }
    return declared;
  }
  function collect(dir, owner, cfg, resources, metadata=new Set()) {
    keys(cfg, ['id', 'appPath', 'appResourcesPath', 'buildPath', 'ios', 'android', 'visionos', 'tvos', 'cli', 'bundler', 'bundlerConfigPath', 'hooks'], 'config');
    if(dir!==root && ['cli','bundler','bundlerConfigPath','hooks'].some(key=>cfg[key]!==undefined))fail('unavailable','Bundler and CLI configuration belongs to the application');
    if (cfg.ios !== undefined) keys(cfg.ios, ['NativeSource','SPMPackages'], 'iOS config');
    if(cfg.ios?.SPMPackages!==undefined){
      let declared;
      try{declared=swiftPackages.parse(cfg.ios.SPMPackages);}catch(e){fail(e.code==='unavailable'?'unavailable':'invalid_input','SPMPackages require named local paths or HTTPS repositories with supported requirements and library products');}
      const origin=dir===root&&supplied!==undefined
        ?(configSources.length?configSources[0]:fail('invalid_input','A supplied config declaring SPMPackages requires at least one config source'))
        :configNames.map(name=>path.join(dir,name)).find(fs.existsSync);
      for(const spm of declared){
        let manifest=origin;
        if(spm.path){try{manifest=swiftPackages.local(root,spm,read,dir);}catch(e){fail(e.code==='unavailable'?'unavailable':'invalid_input','Local Swift packages require an existing ordinary Package.swift and supported source tree at the app-relative path');}}
        contributions.push({packageDirectory:owner,platform:'ios',kind:spm.path?'spm':'spm-remote',path:manifest,spm});
      }
    }
    if(cfg.ios?.NativeSource!==undefined){
      let groups;
      try{groups=expandNativeSources(dir,cfg.ios.NativeSource);}catch(e){fail(e.code==='unavailable'?'unavailable':'invalid_input','NativeSource requires unique named paths matching supported ordinary iOS source/header/modulemap files');}
      for(const group of groups){
        nativeSourceGroups.push({name:group.name,path:group.pattern,root:group.base,files:[...new Set(group.files.map(f=>f.realPath))].sort(),...(dir!==root?{packageDirectory:owner,selector:cfg.ios.NativeSource.find(source=>source.name===group.name).path}:{})});
        for(const file of group.files){read(file.realPath);contributions.push({packageDirectory:owner,platform:'ios',kind:file.kind,path:file.realPath});}
      }
    }
    if (cfg.android !== undefined) keys(cfg.android, ['v8Flags', 'markingMode'], 'Android config');
    for (const key of ['v8Flags', 'markingMode']) if (cfg.android?.[key] !== undefined && typeof cfg.android[key] !== 'string') fail('invalid_input', 'Android runtime settings must be strings');
    if (dir !== root) legacyHooks.inventory(dir, read);
    function walk(folder, platform) {
      if (!fs.existsSync(folder)) return;
      const usageFile = path.join(folder, 'native-api-usage.json');
      const platformRoot = path.join(dir, 'platforms', platform);
      const resourceRoot = resources && path.join(resources, platform === 'ios' ? 'iOS' : 'Android');
      let usageInventory;
      if ((folder === platformRoot || folder === resourceRoot) && fs.existsSync(usageFile)) {
        if (resources) fail('unavailable', 'Application native API filtering requires a qualified filtering producer; this backend does not apply that configuration');
        if (!fs.lstatSync(usageFile).isFile()) fail('unavailable', 'Plugin native API usage must be an ordinary file');
        const usage = json(usageFile);
        keys(usage, ['uses', 'blacklist'], 'plugin native API usage');
        for (const name of ['uses', 'blacklist']) {
          if (usage[name] !== undefined && (!Array.isArray(usage[name]) || usage[name].some(item => typeof item !== 'string' || !item.trim() || /[\r\n\0]/.test(item)))) {
            fail('invalid_input', 'Plugin native API usage requires arrays of nonempty one-line patterns');
          }
        }
        // Upstream activates these plugin recommendations only with an app
        // filtering declaration. Keep their identity without inventing filters
        // or applying blacklists to this backend's default metadata generation.
        usageInventory = usageFile;
      }
      // A native package owns its implementation subtree; do not also compile its
      // Sources through the application target. Hash inputs without tool caches.
      if (platform === 'ios') {
        const manifests = fs.readdirSync(folder).filter(n => n === 'Package.swift' || n.endsWith('.podspec'));
        if (manifests.length) {
          const hash = p => { for (const e of fs.readdirSync(p,{withFileTypes:true})) { if (['.build','.swiftpm'].includes(e.name)) continue; const f=path.join(p,e.name); if(e.isSymbolicLink()) fail('unavailable','Native package symlinks are unsupported'); if(e.isDirectory()) hash(f); else read(f); } };
          hash(folder);
          if (fs.existsSync(path.join(folder,'Podfile'))) manifests.push('Podfile');
          for (const name of manifests.sort()) contributions.push({packageDirectory:owner,platform,kind:name==='Package.swift'?'spm':'pods',path:fs.realpathSync(path.join(folder,name))});
          return;
        }
      }
      for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name, 'en'))) {
        const file = path.join(folder, entry.name);
        // Packaged Gradle state is not an authored native input. Keep this
        // exclusion at the plugin's platform root, never in resources/assets.
        if (platform === 'android' && folder === platformRoot && entry.name === '.gradle' && entry.isDirectory()) continue;
        if (entry.isSymbolicLink()) fail('unavailable', 'Symlinks inside native contribution trees are unsupported; use a linked package root instead');
        if (!resources && folder === platformRoot && entry.isFile() && /^(?:README|UPSTREAM)(?:\.(?:md|markdown|txt|rst))?$/i.test(entry.name)) { read(file); continue; }
        if (!resources && entry.isFile() && path.relative(platformRoot,file).startsWith('typings'+path.sep) && entry.name.endsWith('.d.ts')) { read(file); continue; }
        if (file === usageInventory) continue;
        if(entry.isFile()&&metadata.has(fs.realpathSync(file))){read(file);continue;}
        // Packaged static libraries can retain their producer's Swift pins and
        // legal notices beside the actual inputs. Preserve their source identity
        // without compiling legal text, installing another dependency graph or
        // replacing this application's Package.resolved with producer pins.
        const legal = /(?:^|\.)(?:LICENSE|NOTICE)(?:[-_][A-Za-z0-9_-]+)?(?:\.(?:txt|md|markdown))?$/i.test(entry.name) ||
          /(?:^|\.)(?:LICENSE|NOTICE)[-_][A-Za-z0-9_.-]+\.(?:txt|md|markdown)$/i.test(entry.name);
        if(entry.isFile() && (entry.name==='Package.resolved' || legal)){read(file);continue;}
        if (entry.isDirectory() && !/\.(framework|xcframework|xcassets|bundle)$/.test(entry.name)) { walk(file, platform); continue; }
        let kind;
        const ext = path.extname(entry.name).toLowerCase();
        if (platform === 'ios') {
          if(ext==='.modulemap') kind='configuration';
          else if (entry.name === 'Podfile' || ext === '.podspec') kind = 'pods';
          else if (entry.name === 'Package.swift') kind = 'spm';
          else if (['.swift', '.m', '.mm', '.h', '.c', '.cpp'].includes(ext)) kind = 'source';
          else if (['.framework', '.xcframework', '.a'].includes(ext)) kind = 'framework';
          else if (['.plist', '.xcconfig', '.entitlements'].includes(ext)) kind = 'configuration';
          else if (['.xcassets', '.bundle', '.png', '.jpg', '.jpeg', '.storyboard', '.xib', '.strings', '.json', '.metallib'].includes(ext)) kind = 'resource';
        } else {
          if (['.aar', '.jar', '.so'].includes(ext)) kind = 'library';
          else if (['.java', '.kt', '.c', '.cpp', '.h'].includes(ext)) kind = 'source';
          else if (['.gradle', '.properties', '.mdg'].includes(ext) || entry.name === 'AndroidManifest.xml' ||
            resources && file === path.join(resources, 'Android', 'google-services.json')) kind = 'configuration';
          else if (file.split(path.sep).includes('res') || file.split(path.sep).includes('assets')) kind = 'resource';
        }
        if (!kind) fail('unavailable', `Unsupported ${platform} native file type; migrate or remove the unrecognized contribution before preparing`);
        const real = fs.realpathSync(file);
        if (entry.isDirectory()) {
          // Hash bundle contents without representing them as independent contributions.
          const hashTree = p => { for (const e of fs.readdirSync(p, {withFileTypes:true})) { const f=path.join(p,e.name); if(e.isSymbolicLink()) fail('unavailable','Native bundle symlinks are unsupported'); if(e.isDirectory()) hashTree(f); else read(f); } };
          hashTree(real);
        } else read(real);
        contributions.push({ packageDirectory: owner, platform, kind, path: real });
      }
    }
    // The application's own top-level platforms/ is generated preparation
    // output (ns clean material), never authored input; it contributes nothing
    // and cannot invalidate resolution. Installed packages own their published
    // platforms/ trees, including the platform-root native-api-usage.json
    // inventory keyed by folder === platformRoot below.
    for (const platform of ['ios', 'android']) if (dir !== root) walk(path.join(dir, 'platforms', platform), platform);
    if (resources) {
      walk(path.join(resources, 'iOS'), 'ios');
      walk(path.join(resources, 'Android'), 'android');
    }
  }
  const root = fs.realpathSync(projectDir);
  const app = json(path.join(root, 'package.json'));
  // Upstream walks production dependencies breadth-first from each package's
  // authored `dependencies` order; remember that declared order per directory.
  const declared = new Map([[root, Object.keys(app.dependencies || {})]]);
  let cfg;
  if (supplied !== undefined) {
    cfg = object(supplied, 'NativeScript config');
    if (!Array.isArray(configSources) || !configSources.every(file => typeof file === 'string' && path.isAbsolute(file))) fail('invalid_input', 'Supplied config sources must be absolute file paths');
    if (configNames.some(name => fs.existsSync(path.join(root, name)))) fail('invalid_input', "Remove the project-root NativeScript config file; this project's configuration is supplied by the caller");
    for (const file of configSources) read(file);
  } else {
    cfg = await config(root, true);
  }
  if (typeof cfg.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(cfg.id)) fail('invalid_input', 'Config id must be a dotted application identifier');
  // The OTA handoff must preserve every evaluated value; JSON omission is not
  // a supported normalization for canonical fingerprint inputs.
  function serializable(value) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number' && Number.isFinite(value)) return;
    if (Array.isArray(value)) { for (const item of value) serializable(item); return; }
    if (value && Object.getPrototypeOf(value) === Object.prototype) { for (const item of Object.values(value)) serializable(item); return; }
    fail('unavailable', 'Native config must contain finite JSON values without omitted fields');
  }
  serializable(cfg);
  if (cfg.buildPath !== undefined && (typeof cfg.buildPath !== 'string' || !cfg.buildPath)) fail('invalid_input', 'Config buildPath must be a nonempty string');
  const normalized = { nativeConfig: cfg, appPath: directory(root, cfg.appPath, 'app'), appResourcesPath: directory(root, cfg.appResourcesPath, 'App_Resources'), android: cfg.android ?? {} };
  if(cfg.visionos!==undefined)normalized.visionOS=inactiveApple(cfg.visionos,'visionOS');
  if(cfg.tvos!==undefined)normalized.tvOS=inactiveApple(cfg.tvos,'tvOS');
  if(cfg.cli!==undefined){
    keys(cfg.cli,['packageManager'],'CLI config');
    if(cfg.cli.packageManager!==undefined){
      if(!['bun','npm','pnpm','yarn'].includes(cfg.cli.packageManager))fail('invalid_input','CLI packageManager must be bun, npm, pnpm or yarn');
      normalized.packageManager=cfg.cli.packageManager;
    }
  }
  if(cfg.bundler!==undefined && cfg.bundler!=='vite')fail('unavailable','Only the Vite bundler is supported');
  if(cfg.bundlerConfigPath!==undefined && (typeof cfg.bundlerConfigPath!=='string'||!cfg.bundlerConfigPath))fail('invalid_input','bundlerConfigPath must be a nonempty path');
  let viteConfig=cfg.bundlerConfigPath;
  if(viteConfig===undefined && cfg.bundler==='vite'){
    const found=['ts','js','mjs','cjs','mts','cts'].map(ext=>`vite.config.${ext}`).filter(name=>fs.existsSync(path.join(root,name)));
    if(found.length>1)fail('invalid_input','Multiple Vite config files; select bundlerConfigPath explicitly');
    viteConfig=found[0];
  }
  if(viteConfig!==undefined){
    const file=path.resolve(root,viteConfig);
    if(!/\.(?:[cm]?[jt]s)$/.test(file)||!fs.existsSync(file)||!fs.statSync(file).isFile())fail('invalid_input','Vite config must name an existing JavaScript or TypeScript file');
    normalized.bundlerConfigPath=fs.realpathSync(file);
    read(normalized.bundlerConfigPath);
  }
  const hooks = legacyHooks.project(root, cfg.hooks, read, fail);
  collect(root, root, cfg, normalized.appResourcesPath);
  async function visit(dir, pkg, isRoot = false) {
    if (packages.has(dir)) return;
    if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') fail('invalid_input', 'Every resolved package must have a name and version');
    const native = pkg.nativescript !== undefined;
    const item = { name: pkg.name, version: pkg.version, directory: dir, native };
    packages.set(dir, item);
    if (!isRoot) declared.set(dir, Object.keys(pkg.dependencies || {}));
    if (!isRoot && native) {
      const core=pkg.name==='@nativescript/core';
      if(core&&!coreAdapter.supported(pkg,dir,read)) fail('unavailable','NativeScript core requires the reviewed 9.1.3 compatibility-hook contract');
      keys(pkg.nativescript, ['platforms','hooks'], 'package nativescript metadata');
      legacyHooks.plugin(dir, pkg.nativescript.hooks, read, fail);
      if (pkg.nativescript.platforms) {
        keys(pkg.nativescript.platforms, ['ios','android','windows','linux'], 'package platforms');
        for (const v of Object.values(pkg.nativescript.platforms)) if (typeof v !== 'string') fail('invalid_input','Native platform versions must be strings');
      }
      const pluginConfig = await config(dir, false);
      if(pluginConfig.visionos!==undefined)item.visionOS=inactiveApple(pluginConfig.visionos,'visionOS');
      if(pluginConfig.tvos!==undefined)item.tvOS=inactiveApple(pluginConfig.tvos,'tvOS');
      for (const key of ['id', 'appPath', 'appResourcesPath']) if (pluginConfig[key] !== undefined) fail('unavailable', 'App-only fields in plugin config are unsupported; move them to the application config');
      let metadata;
      try{metadata=masonMetadata(pkg,dir,read);}catch{fail('invalid_input','Packaged Mason provenance must match its artifact inventory');}
      try{for(const file of gestureMetadata(pkg,dir,read))metadata.add(file);}catch{fail('unavailable','GestureHandler producer marker differs from the qualified package');}
      collect(dir, dir, pluginConfig, undefined, metadata);
      item.android = pluginConfig.android ?? {};
      item.iosRequirement = pkg.nativescript.platforms?.ios ?? '';
      item.androidRequirement = pkg.nativescript.platforms?.android ?? '';
      item.windowsRequirement = pkg.nativescript.platforms?.windows ?? '';
      item.linuxRequirement = pkg.nativescript.platforms?.linux ?? '';
    }
    for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      if (pkg[key] !== undefined) object(pkg[key], key);
    }
    const runtimes = isRoot ? Object.fromEntries(Object.entries(pkg.devDependencies || {}).filter(([name]) => ['@nativescript/ios', '@nativescript/android'].includes(name))) : {};
    const deps = { ...runtimes, ...pkg.peerDependencies, ...pkg.dependencies, ...pkg.optionalDependencies };
    for (const name of Object.keys(deps).sort()) {
      if (!/^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/.test(name)) fail('invalid_input', 'Invalid dependency package name');
      // Walk Node's actual lookup locations, bypassing exports/main restrictions on package.json.
      const locations = require('node:module').Module._nodeModulePaths(dir);
      const file = locations.map(p => path.join(p, name, 'package.json')).find(fs.existsSync);
      if (!file) {
        if (Object.hasOwn(pkg.optionalDependencies || {}, name) || (pkg.peerDependenciesMeta?.[name]?.optional && !Object.hasOwn(pkg.dependencies || {}, name))) continue;
        fail('unavailable', 'Required dependency is not installed; install project dependencies explicitly before Resolve');
      }
      const target = fs.realpathSync(path.dirname(file));
      edges.push({ from: dir, name, directory: target, location: path.dirname(file) });
      if (!packages.has(target)) await visit(target, json(file));
    }
  }
  await visit(root, app, true);
  // Upstream applies each native package name once: getAllProductionPlugins
  // keeps the first occurrence in breadth-first dependency order, so the
  // install resolvable closest to the app root wins and duplicate nested
  // versions cannot contribute a second copy of the same native code. That
  // order is getProductionDependencies' queue emission: the app's declared
  // dependencies seed the queue in manifest order, each emitted package
  // enqueues its own declared dependencies, and the first dequeue of a
  // resolved directory wins. Peer, optional and development edges still
  // resolve but never advance a package's upstream position.
  const order = new Map([[root, 0]]);
  const dependencyOrder = [];
  {
    const adjacency = new Map(), resolvedEdge = new Map();
    for (const edge of edges) {
      (adjacency.get(edge.from) || adjacency.set(edge.from, []).get(edge.from)).push(edge.directory);
      resolvedEdge.set(`${edge.from}\0${edge.name}`, edge.directory);
    }
    const queue = [root];
    for (let i = 0; i < queue.length; i++) for (const next of adjacency.get(queue[i]) || []) if (!order.has(next)) { order.set(next, order.size); queue.push(next); }
    const seen = new Set(), production = [];
    for (const name of declared.get(root) || []) production.push(resolvedEdge.get(`${root}\0${name}`));
    for (let i = 0; i < production.length; i++) {
      const directory = production[i];
      if (directory === undefined || seen.has(directory)) continue;
      seen.add(directory);
      dependencyOrder.push(directory);
      for (const name of declared.get(directory) || []) production.push(resolvedEdge.get(`${directory}\0${name}`));
    }
  }
  const productionOrder = new Map(dependencyOrder.map((directory, index) => [directory, index]));
  const winners = new Map();
  for (const item of packages.values()) {
    if (!item.native || item.directory === root) continue;
    const winner = winners.get(item.name);
    const position = [productionOrder.get(item.directory) ?? Number.MAX_SAFE_INTEGER, order.get(item.directory) ?? Number.MAX_SAFE_INTEGER];
    if (!winner || position[0] < winner.position[0] || (position[0] === winner.position[0] && position[1] < winner.position[1])) winners.set(item.name, { directory: item.directory, position });
  }
  const dropped = new Set([...packages.values()].filter(item => item.native && item.directory !== root && winners.get(item.name)?.directory !== item.directory).map(item => item.directory));
  const appliedContributions = contributions.filter(c => !dropped.has(c.packageDirectory));
  let selectedContributions;
  try{selectedContributions=swiftPackages.mergeLocal(appliedContributions,root);}catch{fail('invalid_input','Conflicting local Swift package products or local/remote declarations');}
  // Explicit NativeSource groups can select a file already owned by an installed
  // native package. Compile physical membership once, preferring that package's
  // physical ownership over another selector or an app declaration.
  const membership=new Map();
  const ownership=c=>{
    if(c.packageDirectory===root)return 0;
    const relative=path.relative(c.packageDirectory,c.path);
    return relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative)?c.packageDirectory.length+1:1;
  };
  for(const c of selectedContributions){
    if(c.kind==='spm-remote')continue;
    const key=JSON.stringify([c.platform,c.kind,c.path]),previous=membership.get(key);
    if(!previous||ownership(c)>ownership(previous)||(ownership(c)===ownership(previous)&&c.packageDirectory<previous.packageDirectory))membership.set(key,c);
  }
  let remote;
  try{remote=swiftPackages.merge(selectedContributions,root);}catch{fail('invalid_input','Conflicting Swift package repositories, identities or plugin versions; select an explicit app version for the same repository');}
  for(const c of remote)membership.set(JSON.stringify(['spm-remote',c.spm.repositoryURL]),c);
  const result = { directory: projectDir, applicationID: cfg.id, config: normalized, packages: [...packages.values()].sort((a,b)=>a.directory.localeCompare(b.directory)), dependencies: edges, dependencyOrder, contributions:[...membership.values()], sources: [...sources].map(([path,digest])=>({path,digest})).sort((a,b)=>a.path.localeCompare(b.path)) };
  if (hooks.length) result.hooks = hooks;
  const appliedGroups=nativeSourceGroups.filter(group=>!dropped.has(group.packageDirectory));
  if(appliedGroups.length)result.nativeSourceGroups=appliedGroups;
  result.revision = crypto.createHash('sha256').update(JSON.stringify(result)).digest('hex');
  return result;
};

// Config code can throw arbitrary objects. Only resolver-created failures may
// cross the host boundary with remediation text.
module.exports = async payload => {
  try { return await resolve(payload); }
  catch (error) {
    if (safeFailures.has(error)) throw error;
    fail('invalid_input', 'Cannot read project resolution inputs; check config and installed native package files');
  }
};
