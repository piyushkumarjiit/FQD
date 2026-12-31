import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { validateConfig, validateConfigWarnings } from '../server/src/config';

const root = join(__dirname, '..');
let total = 0;
let failed = 0;
function assert(cond: boolean, name: string, info?: string) {
  total++;
  if (cond) console.log(`  ✓ [PASS] ${name}`);
  else {
    failed++;
    const detail = info ? ` -> ${info}` : '';
    console.error(`  ✗ [FAIL] ${name}${detail}`);
    console.log(`::error file=tests/deploy_config_tests.ts::[FAIL] ${name}${detail.replace(/\r?\n/g, ' ')}`);
  }
}
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception in deploy_config_tests:', err);
  console.log(`::error file=tests/deploy_config_tests.ts::[CRASH] ${err.message}`);
  process.exit(1);
});
function run(cmd: string, args: string[], env: Record<string, string> = {}, input?: string) {
  return spawnSync(cmd, args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...env }, input, timeout: 600_000 });
}
const hasDocker = run('docker', ['info']).status === 0;
const project = `ait-caddy-test-${process.pid}`;

console.log('Deploy config tests');
if (!hasDocker) {
  console.log('  - docker unavailable; skipping deploy config checks');
} else {
  const envPath = join(root, '.env');
  let createdEnv = false;
  try {
    writeFileSync(envPath, '# temporary dummy .env for compose config test\n', { flag: 'wx' });
    createdEnv = true;
  } catch (e: any) {
    if (e.code !== 'EEXIST') throw e;
  }
  try {
    // Compose's own model of the file, one mode at a time.
    const cfg = (profile: string) => {
      const r = run(
        'docker',
        ['compose', '--project-name', `${project}-${profile}`, '--profile', profile, 'config', '--no-env-resolution', '--format', 'json'],
        { SITE_ADDRESS: 'tracker.example.com' },
      );
      return r.status === 0 ? JSON.parse(r.stdout) : { error: r.stderr };
    };
    const configs: Record<string, any> = {};
    for (const p of ['public', 'internal', 'direct']) configs[p] = cfg(p);

  // Caddy files as Caddy itself resolves them, in the image compose pins.
  const caddyImage: string = configs.public.services?.['caddy-public']?.image ?? '';
  assert(/^caddy:\d+\.\d+[\w.-]*@sha256:[0-9a-f]{64}$/.test(caddyImage), 'Caddy image pinned by version and digest', caddyImage);

  const adapted: Record<string, any> = {};
  for (const f of ['Caddyfile.public', 'Caddyfile.internal']) {
    const r = run('docker', [
      'run', '--rm', '-e', 'SITE_ADDRESS=tracker.example.com',
      '-v', `${join(root, 'deploy/caddy', f)}:/etc/caddy/Caddyfile:ro`,
      caddyImage, 'caddy', 'adapt', '--config', '/etc/caddy/Caddyfile', '--pretty',
    ]);
    const json = r.stdout ? r.stdout.slice(r.stdout.indexOf('{')) : '';
    try {
      adapted[f] = JSON.parse(json);
    } catch {
      assert(false, `${f} adapts to JSON`, r.stderr.slice(-300));
      continue;
    }
    assert(true, `${f} adapts to JSON`);
  }

  const reverseProxy = (a: any) => {
    const routes = a?.apps?.http?.servers?.srv0?.routes ?? [];
    const handlers = routes.flatMap((r: any) => r.handle ?? []).flatMap((h: any) => h.routes ?? [h]).flatMap((h: any) => h.handle ?? [h]);
    return handlers.find((h: any) => h.handler === 'reverse_proxy');
  };

  for (const [mode, file] of [['public', 'Caddyfile.public'], ['internal', 'Caddyfile.internal']] as const) {
    const a = adapted[file];
    const appService = Object.keys(configs[mode].services ?? {}).find((n) => n.startsWith('fqd'));
    const rp = reverseProxy(a);
    assert(!!rp, `${mode}: adapted config has a reverse_proxy`);
    if (!rp) continue;
    // The upstream must name the compose service that actually runs the app.
    assert(rp.upstreams?.[0]?.dial === `${appService}:1455`, `${mode}: proxies to the running app service on 1455`, `${rp.upstreams?.[0]?.dial} vs ${appService}`);
    const set = rp.headers?.request?.set ?? {};
    assert(set['X-Real-Ip']?.[0] === '{http.request.remote.host}', `${mode}: overwrites X-Real-IP with the client address`, JSON.stringify(set));
    assert(!!set['X-Forwarded-Proto'], `${mode}: overwrites X-Forwarded-Proto`, JSON.stringify(set));
    const issuers = (a?.apps?.tls?.automation?.policies ?? []).flatMap((p: any) => p.issuers ?? []).map((i: any) => i.module);
    assert(
      issuers.includes('internal') === (mode === 'internal'),
      `${mode}: certificate issuance is ${mode === 'internal' ? 'the internal CA' : 'ACME/Let’s Encrypt'}`,
      JSON.stringify(issuers),
    );
  }

  // Regression: an IP-literal SITE_ADDRESS must complete TLS for clients that send no
  // SNI. Browsers and curl never send SNI for IP-literal URLs (RFC 6066), so without a
  // default certificate the handshake fails with "tlsv1 alert internal error".
  // `caddy adapt` cannot catch this, so drive a real handshake against the pinned image.
  const ipSite = '192.0.2.10'; // TEST-NET-1, never a local interface
  const tlsName = `${project}-internal-tls`;
  const tlsStarted = run('docker', [
    'run', '-d', '--name', tlsName,
    '-e', `SITE_ADDRESS=${ipSite}`,
    '-v', `${join(root, 'deploy/caddy/Caddyfile.internal')}:/etc/caddy/Caddyfile:ro`,
    '-p', '127.0.0.1::443',
    caddyImage,
  ]);
  try {
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      const logs = run('docker', ['logs', tlsName]);
      ready = `${logs.stdout ?? ''}${logs.stderr ?? ''}`.includes('serving initial configuration');
      if (!ready) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
    const mapped = (run('docker', ['port', tlsName, '443/tcp']).stdout ?? '').trim();
    const port = Number(mapped.split(':').pop());
    assert(tlsStarted.status === 0 && ready && port > 0, 'internal: Caddy starts with an IP SITE_ADDRESS', `${tlsStarted.stderr ?? ''}${tlsStarted.stdout ?? ''}`.slice(-300));
    // The probe connects with no servername, so it sends no SNI at all.
    const probe = [
      "const tls = require('node:tls');",
      "const s = tls.connect({ host: '127.0.0.1', port: Number(process.env.PROBE_PORT), rejectUnauthorized: false }, () => {",
      "  s.write('GET /api/health HTTP/1.1\\r\\nHost: ' + process.env.PROBE_HOST + '\\r\\nConnection: close\\r\\n\\r\\n');",
      '});',
      "let data = '';",
      "s.on('data', (d) => data += d);",
      "s.on('end', () => { console.log('PROBE_OK ' + data.split('\\r\\n')[0]); process.exit(0); });",
      "s.on('error', (e) => { console.log('PROBE_ERR ' + e.message); process.exit(1); });",
      "s.setTimeout(10000, () => { console.log('PROBE_ERR timeout'); process.exit(1); });",
    ].join('\n');
    const handshake = ready && port > 0
      ? run(process.execPath, ['-e', probe], { PROBE_PORT: String(port), PROBE_HOST: ipSite })
      : { status: 1, stdout: '', stderr: 'caddy never became ready' };
    assert(
      handshake.status === 0 && (handshake.stdout ?? '').startsWith('PROBE_OK HTTP/1.1 '),
      'internal: IP SITE_ADDRESS completes TLS for clients that omit SNI',
      `${handshake.stdout ?? ''}${handshake.stderr ?? ''}`.slice(-400),
    );
  } finally {
    run('docker', ['rm', '-f', tlsName]);
  }

  // Each profile's service set: one app service, sharing one data directory.
  for (const p of ['public', 'internal']) {
    const j = configs[p];
    const app = j.services?.['fqd-web'];
    const caddy = j.services?.[`caddy-${p}`];
    assert(!!app && !!caddy, `${p}: compose config parses`, j.error);
    if (!app || !caddy) continue;
    assert(!j.services?.['fqd'], `${p}: only one app service runs (direct mode's name not selected)`);
    assert(!app.ports, `${p}: app port not published`);
    assert(app.environment?.TRUST_PROXY === '1' && app.environment?.PORT === '1455', `${p}: TRUST_PROXY=1, fixed container port`);
    const caddyfile = (caddy.volumes ?? []).filter((v: any) => v.target === '/etc/caddy/Caddyfile');
    assert(
      caddyfile.length === 1 && caddyfile[0].type === 'bind' && caddyfile[0].source?.endsWith(`/deploy/caddy/Caddyfile.${p}`),
      `${p}: caddy mounts the ${p} Caddyfile`,
      JSON.stringify(caddyfile),
    );
    assert(caddy.ports.length >= 2, `${p}: caddy publishes 80/443`);
    assert(caddy.read_only === true && caddy.cap_drop?.includes('ALL') && caddy.cap_add?.includes('NET_BIND_SERVICE'), `${p}: caddy hardened`);
    assert(caddy.security_opt?.includes('no-new-privileges:true') && !!caddy.mem_limit && !!caddy.pids_limit && !!caddy.logging?.options?.['max-size'], `${p}: caddy limits`);
    assert(!!app.mem_limit && !!app.pids_limit && !!app.logging?.options?.['max-size'], `${p}: app limits`);
    assert(!!j.volumes?.caddy_data && !!j.volumes?.caddy_config, `${p}: named caddy volumes`);
  }
  const d = configs.direct;
  const dapp = d.services?.['fqd'];
  assert(!!dapp && !d.services?.['caddy-public'] && !d.services?.['caddy-internal'], 'direct: caddy off, original service name kept', d.error);
  assert(dapp?.environment?.TRUST_PROXY === '0' && dapp?.environment?.PORT === '1455' && dapp?.ports?.length === 1, 'direct: TRUST_PROXY=0, fixed container port, host port published');

  // The built image: the build pulls every base it references, then the bases must be pinned and the metadata inspected.
  const tag = `${project}-image:test`;
  const built = run('docker', ['build', '--quiet', '-t', tag, '.']);
  assert(built.status === 0, 'image builds from the Dockerfile', built.stderr.slice(-400));
  const froms = (readFileSync(join(root, 'Dockerfile'), 'utf8').match(/^FROM\s+(\S+)/gm) ?? []).map((l) => l.split(/\s+/)[1]);
  assert(froms.length > 0 && froms.every((img) => /^node:24-alpine@sha256:[0-9a-f]{64}$/.test(img)), 'every Dockerfile base image is pinned to node:24-alpine by digest', froms.join(' '));
  const exists = run('docker', ['image', 'inspect', tag, '--format', '{{.Id}}']);
  assert(built.status === 0 && exists.status === 0 && exists.stdout.trim().length > 0, 'built image exists', exists.stderr.slice(-200));
  if (built.status === 0) {
    const insp = run('docker', ['image', 'inspect', tag, '--format', '{{json .Config}}']);
    const c = insp.status === 0 ? JSON.parse(insp.stdout) : {};
    assert(c.Labels?.['org.opencontainers.image.base.name'] === 'docker.io/library/node:24-alpine', 'image carries OCI base image label', c.Labels?.['org.opencontainers.image.base.name']);
    assert(c.Labels?.['org.opencontainers.image.source']?.includes('FQD'), 'image carries OCI source label', JSON.stringify(c.Labels));
    assert(!!c.Labels?.['org.opencontainers.image.licenses'], 'image carries OCI license label');
    assert(c.User === 'node', 'image runs as the unprivileged node user', String(c.User));
    assert((c.Healthcheck?.Test ?? []).join(' ').includes('/api/health'), 'image healthcheck probes /api/health', JSON.stringify(c.Healthcheck));
    run('docker', ['image', 'rm', '-f', tag]);
  }
  } finally {
    if (createdEnv) {
      try {
        rmSync(envPath, { force: true });
      } catch {}
    }
  }
}

function parseSystemdUnit(content: string): Map<string, Map<string, string[]>> {
  const sections = new Map<string, Map<string, string[]>>();
  let currentSection = '';
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      if (!sections.has(currentSection)) sections.set(currentSection, new Map());
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx > 0 && currentSection) {
      const key = line.slice(0, eqIdx).trim();
      const val = line.slice(eqIdx + 1).trim();
      const sec = sections.get(currentSection)!;
      const list = sec.get(key) ?? [];
      list.push(val);
      sec.set(key, list);
    }
  }
  return sections;
}

// Recovery timer and service units (M3, m-d)
const recoveryTimer = parseSystemdUnit(readFileSync(join(root, 'deploy/fqd-agy-recovery.timer'), 'utf8'));
assert(Boolean(recoveryTimer.get('Timer')?.get('OnBootSec')?.length), 'fqd-agy-recovery.timer [Timer] has OnBootSec=');
assert(
  Boolean(recoveryTimer.get('Timer')?.get('OnUnitActiveSec')?.length),
  'fqd-agy-recovery.timer [Timer] has OnUnitActiveSec='
);
assert(!recoveryTimer.get('Timer')?.get('Persistent'), 'fqd-agy-recovery.timer [Timer] has no Persistent=');

const recoveryService = parseSystemdUnit(readFileSync(join(root, 'deploy/fqd-agy-recovery.service'), 'utf8'));
const timeoutVal = recoveryService.get('Service')?.get('TimeoutStartSec')?.[0];
assert(Boolean(timeoutVal && Number(timeoutVal) >= 240), 'fqd-agy-recovery.service [Service] TimeoutStartSec >= 240');
assert(
  Boolean(
    recoveryService.get('Service')?.get('ExecStart')?.includes(
      '/usr/local/bin/node /usr/local/bin/fqd-agy-recovery-driver.mjs'
    )
  ),
  'fqd-agy-recovery.service [Service] uses /usr/local/bin/node'
);
assert(
  recoveryService.get('Service')?.get('User')?.[0] !== 'agentic',
  'fqd-agy-recovery.service [Service] User is not hardcoded to agentic',
  recoveryService.get('Service')?.get('User')?.[0]
);

// Bare-metal deploy fixes: deploy.sh (executed in sandbox), fqd.service, nginx.conf
const bashCheck = run('bash', ['-n', join(root, 'deploy/deploy.sh')]);
assert(bashCheck.status === 0, 'deploy/deploy.sh passes bash -n syntax check', bashCheck.stderr);

const sandbox = mkdtempSync(join(tmpdir(), 'fqd-deploy-test-'));
try {
  const repoDir = join(sandbox, 'repo');
  const rootFs = join(sandbox, 'rootfs');
  const binDir = join(sandbox, 'bin');
  const callsLog = join(sandbox, 'calls.log');
  const fqdUserMarker = join(sandbox, 'user_fqd');

  mkdirSync(join(repoDir, 'deploy'), { recursive: true });
  mkdirSync(join(repoDir, 'server/dist'), { recursive: true });
  mkdirSync(join(repoDir, 'web/dist'), { recursive: true });
  mkdirSync(join(rootFs, 'etc/systemd/system'), { recursive: true });
  mkdirSync(join(rootFs, 'etc/nginx/sites-available'), { recursive: true });
  mkdirSync(join(rootFs, 'etc/nginx/sites-enabled'), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  writeFileSync(join(repoDir, 'deploy/deploy.sh'), readFileSync(join(root, 'deploy/deploy.sh'), 'utf8'));
  writeFileSync(join(repoDir, 'deploy/fqd.service'), readFileSync(join(root, 'deploy/fqd.service'), 'utf8'));
  writeFileSync(join(repoDir, 'deploy/nginx.conf'), readFileSync(join(root, 'deploy/nginx.conf'), 'utf8'));
  writeFileSync(join(repoDir, 'server/dist/server.mjs'), '// stub\n');
  writeFileSync(join(repoDir, 'web/dist/index.html'), '<!doctype html>\n');

  const writeStub = (name: string, body: string) => {
    const p = join(binDir, name);
    writeFileSync(p, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(p, 0o755);
  };

  const rewriteHelper = [
    'rewrite_args() {',
    '  REWRITTEN=()',
    '  for a in "$@"; do',
    '    case "$a" in',
    '      /opt/fqd|/opt/fqd/*|/etc/*) REWRITTEN+=("${SANDBOX_ROOTFS}${a}") ;;',
    '      *) REWRITTEN+=("$a") ;;',
    '    esac',
    '  done',
    '}',
  ].join('\n');

  writeStub('sudo', 'exec "$@"');
  writeStub(
    'id',
    'if [ "${1:-}" = "-u" ] && [ "${2:-}" = "fqd" ]; then\n  [ -f "$SANDBOX_USER_FQD" ] && exit 0 || exit 1\nfi\nPATH=/usr/bin:/bin exec id "$@"',
  );
  writeStub('useradd', 'echo "useradd $*" >> "$SANDBOX_CALLS"\ntouch "$SANDBOX_USER_FQD"');
  writeStub('chown', 'echo "chown $*" >> "$SANDBOX_CALLS"');
  writeStub('systemctl', 'echo "systemctl $*" >> "$SANDBOX_CALLS"');
  writeStub('nginx', 'echo "nginx $*" >> "$SANDBOX_CALLS"');
  writeStub('certbot', 'echo "certbot $*" >> "$SANDBOX_CALLS"');
  writeStub(
    'install',
    `${rewriteHelper}
ARGS=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|-g) shift 2 ;;
    *) ARGS+=("$1"); shift ;;
  esac
done
rewrite_args "\${ARGS[@]}"
PATH=/usr/bin:/bin exec install "\${REWRITTEN[@]}"`,
  );
  for (const cmd of ['mkdir', 'cp', 'tee', 'grep', 'sed', 'ln', '[', 'test']) {
    writeStub(cmd, `${rewriteHelper}\nrewrite_args "$@"\nPATH=/usr/bin:/bin exec ${cmd} "\${REWRITTEN[@]}"`);
  }
  const bashEnv = join(sandbox, 'bash_env.sh');
  writeFileSync(bashEnv, 'enable -n [ test\n');

  const deployRun = spawnSync('bash', ['deploy/deploy.sh'], {
    cwd: repoDir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${binDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
      BASH_ENV: bashEnv,
      DOMAIN: 'fqd.example.test',
      SANDBOX_ROOTFS: rootFs,
      SANDBOX_CALLS: callsLog,
      SANDBOX_USER_FQD: fqdUserMarker,
    },
    timeout: 30_000,
  });
  assert(deployRun.status === 0, 'deploy/deploy.sh runs cleanly in sandbox', `${deployRun.stdout}\n${deployRun.stderr}`);

  const calls = existsSync(callsLog) ? readFileSync(callsLog, 'utf8').split(/\r?\n/).filter(Boolean) : [];
  assert(
    calls.some((l) => l.startsWith('useradd ') && l.includes('--system') && /\bfqd$/.test(l)),
    'deploy/deploy.sh creates fqd system user when absent',
    calls.join(' | '),
  );
  assert(
    calls.some((l) => l.startsWith('chown ') && l.includes('fqd:fqd') && l.includes('/opt/fqd')),
    'deploy/deploy.sh chowns /opt/fqd to fqd:fqd',
    calls.join(' | '),
  );

  const generatedEnvPath = join(rootFs, 'opt/fqd/server/.env');
  assert(existsSync(generatedEnvPath), 'deploy/deploy.sh generates server/.env');
  if (existsSync(generatedEnvPath)) {
    const mode = statSync(generatedEnvPath).mode & 0o777;
    assert(mode === 0o600, 'deploy/deploy.sh writes server/.env with 0600 permissions', `mode=${mode.toString(8)}`);

    const parsedEnv: Record<string, string> = {};
    for (const line of readFileSync(generatedEnvPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) parsedEnv[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
    }
    assert(parsedEnv.TRUST_PROXY === '1', 'deploy/deploy.sh sets TRUST_PROXY=1 in server/.env', parsedEnv.TRUST_PROXY);
    assert(
      validateConfig(parsedEnv).length === 0,
      'generated server/.env passes validateConfig',
      validateConfig(parsedEnv).join('; '),
    );
    assert(
      validateConfigWarnings(parsedEnv).length === 0,
      'generated server/.env passes validateConfigWarnings without weak-secret warnings',
      validateConfigWarnings(parsedEnv).join('; '),
    );
    assert(
      validateConfig({ ...parsedEnv, APP_SECRET: 'short' }).length > 0,
      'validateConfig oracle rejects weak APP_SECRET',
    );
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

const fqdService = parseSystemdUnit(readFileSync(join(root, 'deploy/fqd.service'), 'utf8'));
assert(fqdService.get('Service')?.get('User')?.[0] === 'fqd', 'fqd.service [Service] runs as User=fqd');
assert(fqdService.get('Service')?.get('Group')?.[0] === 'fqd', 'fqd.service [Service] runs as Group=fqd');

interface NginxBlock {
  header: string;
  directives: Array<{ name: string; args: string[] }>;
  blocks: NginxBlock[];
}

function parseNginxConfig(content: string): NginxBlock {
  const stripped = (() => {
    const out: string[] = [];
    let quote: string | null = null;
    for (let i = 0; i < content.length; i++) {
      const ch = content[i];
      if (quote) {
        out.push(ch);
        if (ch === '\\' && i + 1 < content.length) out.push(content[++i]);
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        out.push(ch);
      } else if (ch === '#') {
        while (i < content.length && content[i] !== '\n') i++;
        if (i < content.length) out.push('\n');
      } else {
        out.push(ch);
      }
    }
    return out.join('');
  })();

  const tokens: string[] = [];
  let cur = '';
  let quote: string | null = null;
  const flush = () => {
    if (cur.length > 0) {
      tokens.push(cur);
      cur = '';
    }
  };
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < stripped.length) cur += stripped[++i];
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (/\s/.test(ch)) {
      flush();
    } else if (ch === '{' || ch === '}' || ch === ';') {
      flush();
      tokens.push(ch);
    } else {
      cur += ch;
    }
  }
  flush();

  const rootBlock: NginxBlock = { header: '', directives: [], blocks: [] };
  const stack: NginxBlock[] = [rootBlock];
  let stmt: string[] = [];
  for (const tok of tokens) {
    const top = stack[stack.length - 1];
    if (tok === '{') {
      const child: NginxBlock = { header: stmt.join(' '), directives: [], blocks: [] };
      top.blocks.push(child);
      stack.push(child);
      stmt = [];
    } else if (tok === '}') {
      if (stack.length > 1) stack.pop();
      stmt = [];
    } else if (tok === ';') {
      if (stmt.length > 0) top.directives.push({ name: stmt[0], args: stmt.slice(1) });
      stmt = [];
    } else {
      stmt.push(tok);
    }
  }
  return rootBlock;
}

const nginxRoot = parseNginxConfig(readFileSync(join(root, 'deploy/nginx.conf'), 'utf8'));
const serverBlock = nginxRoot.blocks.find((b) => b.header === 'server');
const sseBlock = serverBlock?.blocks.find((b) => b.header === 'location = /api/local/check-requests/stream');
assert(Boolean(sseBlock), 'nginx.conf server block has location = /api/local/check-requests/stream');
if (sseBlock) {
  const hasDirective = (name: string, arg: string) =>
    sseBlock.directives.some((d) => d.name === name && d.args.length === 1 && d.args[0] === arg);
  assert(hasDirective('proxy_buffering', 'off'), 'nginx.conf SSE location disables proxy_buffering');
  assert(hasDirective('proxy_cache', 'off'), 'nginx.conf SSE location disables proxy_cache');
  assert(hasDirective('proxy_read_timeout', '3600s'), 'nginx.conf SSE location sets proxy_read_timeout 3600s');
}

console.log(`\n${total - failed}/${total} passed`);
if (failed > 0) process.exit(1);
