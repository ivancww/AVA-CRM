import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const workerSource = fs.readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const registrationSource = fs.readFileSync(new URL('../app-shell.js', import.meta.url), 'utf8');
const appSource = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const packageSource = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const policyExtractionAsset = './policy-extraction.js';
const existingShellAssets = [
  './',
  './index.html',
  './app.js',
  './admin-ui.js',
  './ava-entry.js',
  './crm-core.js',
  './styles.css',
  './design-system.css',
  './manifest.webmanifest',
  './package.json',
  './sw.js'
];

function loadWorker({ cacheNames = [], packageVersion = packageSource.version, fetchImpl, offlineFallback } = {}) {
  const listeners = {};
  const deleted = [];
  const opened = [];
  const cache = { addAll: async () => undefined, put: async () => undefined };
  const networkFetch = fetchImpl || (async () => { throw new Error('offline'); });
  const fetchWithRelease = async (request) => {
    const requestUrl = new URL(request?.url || request, 'https://example.test/CRM/sw.js');
    if (requestUrl.pathname.endsWith('/package.json')) return new Response(JSON.stringify({ version: packageVersion }), { status: 200 });
    return networkFetch(request);
  };
  const context = {
    URL,
    Response,
    Promise,
    fetch: fetchWithRelease,
    caches: {
      open: async (name) => { opened.push(name); return cache; },
      keys: async () => cacheNames,
      delete: async (name) => { deleted.push(name); return true; },
      match: async () => offlineFallback
    },
    self: {
      location: { origin: 'https://example.test', href: 'https://example.test/CRM/sw.js' },
      clients: { claim: async () => undefined },
      skipWaiting: async () => undefined,
      addEventListener: (type, listener) => { listeners[type] = listener; }
    }
  };
  vm.runInNewContext(workerSource, context);
  return { listeners, deleted, opened };
}

test('service worker owns only CRM resources and cleans only CRM shell caches', async () => {
  const activation = loadWorker({ cacheNames: ['ava-crm-shell', 'ava-crm-shell-0.4.1', 'ava-crm-shell-0.5.2', 'ava-crm-shell-0.5.3', 'ava-crm-shell-0.5.4', 'ava-platform-shell', 'other-app-shell'] });
  await new Promise((resolve) => activation.listeners.activate({ waitUntil: resolve }));
  assert.deepEqual(activation.deleted, ['ava-crm-shell', 'ava-crm-shell-0.4.1', 'ava-crm-shell-0.5.2', 'ava-crm-shell-0.5.3', 'ava-crm-shell-0.5.4']);
});

test('formal release version deterministically changes the App Shell cache identity', async () => {
  const release = loadWorker({ packageVersion: '0.5.0' });
  await new Promise((resolve) => release.listeners.install({ waitUntil: resolve }));
  assert.ok(release.opened.includes('ava-crm-shell-0.5.0'));
  assert.doesNotMatch(workerSource, /const CACHE_NAME\s*=/);
});

test('App Shell includes the policy extraction module and retains existing assets', () => {
  for (const asset of existingShellAssets) {
    assert.ok(workerSource.includes(`'${asset}'`), `missing existing App Shell asset: ${asset}`);
  }
  assert.ok(workerSource.includes(`'${policyExtractionAsset}'`));
  assert.ok(appSource.includes("from './policy-extraction.js';"));
  assert.ok(workerSource.includes("'./policy-editor.js'"));
  assert.ok(appSource.includes("from './policy-editor.js';"));
});

test('navigation and shell resources use network-first with offline fallback', async () => {
  const requests = [];
  const { listeners } = loadWorker({ fetchImpl: async (request) => {
    requests.push(request);
    return new Response('fresh', { status: 200 });
  } });
  let response;
  listeners.fetch({
    request: { method: 'GET', url: 'https://example.test/CRM/index.html', mode: 'navigate', destination: 'document' },
    respondWith: (promise) => { response = promise; }
  });
  assert.equal((await response).status, 200);
  assert.equal(requests.length, 1);
});

test('offline shell requests remain supported when release metadata is unavailable', async () => {
  const { listeners } = loadWorker({ fetchImpl: async () => { throw new Error('offline'); }, offlineFallback: new Response('cached shell', { status: 200 }) });
  let response;
  listeners.fetch({
    request: { method: 'GET', url: 'https://example.test/CRM/index.html', mode: 'navigate', destination: 'document' },
    respondWith: (promise) => { response = promise; }
  });
  assert.equal((await response).status, 200);
});

test('direct and Platform-style launches use the CRM-owned scope and force a worker check', async () => {
  const calls = [];
  const listeners = {};
  const context = {
    navigator: { serviceWorker: {
      controller: {},
      addEventListener: (type, listener) => { listeners[type] = listener; },
      register: async (script, options) => {
        calls.push({ script, options });
        return { update: async () => calls.push({ update: true }) };
      }
    } },
    window: { location: { reload: () => undefined } }
  };
  const body = registrationSource.replace(/^export /gm, '');
  vm.runInNewContext(`${body}\nregisterAppShellUpdate({ navigatorObject: navigator, windowObject: window });`, context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    { script: './sw.js', options: { scope: './', updateViaCache: 'none' } },
    { update: true }
  ]);
  assert.ok(listeners.controllerchange);
});

test('controllerchange reload is bounded to one reload per page', () => {
  const listeners = {};
  let reloads = 0;
  const context = {
    navigator: { serviceWorker: { addEventListener: (type, listener) => { listeners[type] = listener; }, register: async () => ({ update: async () => undefined }) } },
    window: { location: { reload: () => { reloads += 1; } } }
  };
  const body = registrationSource.replace(/^export /gm, '');
  vm.runInNewContext(`${body}\nregisterAppShellUpdate({ navigatorObject: navigator, windowObject: window });`, context);
  listeners.controllerchange();
  listeners.controllerchange();
  assert.equal(reloads, 1);
});

test('update lifecycle never clears CRM user storage', () => {
  assert.doesNotMatch(workerSource, /localStorage\.clear\(|indexedDB\.deleteDatabase\(|localStorage\.removeItem\(/);
  assert.match(workerSource, /CACHE_PREFIX/);
  assert.match(fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8'), /fetch\('\.\/package\.json', \{ cache: 'no-store' \}\)/);
  assert.match(fs.readFileSync(new URL('../manifest.webmanifest', import.meta.url), 'utf8'), /"scope":"\.\/"/);
  assert.match(workerSource, /package\.json/);
  assert.match(workerSource, /clients\.claim\(\)/);
});

test('release contract uses package.json for the visible version and startup update check', () => {
  assert.equal(packageSource.version, '0.5.5');
  assert.match(appSource, /fetch\('\.\/package\.json', \{ cache: 'no-store' \}\)/);
  assert.match(appSource, /registerAppShellUpdate\(\)\.catch/);
  assert.match(registrationSource, /registration\.update\(\)/);
});
test('v0.5.5 package and lockfile share the release identity', () => {
 const lock=JSON.parse(fs.readFileSync(new URL('../package-lock.json',import.meta.url),'utf8'));
 assert.equal(packageSource.version,'0.5.5');assert.equal(lock.version,packageSource.version);assert.equal(lock.packages[''].version,packageSource.version);
});
