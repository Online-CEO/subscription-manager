#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = process.cwd();
const WRANGLER_TOML = path.join(ROOT, 'wrangler.toml');
const PROD_TITLE = 'SUBSCRIPTIONS_KV';
const PREVIEW_TITLE_CANDIDATES = ['SUBSCRIPTIONS_KV_PREVIEW', 'SUBSCRIPTIONS_KV_preview'];

function run(command) {
  return execSync(command, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function listNamespaces() {
  const output = run('npx wrangler kv namespace list')
    .replace(/^\s*Proxy environment variables detected\.[^\r\n]*\r?\n/, '');
  const parsed = JSON.parse(output);
  if (!Array.isArray(parsed)) throw new Error('Wrangler 返回的 namespace 列表不是数组');
  return parsed;
}

function readWorkerName() {
  const content = fs.readFileSync(WRANGLER_TOML, 'utf8');
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    if (/^\s*\[/.test(line)) break;

    const match = line.match(/^\s*name\s*=\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(?:#.*)?$/);
    if (match) return match[1] || match[2] || match[3];
  }

  return null;
}

function namespaceTitlesFor(title) {
  const workerName = readWorkerName();
  return workerName ? [title, `${workerName}-${title}`] : [title];
}

function findNamespace(namespaces, title) {
  const expectedTitles = namespaceTitlesFor(title);
  return namespaces.find(ns => expectedTitles.includes(ns.title));
}

function ensureNamespace(title) {
  let namespaces = listNamespaces();
  // Wrangler 会用项目名作为 namespace title 前缀；只匹配当前项目，避免误用其他 Worker 的同名 binding。
  let found = findNamespace(namespaces, title);
  if (found && found.id) return found;

  console.log(`[setup-kv] Namespace ${title} 不存在，开始创建...`);
  run(`npx wrangler kv namespace create ${title}`);

  namespaces = listNamespaces();
  found = findNamespace(namespaces, title);
  if (!found || !found.id) {
    throw new Error(`创建失败：未找到 namespace ${title}`);
  }
  return found;
}

// Existing deployments must retain the precise namespace already bound to the
// running Worker. Never infer that binding from a namespace title or create
// replacement namespaces while deploying an existing service.
async function resolveExistingProductionNamespace({ accountId, token, workerName, expectedCrons, fetchImpl = fetch }) {
  if (!/^[a-f0-9]{32}$/i.test(accountId || '') || !token || !workerName) {
    throw new Error('Existing-only deployment requires CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN and the Worker name');
  }
  const api = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
  const read = async (path) => {
    let response;
    try {
      response = await fetchImpl(api + path, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(15000)
      });
    } catch {
      throw new Error('Cloudflare binding metadata request failed; deployment stopped');
    }
    if (!response.ok) {
      throw new Error(`Cloudflare binding metadata request returned HTTP ${response.status}; deployment stopped`);
    }
    let envelope;
    try { envelope = await response.json(); } catch {
      throw new Error('Cloudflare returned invalid binding metadata; deployment stopped');
    }
    if (envelope?.success !== true || !envelope.result) {
      throw new Error('Cloudflare binding metadata unavailable; deployment stopped');
    }
    return envelope.result;
  };
  const scriptPath = `/workers/scripts/${encodeURIComponent(workerName)}`;
  const getKvId = (bindings) => {
    const named = Array.isArray(bindings) ? bindings.filter(binding => binding.name === PROD_TITLE) : [];
    if (named.length !== 1 || named[0].type !== 'kv_namespace' ||
        !/^[a-f0-9]{32}$/i.test(named[0].namespace_id || '')) {
      throw new Error('Missing or ambiguous existing SUBSCRIPTIONS_KV binding; deployment stopped');
    }
    // Do not silently drop additional resource bindings from a deployed Worker.
    if (bindings.some(binding => binding.name !== PROD_TITLE &&
        !['plain_text', 'json', 'secret_text'].includes(binding.type))) {
      throw new Error('Unsupported additional resource binding; deployment stopped');
    }
    return named[0].namespace_id;
  };
  const settings = await read(scriptPath + '/settings');
  const id = getKvId(settings.bindings);
  // Settings can refer to a newer uploaded version. Independently confirm the
  // binding of the actual 100%-traffic deployment, and reject gradual rollouts.
  const deployments = await read(scriptPath + '/deployments');
  const versions = deployments.deployments?.[0]?.versions;
  if (!Array.isArray(versions) || versions.length !== 1 ||
      versions[0].percentage !== 100 || !/^[a-f0-9-]{36}$/i.test(versions[0].version_id || '')) {
    throw new Error('No unambiguous 100% production version; deployment stopped');
  }
  const active = await read(scriptPath + '/versions/' + versions[0].version_id);
  if (getKvId(active.resources?.bindings) !== id) {
    throw new Error('Worker settings and active deployment binding differ; deployment stopped');
  }
  // This is namespace metadata, not the contents of the namespace.
  const namespace = await read(`/storage/kv/namespaces/${id}`);
  if (namespace.id !== id) {
    throw new Error('Existing KV namespace identity mismatch; deployment stopped');
  }
  if (expectedCrons !== undefined) {
    const remote = await read(scriptPath + '/schedules');
    const actual = Array.isArray(remote) ? remote : remote.schedules;
    if (!Array.isArray(actual) ||
        JSON.stringify(actual.map(entry => entry.cron).sort()) !== JSON.stringify([...expectedCrons].sort())) {
      throw new Error('Configured cron schedule differs from live production; deployment stopped');
    }
  }
  return id;
}

function readConfiguredCrons() {
  const text = fs.readFileSync(WRANGLER_TOML, 'utf8');
  const section = text.match(/^\[triggers\]\s*\r?\n([\s\S]*?)(?=^\[|$)/m);
  // Existing project uses one inline JSON-compatible cron array. Fail closed
  // rather than interpreting other TOML formats or overwriting remote cron.
  const match = section && text.split(/^\[triggers\]\s*\r?\n/m)[1]?.split(/^\[/m)[0].match(/^crons\s*=\s*(\[[^\r\n]+\])\s*$/m);
  if (!match) throw new Error('Cannot verify configured cron schedule; deployment stopped');
  const values = JSON.parse(match[1]);
  if (!Array.isArray(values) || values.some(v => typeof v !== 'string')) throw new Error('Invalid cron schedule');
  return values;
}

function updateWranglerToml(prodId, previewId) {
  let content = fs.readFileSync(WRANGLER_TOML, 'utf8');

  content = content.replace(/\n# KV 命名空间配置（自动生成）[\s\S]*?(?=\n# 环境变量|\n\[vars\]|\n# 定时任务配置|\n\[triggers\]|$)/m, '\n');
  content = content.replace(/\n\[\[kv_namespaces\]\][\s\S]*?(?=\n\[|\n#|$)/g, '\n');

  const kvBlock = `\n# KV 命名空间配置（自动生成）\n[[kv_namespaces]]\nbinding = "SUBSCRIPTIONS_KV"\nid = "${prodId}"\n${previewId ? `preview_id = "${previewId}"\n` : ''}`;

  if (content.includes('\n[triggers]')) {
    content = content.replace('\n[triggers]', `${kvBlock}\n[triggers]`);
  } else {
    content = `${content.trimEnd()}\n${kvBlock}\n`;
  }

  fs.writeFileSync(WRANGLER_TOML, content, 'utf8');
}

async function main() {
  if (!fs.existsSync(WRANGLER_TOML)) {
    throw new Error('未找到 wrangler.toml，请在项目根目录执行');
  }

  if (process.argv.includes('--existing-only')) {
    const id = await resolveExistingProductionNamespace({
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      token: process.env.CLOUDFLARE_API_TOKEN,
      workerName: readWorkerName(),
      expectedCrons: readConfiguredCrons()
    });
    updateWranglerToml(id, null);
    console.log('[setup-kv] Existing production binding verified and retained; no namespace created.');
    return;
  }

  const prod = ensureNamespace(PROD_TITLE);

  let preview = null;
  const namespaces = listNamespaces();
  for (const name of PREVIEW_TITLE_CANDIDATES) {
    preview = findNamespace(namespaces, name);
    if (preview && preview.id) break;
  }
  if (!preview || !preview.id) {
    preview = ensureNamespace('SUBSCRIPTIONS_KV_PREVIEW');
  }

  updateWranglerToml(prod.id, preview.id);

  console.log('[setup-kv] 完成 ✅');
  console.log(`[setup-kv] SUBSCRIPTIONS_KV: ${prod.id}`);
  console.log(`[setup-kv] SUBSCRIPTIONS_KV_PREVIEW: ${preview.id}`);
  console.log('[setup-kv] 已更新 wrangler.toml');
}

if (require.main === module) {
  main().catch(error => {
    console.error('[setup-kv] Failed:', error.message);
    process.exitCode = 1;
  });
}
module.exports = { resolveExistingProductionNamespace, updateWranglerToml };
