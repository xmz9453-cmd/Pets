'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { HOST, PORT, PUBLIC_ROOT, createServer, start } = require('../server');
const { formatTaipeiTimestamp, formatBackupOption } = require('../public/time-format');

test('Production 驗收時間與備份選項以台灣時間顯示', () => {
  assert.equal(formatTaipeiTimestamp('2026-10-25T07:54:39Z'), '2026-10-25 15:54:39');
  assert.equal(formatTaipeiTimestamp('2026-10-25T15:54:39+08:00'), '2026-10-25 15:54:39');
  assert.equal(
    formatBackupOption('pets_backup_20261025_155544.tar.gz'),
    '2026-10-25 15:55:44（台灣時間）　pets_backup_20261025_155544.tar.gz',
  );
});

test('部署頁使用已發布版本一鍵部署，備份時間來源固定為台灣時區', () => {
  const html = fs.readFileSync(path.join(PUBLIC_ROOT, 'index.html'), 'utf8');
  const deployPage = html.slice(html.indexOf('id="page-deploy"'), html.indexOf('id="page-services"'));
  assert.match(deployPage, /id="release-select"/);
  assert.match(deployPage, /data-action="deploy"/);
  assert.doesNotMatch(html, /id="refresh-status"/);

  const backup = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy', 'backup.sh'), 'utf8');
  const deploy = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy', 'deploy.sh'), 'utf8');
  const confirm = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy', 'confirm.sh'), 'utf8');
  assert.match(backup, /TIMESTAMP="\$\(TZ=Asia\/Taipei date \+/);
  assert.match(deploy, /ISO_TIMESTAMP="\$\(TZ=Asia\/Taipei date \+/);
  assert.match(confirm, /VERIFIED_AT="\$\(TZ=Asia\/Taipei date \+/);
});

async function withServer(run, operations) {
  const server = createServer({ host: HOST, port: 0, operations });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, resolve);
  });
  try {
    await run(`http://${HOST}:${server.address().port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('首頁、CSS 與前端 JavaScript 可正常取得', async () => {
  await withServer(async (base) => {
    for (const [route, type] of [['/', 'text/html'], ['/styles.css', 'text/css'], ['/app.js', 'text/javascript']]) {
      const response = await fetch(base + route);
      assert.equal(response.status, 200, route);
      assert.match(response.headers.get('content-type'), new RegExp(type));
      assert.ok((await response.text()).length > 0);
    }
  });
});

test('下載備份串流使用安全檔名並清除暫存資料夾', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pets-backup-test-'));
  const backupName = 'pets_backup_20261025_155544.tar.gz';
  const backupPath = path.join(directory, backupName);
  fs.writeFileSync(backupPath, 'mock backup data');
  const operations = {
    token: 'test-only-token',
    async downloadBackupArtifact(hostId, name) {
      assert.equal(hostId, 'mvp');
      assert.equal(name, backupName);
      return { directory, path: backupPath, name, size: fs.statSync(backupPath).size };
    },
  };
  try {
    await withServer(async (base) => {
      const invalid = await fetch(`${base}/api/backups/download?name=${encodeURIComponent('../secret')}`, {
        headers: { 'X-Ops-Token': operations.token },
      });
      assert.equal(invalid.status, 400);
      const response = await fetch(`${base}/api/backups/download?name=${encodeURIComponent(backupName)}`, {
        headers: { 'X-Ops-Token': operations.token },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-disposition'), `attachment; filename="${backupName}"`);
      assert.equal(await response.text(), 'mock backup data');
      for (let attempt = 0; attempt < 20 && fs.existsSync(directory); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(fs.existsSync(directory), false, 'temporary download directory should be removed');
    }, operations);
  } finally {
    if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('工作樹狀態顯示本機與 GitHub master SHA', async () => {
  const { OperationsManager } = require('../operations');
  const manager = new OperationsManager();
  const localSha = 'a'.repeat(40);
  const githubSha = 'b'.repeat(40);
  manager.git = async (args) => {
    if (args[0] === 'branch') return 'master';
    if (args[0] === 'rev-parse') return localSha;
    if (args[0] === 'status') return '';
    if (args[0] === 'remote') return 'https://github.com/example/Pets.git';
    throw new Error('Unexpected git query');
  };
  manager.run = async () => ({
    stdout: `${githubSha}\trefs/heads/master\n`,
    stderr: '', error: null, timedOut: false, exitCode: 0,
  });
  const status = await manager.getLocalStatus();
  assert.equal(status.head, localSha);
  assert.equal(status.githubMaster, githubSha);
  assert.equal(status.clean, true);
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(html, /id="worktree-head"/);
  assert.match(html, /id="worktree-sync"/);
  assert.match(app, /local\.githubMaster/);
});

test('不存在的路徑回傳 404', async () => {
  await withServer(async (base) => {
    const response = await fetch(base + '/missing-file');
    assert.equal(response.status, 404);
  });
});

test('路徑穿越請求不會讀取管理中心目錄外的檔案', async () => {
  const outside = path.resolve(PUBLIC_ROOT, '..', 'README.md');
  assert.equal(fs.existsSync(outside), true, 'traversal target should exist outside public');
  await withServer(async (base) => {
    const response = await fetch(base + '/%2e%2e%2fREADME.md');
    assert.notEqual(response.status, 200);
    assert.ok([400, 403, 404].includes(response.status));
  });
});

test('服務使用已儲存的管理中心連接埠並只監聽 127.0.0.1', async () => {
  assert.equal(HOST, '127.0.0.1');
  assert.equal(PORT, 4173);
  const reservation = createServer();
  await new Promise((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, HOST, resolve);
  });
  const managerPort = reservation.address().port;
  await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
  let browserUrl;
  const server = start({
    operations: { getSettings: () => ({ managerPort }) },
    openBrowserFunction: (url) => { browserUrl = url; },
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', resolve);
  });
  assert.equal(server.address().address, '127.0.0.1');
  assert.equal(server.address().port, managerPort);
  assert.equal(browserUrl, `http://127.0.0.1:${managerPort}/`);
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

test('固定連接埠被占用時會清楚失敗，不會改用其他連接埠', async () => {
  const blocker = createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, HOST, resolve);
  });
  try {
    const occupiedPort = blocker.address().port;
    const script = "require('./server').start({ port: Number(process.argv[1]), openBrowserFunction() {} })";
    const child = spawn(process.execPath, ['-e', script, String(occupiedPort)], {
      cwd: path.join(__dirname, '..'), windowsHide: true,
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    assert.equal(exitCode, 1);
    assert.match(output, new RegExp(`連接埠 ${occupiedPort} 已被使用`));
  } finally {
    await new Promise((resolve, reject) => blocker.close((error) => error ? reject(error) : resolve()));
  }
});

test('管理首頁提供六個功能頁，Pets 版本使用 GitHub master 發布流程', () => {
  const html = fs.readFileSync(path.join(PUBLIC_ROOT, 'index.html'), 'utf8');
  for (const page of ['worktree', 'releases', 'deploy', 'services', 'backups', 'settings']) {
    assert.match(html, new RegExp(`data-navigate="${page}"`));
    assert.match(html, new RegExp(`id="page-${page}"`));
  }
  assert.match(html, /id="publish-release"/);
  assert.match(html, /id="release-select"/);
  assert.match(html, /提交所選檔案並推送 master/);
  assert.match(html, /data-action="bootstrap"/);
  const js = fs.readFileSync(path.join(PUBLIC_ROOT, 'app.js'), 'utf8');
  for (const route of ['/api/status/local', '/api/releases', '/api/services', '/api/backups', '/api/operations']) {
    assert.ok(js.includes(route), `missing fixed API route ${route}`);
  }
  assert.doesNotMatch(js, /submitPrompt|waiting-confirmation|\/confirm|\/cancel/);
  assert.doesNotMatch(js, /child_process|XMLHttpRequest|WebSocket|\bexec\s*\(/i);
});

test('API 需要本機來源與每次啟動權杖；拒絕任意操作與非法還原輸入', async () => {
  const calls = [];
  const operations = {
    token: 'test-only-token',
    async getLocalStatus() { return { branch: 'test', clean: true, head: 'a'.repeat(40) }; },
    async listBackups() { calls.push('list-backups'); return { database: 'mock', backups: [] }; },
    async startOperation(kind, body) { calls.push({ kind, body }); return { id: 'mock-id' }; },
    getOperation() { return null; },
  };
  await withServer(async (base) => {
    const page = await fetch(base + '/');
    assert.match(await page.text(), /name="ops-token" content="test-only-token"/);
    assert.equal((await fetch(base + '/api/status/local')).status, 403);
    assert.equal((await fetch(base + '/api/status/local', {
      headers: { 'X-Ops-Token': operations.token, Origin: 'http://localhost:4173' },
    })).status, 403);
    assert.equal((await fetch(base + '/api/status/local', {
      headers: { 'X-Ops-Token': operations.token },
    })).status, 200);
    const post = (body) => fetch(base + '/api/operations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ops-Token': operations.token, Origin: base },
      body: JSON.stringify(body),
    });
    assert.equal((await post({ kind: 'arbitrary-command', command: 'not allowed' })).status, 400);
    assert.equal((await post({ kind: 'restore', backupName: '../../secret' })).status, 400);
    assert.equal((await fetch(`${base}/api/operations/00000000-0000-0000-0000-000000000000/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ops-Token': operations.token, Origin: base },
      body: JSON.stringify({ value: 'PASS' }),
    })).status, 404);
    assert.equal((await post({
      kind: 'bootstrap', confirmation: 'BOOTSTRAP', hostId: 'pets',
      sudoPassword: 'sudo', ownerUsername: 'owner', ownerPassword: 'a'.repeat(16),
    })).status, 400);
    assert.deepEqual(calls, []);
  }, operations);
});

test('版本發布與 Ubuntu 服務 API 僅接受 Pets 固定操作', async () => {
  const calls = [];
  const operations = {
    token: 'test-release-token',
    async getReleaseTags() { return [{ tag: 'v1.2.3', commit: 'a'.repeat(40) }]; },
    async getLocalStatus() { return { branch: 'master', clean: true, head: 'a'.repeat(40), githubMaster: 'a'.repeat(40) }; },
    async publishReleaseTag(tag, expectedHead) {
      calls.push({ tag, expectedHead });
      return { tag, commit: expectedHead, published: true };
    },
    async getServiceStatus(hostId) {
      calls.push({ serviceStatus: hostId });
      return { hostId, services: [{ name: 'pets-backend.service', status: 'active' }] };
    },
    async getServiceLogs(hostId, service) {
      calls.push({ serviceLogs: { hostId, service } });
      return { service, lines: ['safe log line'] };
    },
    async startOperation(kind, body) {
      calls.push({ kind, action: body.action, backupName: body.backupName });
      return { id: 'mock-restart-id' };
    },
    getOperation() { return null; },
  };
  await withServer(async (base) => {
    const get = (route) => fetch(base + route, {
      headers: { 'X-Ops-Token': operations.token },
    });
    const post = (route, body) => fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ops-Token': operations.token, Origin: base },
      body: JSON.stringify(body),
    });
    assert.equal((await get('/api/releases')).status, 200);
    assert.equal((await post('/api/releases', {
      tag: 'v1.2.4', expectedHead: 'b'.repeat(40),
    })).status, 200);
    assert.equal((await get('/api/services?hostId=mvp')).status, 200);
    assert.equal((await get('/api/services/logs?hostId=mvp&service=pets-backend.service')).status, 200);
    assert.equal((await get('/api/services/logs?hostId=mvp&service=arbitrary.service')).status, 400);
    assert.equal((await post('/api/operations', {
      kind: 'service-control', hostId: 'mvp', action: 'restart',
    })).status, 202);
    assert.equal((await post('/api/operations', {
      kind: 'service-control', hostId: 'mvp', action: 'destroy',
    })).status, 400);
    assert.deepEqual(calls, [
      { tag: 'v1.2.4', expectedHead: 'b'.repeat(40) },
      { serviceStatus: 'mvp' },
      { serviceLogs: { hostId: 'mvp', service: 'pets-backend.service' } },
      { kind: 'service-control', action: 'restart', backupName: undefined },
    ]);
  }, operations);
});

test('GitHub tag 清單會解析 annotated tag 並依 Pets vX.Y.Z 排序', async () => {
  const { OperationsManager } = require('../operations');
  const manager = new OperationsManager();
  manager.run = async () => ({
    stdout: [
      `${'a'.repeat(40)}\trefs/tags/v1.9.0`,
      `${'b'.repeat(40)}\trefs/tags/v1.9.0^{}`,
      `${'c'.repeat(40)}\trefs/tags/v1.10.0`,
      `${'d'.repeat(40)}\trefs/tags/not-a-release`,
    ].join('\n'),
    stderr: '', error: null, timedOut: false, exitCode: 0,
  });
  assert.deepEqual(await manager.getReleaseTags(), [
    { tag: 'v1.10.0', commit: 'c'.repeat(40) },
    { tag: 'v1.9.0', commit: 'b'.repeat(40) },
  ]);
});

test('版本標籤不可覆寫，且僅能發布在乾淨且同步的 Pets master', async () => {
  const { OperationsManager } = require('../operations');
  const manager = new OperationsManager();
  const head = 'a'.repeat(40);
  const tag = 'v1.2.3';
  let releaseReads = 0;
  const commands = [];
  manager.getLocalStatus = async () => ({ branch: 'master', clean: true, head, githubMaster: head });
  manager.getReleaseTags = async () => releaseReads++ === 0 ? [] : [{ tag, commit: head }];
  manager.git = async () => '';
  manager.run = async (_command, args) => {
    commands.push(args);
    return { stdout: '', stderr: '', error: null, timedOut: false, exitCode: 0 };
  };
  assert.deepEqual(await manager.publishReleaseTag(tag, head), {
    tag, commit: head, published: true,
  });
  assert.ok(commands.some((args) => args.includes('tag')));
  assert.ok(commands.some((args) => args.includes('push')));
  await assert.rejects(manager.publishReleaseTag('v1.2.3', head), /已存在|工作樹乾淨/);

  const dirtyManager = new OperationsManager();
  dirtyManager.getLocalStatus = async () => ({ branch: 'master', clean: false, head, githubMaster: head });
  dirtyManager.getReleaseTags = async () => [];
  let mutated = false;
  dirtyManager.run = async () => { mutated = true; return { exitCode: 0 }; };
  await assert.rejects(dirtyManager.publishReleaseTag('v1.2.4', head), /工作樹乾淨/);
  assert.equal(mutated, false);
});

test('Ubuntu 維護限制操作為 Pets 應用服務且日誌限 Pets 服務清單', async () => {
  const { OperationsManager } = require('../operations');
  const manager = new OperationsManager();
  await assert.rejects(manager.startOperation('service-control', {
    hostId: 'mvp', action: 'format-disk',
  }), /Pets 服務操作無效/);
  await assert.rejects(manager.getServiceLogs('mvp', 'arbitrary.service'), /不在允許清單/);
});

test('Ubuntu 維護按鈕只直接控制 Pets Backend／Frontend，停止時依序關閉', async () => {
  const { OperationsManager } = require('../operations');
  const manager = new OperationsManager();
  manager.getHost = (hostId) => ({ id: hostId });
  const commands = [];
  manager.runSsh = async (command) => {
    commands.push(command);
    return { exitCode: 0, stdout: '', stderr: '', error: null, timedOut: false };
  };
  const operation = { output: [], updatedAt: new Date().toISOString() };
  await manager.performServiceControl(operation, { hostId: 'mvp', action: 'stop' });
  assert.match(commands[0], /systemctl stop 'pets-frontend\.service'/);
  assert.match(commands[1], /systemctl stop 'pets-backend\.service'/);
  assert.equal(operation.status, 'succeeded');
});

test('部署確認自動化仍檢查 GitHub SHA、技術健康及網站可用性', async () => {
  const { OperationsManager } = require('../operations');
  const manager = new OperationsManager();
  const expectedCommit = 'a'.repeat(40);
  manager.getLocalStatus = async () => ({
    branch: 'master', clean: true, head: expectedCommit, githubMaster: expectedCommit,
  });
  const operation = { result: { expectedCommit }, output: [], updatedAt: new Date().toISOString() };
  let input = '';
  const child = { stdin: { write: (value) => { input += value; } } };
  await manager.resolveDeploymentPrompt(operation, child, {
    type: 'deploy-freeze', expectedCommit, message: 'deploy',
  }, { siteUrl: 'http://pets.example.test/' });
  assert.equal(input, `DEPLOY ${expectedCommit} FREEZE\n`);

  operation.output.push('[Step 10/11 PASS] All Technical Health Checks PASSED.');
  manager.checkSiteAvailability = async () => ({ status: 200, url: 'http://pets.example.test' });
  await manager.resolveDeploymentPrompt(operation, child, {
    type: 'browser-acceptance', expectedCommit, message: 'website',
  }, { siteUrl: 'http://pets.example.test/' });
  assert.equal(operation.result.site.status, 200);
  await manager.resolveDeploymentPrompt(operation, child, {
    type: 'remote-confirmation', expectedCommit, message: 'state',
  }, { siteUrl: 'http://pets.example.test/' });
  assert.equal(input, `DEPLOY ${expectedCommit} FREEZE\nPASS\nCONFIRM\n`);
  await assert.rejects(manager.resolveDeploymentPrompt(operation, child, {
    type: 'unverified-recovery', expectedCommit, message: 'recovery',
  }, { siteUrl: 'http://pets.example.test/' }), /尚未驗收/);
});

test('部署網站可用性檢查只接受成功 HTTP 回應', async () => {
  const { OperationsManager } = require('../operations');
  const manager = new OperationsManager();
  const site = http.createServer((request, response) => {
    response.statusCode = request.url === '/offline' ? 503 : 200;
    response.end('ok');
  });
  await new Promise((resolve, reject) => {
    site.once('error', reject);
    site.listen(0, '127.0.0.1', resolve);
  });
  try {
    const origin = `http://127.0.0.1:${site.address().port}`;
    assert.deepEqual(await manager.checkSiteAvailability(`${origin}/`), { status: 200, url: origin });
    await assert.rejects(manager.checkSiteAvailability(`${origin}/offline`), /HTTP 503/);
  } finally {
    await new Promise((resolve, reject) => site.close((error) => error ? reject(error) : resolve()));
  }
});

test('操作模組固定 Production 目標並驗證狀態、備份名稱及輸出遮罩', () => {
  const { PRODUCTION, SAFE_BACKUP_NAME, quotePosix, safeText, parseDeploymentState } = require('../operations');
  assert.deepEqual(PRODUCTION, {
    host: '175.183.34.91', username: 'zhe', projectRoot: '/home/zhe/pets',
    backupDirectory: '/home/zhe/pets-backups', stateFile: '/home/zhe/pets-deploy-state/deployment.state',
  });
  assert.equal(SAFE_BACKUP_NAME.test('pets_backup_20261020_123456.tar.gz'), true);
  assert.equal(SAFE_BACKUP_NAME.test('../pets_backup_20261020_123456.tar.gz'), false);
  assert.equal(quotePosix("a'b"), "'a'\\''b'");
  assert.equal(safeText('TOKEN=secret'), 'TOKEN=[REDACTED]');
  const state = [
    'status=SUCCESS', `commit=${'a'.repeat(40)}`, `previous_commit=${'b'.repeat(40)}`,
    'timestamp=2026-10-20T12:00:00+08:00', 'backup=/home/zhe/pets-backups/pets_backup_20261020_120000.tar.gz',
    'verification=PASS', 'log_file=/home/zhe/pets-deploy-state/logs/deploy-20261020-120000.log',
    'verified_at=2026-10-20T12:10:00+08:00',
  ].join('\n');
  assert.equal(parseDeploymentState(state).status, 'SUCCESS');
  assert.throws(
    () => parseDeploymentState(state.split('\n').filter((line) => !line.startsWith('previous_commit=')).join('\n')),
    /缺少必要欄位：previous_commit/,
  );
  assert.throws(() => parseDeploymentState(''), /沒有收到資料；遠端狀態檔可能是空檔/);
  assert.throws(() => parseDeploymentState(`${state}\nunknown=field`));
});

test('Production 密碼查詢啟動失敗時回傳可呈現的未確認狀態', async () => {
  const { OperationsManager } = require('../operations');
  const manager = new OperationsManager();
  manager.runPasswordSshStatus = async () => { throw new Error('本機 SSH.NET 相依檔案不完整；未建立連線。'); };
  assert.deepEqual(await manager.getProductionStatus({ username: 'zhe', password: 'mock-secret' }), {
    available: false,
    reason: '本機 SSH.NET 相依檔案不完整；未建立連線。',
  });
});

test('Production SSH 固定診斷代碼轉成安全且可行動的提示', async () => {
  const { OperationsManager } = require('../operations');
  const cases = [
    ['HOST_KEY_MISMATCH', /主機指紋與固定值不符/],
    ['KEY_EXCHANGE_FAILED', /沒有相容的 SSH 金鑰交換演算法/],
    ['SSH_HANDSHAKE_FAILED', /SSH 交握階段/],
    ['CONNECT_DEPENDENCY_MISSING', /缺少執行階段組件/],
    ['AUTHENTICATION_REJECTED', /伺服器拒絕密碼認證/],
    ['TIMEOUT', /連線逾時/],
    ['CONNECTION_REFUSED', /拒絕 SSH 連線/],
    ['CONNECTION_RESET', /連線在完成前被伺服器或網路中斷/],
    ['SOCKET_FAILURE', /SSH 網路連線失敗/],
    ['DEPENDENCY_ERROR', /SSH 元件載入失敗/],
    ['DEPENDENCY_LOAD_FAILED', /DLL 存在，但 Windows PowerShell 無法載入/],
    ['SSH_TYPE_MISSING', /缺少必要 SSH 類型/],
    ['AUTHENTICATION_SETUP_FAILED', /尚未連線伺服器/],
  ];
  for (const [category, expected] of cases) {
    const manager = new OperationsManager();
    manager.runPasswordSshStatus = async () => ({ exitCode: 1, stdout: '', stderr: `PROD_SSH_ERROR=${category}\n`, error: null, timedOut: false });
    const status = await manager.getProductionStatus({ username: 'zhe', password: 'mock-secret' });
    assert.equal(status.available, false);
    assert.match(status.reason, expected);
    assert.doesNotMatch(status.reason, /mock-secret/);
  }
});

test('Production SSH 連線診斷只顯示受限的例外類型，不顯示原始例外內容', async () => {
  const { OperationsManager } = require('../operations');
  const manager = new OperationsManager();
  manager.runPasswordSshStatus = async () => ({
    exitCode: 1, stdout: '',
    stderr: [
      'PROD_SSH_ERROR=SSH_CONNECT_FAILED',
      'PROD_SSH_STAGE=CONNECT',
      'PROD_SSH_HOSTKEY_EVENT=False',
      'PROD_SSH_MISSING_ASSEMBLY=System.Collections',
      'PROD_SSH_EXCEPTION_CHAIN=System.Management.Automation.MethodInvocationException|System.InvalidOperationException',
      'Exception message contains mock-secret',
    ].join('\n'), error: null, timedOut: false,
  });
  const status = await manager.getProductionStatus({ username: 'zhe', password: 'mock-secret' });
  assert.match(status.reason, /階段 CONNECT/);
  assert.match(status.reason, /主機指紋事件 未觸發/);
  assert.match(status.reason, /缺少組件 System.Collections/);
  assert.match(status.reason, /System\.InvalidOperationException/);
  assert.doesNotMatch(status.reason, /mock-secret|Exception message/);
});

test('SSH.NET PowerShell helper 明列 System.ValueTuple 相依並在 SSH.NET 前載入', () => {
  const helper = fs.readFileSync(path.join(__dirname, '..', 'ssh-password-status.ps1'), 'utf8');
  const tuplePath = 'System.ValueTuple.4.6.2\\lib\\net462\\System.ValueTuple.dll';
  const sshPath = 'SSH.NET.2026.0.0\\lib\\net462\\Renci.SshNet.dll';
  assert.ok(helper.includes(tuplePath));
  assert.ok(helper.indexOf(tuplePath) < helper.indexOf(sshPath));
});

test('SSH.NET 連線前只註冊已核准套件路徑的組件解析器', () => {
  const helper = fs.readFileSync(path.join(__dirname, '..', 'ssh-password-status.ps1'), 'utf8');
  const resolverRegistration = helper.indexOf('[PetsOperations.SshPackageResolver]::Register([string[]]$assemblyPaths)');
  const connectCall = helper.indexOf('$client.Connect()');
  assert.ok(helper.includes('class SshPackageResolver'));
  assert.ok(helper.includes('Paths.TryGetValue(requested.Name, out path)'));
  assert.ok(resolverRegistration >= 0 && resolverRegistration < connectCall);
  assert.ok(helper.includes('Assembly.LoadFrom(path)'));
  assert.ok(helper.includes('class SshHostKeyVerifier'));
  assert.ok(helper.includes('CreateHostKeyHandler('));
  assert.doesNotMatch(helper, /add_HostKeyReceived\s*\(\s*\{/);
});

test('Production 狀態查詢轉送 SSH.NET 命令輸出', () => {
  const helper = fs.readFileSync(path.join(__dirname, '..', 'ssh-password-status.ps1'), 'utf8');
  assert.match(helper, /\$commandOutput = \$sshCommand\.Execute\(\)\s*if \(\$commandOutput\) \{ \[Console\]::Out\.Write\(\$commandOutput\) \}/);
  assert.match(helper, /PETS_LIVE_COMMIT=%s/);
  assert.match(helper, /git -C '\$projectRoot' rev-parse --verify 'HEAD\^\{commit\}'/);
  assert.doesNotMatch(helper, /\$result\.Output/);
});

test('主機指紋以每個 profile 獨立核對並保存，錯誤指紋不會寫入信任檔', async () => {
  const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { createHash } = require('node:crypto');
  const { HostRegistry } = require('../hosts');
  const directory = await mkdtemp(path.join(tmpdir(), 'pets-host-profile-test-'));
  try {
    const key = Buffer.from('mock-ed25519-public-key');
    const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
    const registry = new HostRegistry({
      configPath: path.join(directory, 'hosts.json'),
      dataDirectory: directory,
      scanHostKey: async () => `175.183.34.91 ssh-ed25519 ${key.toString('base64')}\n`,
    });
    await assert.rejects(registry.trust('pets', 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), /不符/);
    await assert.rejects(readFile(path.join(directory, 'known_hosts', 'pets.known_hosts')), { code: 'ENOENT' });
    await registry.trust('pets', fingerprint);
    assert.equal(registry.get('pets').fingerprint, fingerprint);
    assert.match(await readFile(path.join(directory, 'known_hosts', 'pets.known_hosts'), 'utf8'), /^pets-new-host ssh-ed25519 /);
    assert.notEqual(registry.knownHostsFile('pets'), registry.knownHostsFile('pets-2'));
    assert.equal(registry.get('mvp').fingerprint, 'SHA256:YWPE7arZLZ8/67Ta6hLRdBj73eNdk24klgUo+rRBm6s');
    assert.equal(registry.knownHostsFile('mvp'), null);
    const saveProfiles = registry.saveProfiles.bind(registry);
    registry.saveProfiles = async () => { throw new Error('mock config write failure'); };
    await assert.rejects(registry.trust('mvp', fingerprint), /mock config write failure/);
    assert.equal(registry.get('mvp').fingerprint, 'SHA256:YWPE7arZLZ8/67Ta6hLRdBj73eNdk24klgUo+rRBm6s');
    await assert.rejects(readFile(path.join(directory, 'known_hosts', 'mvp.known_hosts')), { code: 'ENOENT' });
    registry.saveProfiles = saveProfiles;
    await registry.trust('mvp', fingerprint);
    const managedMvpKnownHosts = path.join(directory, 'known_hosts', 'mvp.known_hosts');
    await rm(managedMvpKnownHosts);
    const persistedMvp = new HostRegistry({
      configPath: path.join(directory, 'hosts.json'),
      dataDirectory: directory,
      scanHostKey: async () => '',
    });
    assert.equal(persistedMvp.knownHostsFile('mvp'), managedMvpKnownHosts);
    await writeFile(path.join(directory, 'hosts.json'), JSON.stringify([{
      ...registry.get('mvp'), host: 'edited-host.example',
    }]));
    const restoredRegistry = new HostRegistry({
      configPath: path.join(directory, 'hosts.json'),
      dataDirectory: directory,
      scanHostKey: async () => '',
    });
    assert.equal(restoredRegistry.get('mvp').host, 'edited-host.example');
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Pets 固定主機可編輯、移除及還原；更換位址清除信任且不能移除最後一台', async () => {
  const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { HostRegistry } = require('../hosts');
  const directory = await mkdtemp(path.join(tmpdir(), 'pets-host-crud-test-'));
  try {
    const configPath = path.join(directory, 'hosts.json');
    const registry = new HostRegistry({ configPath, dataDirectory: directory });
    const original = registry.get('pets');
    const updated = await registry.update('pets', {
      name: '實體 Ubuntu', host: 'pets.example.com', siteUrl: 'https://pets.example.com/',
    });
    assert.equal(updated.trusted, false);
    assert.equal(registry.get('pets').fingerprint, '');
    assert.equal(registry.get('pets').projectRoot, original.projectRoot);
    const customized = await registry.update('pets', {
      name: '實體 Ubuntu',
      host: 'pets.example.com',
      username: 'ubuntu',
      sshPort: 2222,
      projectRoot: '/home/ubuntu/pets-app',
      backupDirectory: '/home/ubuntu/pets-backups',
      stateFile: '/home/ubuntu/pets-state/deployment.state',
      publicPort: 8443,
      backendPort: 3301,
      frontendPort: 3100,
      allowedOrigins: ['https://pets.example.com:8443', 'http://localhost:4173'],
      keyPath: 'C:\\Users\\test\\.ssh\\pets-production',
      siteUrl: 'https://pets.example.com:8443/',
    });
    assert.equal(customized.username, 'ubuntu');
    assert.equal(customized.sshPort, 2222);
    assert.equal(customized.projectRoot, '/home/ubuntu/pets-app');
    assert.equal(customized.publicPort, 8443);
    assert.equal(customized.backendPort, 3301);
    assert.equal(customized.frontendPort, 3100);
    assert.deepEqual(customized.allowedOrigins, ['https://pets.example.com:8443', 'http://localhost:4173']);
    assert.equal(customized.keyPath, 'C:\\Users\\test\\.ssh\\pets-production');
    await assert.rejects(registry.update('pets', {
      ...registry.get('pets'),
      backendPort: registry.get('pets').frontendPort,
    }), /主機設定格式無效/);
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).profiles.find((profile) => profile.id === 'pets').sshPort, 2222);
    await assert.rejects(registry.remove('pets', '錯誤名稱'), /確認文字不符/);
    await registry.remove('pets', '實體 Ubuntu');
    assert.deepEqual(registry.list().map((host) => host.id), ['mvp', 'pets-2']);
    assert.deepEqual(registry.listRemoved().map((host) => host.id), ['pets']);
    await registry.restore('pets');
    assert.equal(registry.get('pets').host, original.host);
    assert.equal(registry.get('pets').fingerprint, '');
    assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')).removed, []);
    await mkdir(path.join(directory, 'known_hosts'));
    await writeFile(path.join(directory, 'known_hosts', 'pets.known_hosts'), 'old trusted key\n');
    await registry.remove('pets', original.name);
    await assert.rejects(readFile(path.join(directory, 'known_hosts', 'pets.known_hosts')), { code: 'ENOENT' });
    await registry.remove('pets-2', registry.get('pets-2').name);
    await assert.rejects(registry.remove('mvp', registry.get('mvp').name), /至少需保留/);
    const mvpRegistry = new HostRegistry({ configPath: path.join(directory, 'mvp-hosts.json'), dataDirectory: directory });
    await mvpRegistry.remove('mvp', mvpRegistry.get('mvp').name);
    await mvpRegistry.restore('mvp');
    assert.equal(mvpRegistry.get('mvp').fingerprint, '');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('本機設定升級後只載入固定 Pets 主機，不載入舊格式中的自訂系統 Profile', async () => {
  const { mkdtemp, rm, writeFile } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { HostRegistry } = require('../hosts');
  const directory = await mkdtemp(path.join(tmpdir(), 'pets-profile-upgrade-test-'));
  try {
    await writeFile(path.join(directory, 'hosts.json'), JSON.stringify({
      profiles: [{
        id: 'profile-car123',
        name: 'Car',
        host: 'car.example.com',
        username: 'deploy',
        projectRoot: '/srv/car',
        backupDirectory: '/srv/car-backups',
        stateFile: '/srv/car-state/deployment.state',
        siteUrl: 'https://car.example.com/',
        fingerprint: '',
        hostKeyAlias: 'ops-car',
      }],
      removed: ['pets'],
    }));
    const registry = new HostRegistry({ configPath: path.join(directory, 'hosts.json'), dataDirectory: directory });
    assert.deepEqual(registry.list().map((profile) => profile.id), ['mvp', 'pets-2']);
    assert.deepEqual(registry.listRemoved().map((profile) => profile.id), ['pets']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('SSH Agent 啟動只傳送所選 Pets 私鑰並安全編碼 PowerShell 參數', async () => {
  const { OperationsManager } = require('../operations');
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const manager = new OperationsManager();
    const selectedKeyPath = "C:\\Users\\Ming's\\.ssh\\pets-production";
    manager.getSshAgentStatus = async (hostId) => {
      assert.equal(hostId, 'pets');
      return {
        serviceState: 'Stopped',
        selectedKeyConfigured: true,
        selectedKeyLoaded: false,
        selectedKeyPath,
      };
    };
    manager.sshAddPath = () => 'C:\\Program Files\\OpenSSH\\ssh-add.exe';
    let launchScript;
    manager.run = async (_executable, args) => {
      launchScript = args[args.indexOf('-Command') + 1];
      return { stdout: 'PETS_AGENT_WINDOW_STARTED:1234', exitCode: 0, error: null, timedOut: false };
    };
    const result = await manager.startSshAgentAndLoadKey('pets');
    const encodedChild = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(launchScript)?.[1];
    assert.ok(encodedChild);
    const childScript = Buffer.from(encodedChild, 'base64').toString('utf16le');
    assert.match(childScript, /Set-Service -Name ssh-agent -StartupType Manual; Start-Service -Name ssh-agent/);
    assert.match(childScript, /& 'C:\\Program Files\\OpenSSH\\ssh-add\.exe' 'C:\\Users\\Ming''s\\\.ssh\\pets-production'/);
    assert.equal(result.elevated, true);
    assert.equal(result.keyPath, selectedKeyPath);
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  }
});

test('主機金鑰掃描優先使用 Git for Windows 的 ssh-keyscan', () => {
  const operations = fs.readFileSync(path.join(__dirname, '..', 'operations.js'), 'utf8');
  const candidates = operations.slice(operations.indexOf('const candidates = ['), operations.indexOf('let sshKeyscan'));
  const gitScanner = candidates.indexOf("'Git', 'usr', 'bin', 'ssh-keyscan.exe'");
  const windowsScanner = candidates.indexOf('windowsKeyscan');
  assert.ok(gitScanner < windowsScanner, 'Git for Windows scanner must be tried before the incompatible Windows scanner');
});

test('Windows SSH 路徑含空格時轉成短路徑供 OpenSSH 使用', async () => {
  if (process.platform !== 'win32') return;
  const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { OperationsManager } = require('../operations');
  const directory = await mkdtemp(path.join(tmpdir(), 'pets short path test-'));
  const manager = new OperationsManager();
  const file = path.join(directory, 'known hosts');
  try {
    await writeFile(file, 'fixture');
    const result = await manager.windowsShortPath(file);
    assert.doesNotMatch(result, /\s/);
    assert.match(result, /^[A-Za-z]:\\/);
    assert.equal(await readFile(result, 'utf8'), 'fixture');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('新主機 bootstrap 被限制在已信任的非 MVP profile', async () => {
  const { OperationsManager } = require('../operations');
  const { DEFAULTS } = require('../hosts');
  const registry = {
    get: (id) => id === 'custom' ? { ...DEFAULTS[1], id: 'custom', fingerprint: 'trusted' } : DEFAULTS.find((profile) => profile.id === id),
  };
  const manager = new OperationsManager({ hostRegistry: registry });
  await assert.rejects(manager.startOperation('bootstrap', {
    hostId: 'mvp', confirmation: 'BOOTSTRAP', sudoPassword: 'sudo',
    ownerUsername: 'owner', ownerPassword: 'a'.repeat(16),
  }), /僅支援 PETS/);
  await assert.rejects(manager.startOperation('bootstrap', {
    hostId: 'pets', confirmation: 'BOOTSTRAP', sudoPassword: 'sudo',
    ownerUsername: 'owner', ownerPassword: 'a'.repeat(16),
  }), /尚未完成指紋核對/);
  await assert.rejects(manager.startOperation('bootstrap', {
    hostId: 'custom', confirmation: 'BOOTSTRAP', sudoPassword: 'sudo',
    ownerUsername: 'owner', ownerPassword: 'a'.repeat(16),
  }), /僅支援 PETS/);
});

test('Ubuntu bootstrap 使用官方 MySQL 8.4 LTS 並驗證安裝版本', () => {
  const projectRoot = path.resolve(__dirname, '..', '..');
  const bootstrap = fs.readFileSync(path.join(projectRoot, 'deploy', 'bootstrap-ubuntu.sh'), 'utf8');
  assert.match(bootstrap, /repo\.mysql\.com\/RPM-GPG-KEY-mysql-2025/);
  assert.match(bootstrap, /BCA43417C3B485DD128EC6D4B7B3B788A8D3785C/);
  assert.match(bootstrap, /repo\.mysql\.com\/apt\/ubuntu\/ noble mysql-8\.4-lts/);
  assert.match(bootstrap, /MYSQL_SERVER_CANDIDATE.*\^8\\\.4\\\./);
  assert.match(bootstrap, /MYSQL_SERVER_VERSION.*\^8\\\.4\\\./);
  assert.match(bootstrap, /AUTH_FOUNDATION_OWNER_PASSWORD=/);
  assert.match(bootstrap, /sed -E -i .*AUTH_FOUNDATION_OWNER_/);
});

test('Ubuntu bootstrap 與維護升級僅授予 Pets 應用服務 start、stop、restart 權限', () => {
  const projectRoot = path.resolve(__dirname, '..', '..');
  const bootstrap = fs.readFileSync(path.join(projectRoot, 'deploy', 'bootstrap-ubuntu.sh'), 'utf8');
  const serviceUpdate = fs.readFileSync(path.join(projectRoot, 'deploy', 'update-pets-service-controls.sh'), 'utf8');
  assert.match(bootstrap, /\/etc\/sudoers\.d\/pets-service-restart/);
  for (const action of ['start', 'stop', 'restart']) {
    assert.match(bootstrap, new RegExp(`/usr/bin/systemctl ${action} pets-backend\\.service`));
    assert.match(bootstrap, new RegExp(`/usr/bin/systemctl ${action} pets-frontend\\.service`));
    assert.match(serviceUpdate, new RegExp(`/usr/bin/systemctl ${action} pets-backend\\.service`));
    assert.match(serviceUpdate, new RegExp(`/usr/bin/systemctl ${action} pets-frontend\\.service`));
  }
  assert.match(bootstrap, /visudo -cf "\$\{sudoers_tmp\}"/);
  assert.match(bootstrap, /visudo -cf \/etc\/sudoers/);
  assert.doesNotMatch(bootstrap, /NOPASSWD:\s+ALL/);
  assert.doesNotMatch(serviceUpdate, /NOPASSWD:\s+ALL/);
});

test('Ubuntu bootstrap 傳送前將 Windows CRLF 換行正規化為 LF', async () => {
  const os = require('node:os');
  const { OperationsManager } = require('../operations');
  const { DEFAULTS } = require('../hosts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pets-bootstrap-test-'));
  const deployDirectory = path.join(root, 'deploy');
  fs.mkdirSync(deployDirectory);
  fs.writeFileSync(path.join(deployDirectory, 'bootstrap-ubuntu.sh'), '#!/usr/bin/env bash\r\nset -euo pipefail\r\necho BOOTSTRAP\r\n');
  try {
    const manager = new OperationsManager({ root });
    manager.getHost = () => DEFAULTS.find((host) => host.id === 'pets');
    let sentInput;
    manager.runSsh = async (_command, options) => {
      sentInput = options.stdinText;
      return { stdout: '[bootstrap SUCCESS] done\n', stderr: '', error: null, timedOut: false, exitCode: 0 };
    };
    const operation = { output: [], updatedAt: null };
    await manager.performBootstrap(operation, {
      hostId: 'pets', ownerPassword: 'a'.repeat(16), ownerUsername: 'owner', sudoPassword: 'sudo',
    });
    assert.doesNotMatch(sentInput, /\r/);
    assert.match(sentInput, /set -euo pipefail\necho BOOTSTRAP/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('管理中心只允許透過本機驗證權杖讀取主機 profiles 與註冊核對指紋', async () => {
  const calls = [];
  const operations = {
    token: 'host-test-token',
    listHosts() { return [{ id: 'mvp', name: 'MVP', trusted: true }, { id: 'pets', name: 'PETS', trusted: false }]; },
    listRemovedHosts() { return []; },
    async trustHostKey(id, fingerprint) { calls.push({ id, fingerprint }); return { id, fingerprint, trusted: true }; },
    async getSshKeyStatus(id) { return { configured: false, hostId: id }; },
    async rotateSshKey(id, password) { calls.push({ id, password }); return { configured: true }; },
    async updateHostProfile(id, profile) { calls.push({ id, profile }); return { ...profile, id }; },
    async removeHostProfile(id, confirmation) { calls.push({ id, confirmation }); return { id, removed: true }; },
    async restoreHostProfile(id) { calls.push({ id, restored: true }); return { id, restored: true }; },
  };
  await withServer(async (base) => {
    const denied = await fetch(`${base}/api/hosts`);
    assert.equal(denied.status, 403);
    const headers = { 'X-Ops-Token': operations.token, Origin: base };
    const profiles = await fetch(`${base}/api/hosts`, { headers });
    assert.equal(profiles.status, 200);
    assert.deepEqual((await profiles.json()).hosts.map((host) => host.id), ['mvp', 'pets']);
    const trusted = await fetch(`${base}/api/hosts/pets/trust`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fingerprint: 'SHA256:' + 'A'.repeat(43) }),
    });
    assert.equal(trusted.status, 200);
    assert.deepEqual(calls, [{ id: 'pets', fingerprint: 'SHA256:' + 'A'.repeat(43) }]);
    const keyStatus = await fetch(`${base}/api/ssh/key?hostId=pets`, { headers });
    assert.deepEqual(await keyStatus.json(), { configured: false, hostId: 'pets' });
    const rotated = await fetch(`${base}/api/ssh/key/rotate`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostId: 'pets', password: 'ubuntu-secret' }),
    });
    assert.equal(rotated.status, 200);
    assert.deepEqual(calls[1], { id: 'pets', password: 'ubuntu-secret' });
    const updated = await fetch(`${base}/api/hosts/pets/update`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Ubuntu Pets', host: 'pets.example.com', siteUrl: 'https://pets.example.com/' }),
    });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).host.name, 'Ubuntu Pets');
    const removed = await fetch(`${base}/api/hosts/pets/remove`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmation: 'Ubuntu Pets' }),
    });
    assert.equal(removed.status, 200);
    const restored = await fetch(`${base}/api/hosts/pets/restore`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(restored.status, 200);
    assert.deepEqual(calls.slice(2), [
      { id: 'pets', profile: { name: 'Ubuntu Pets', host: 'pets.example.com', siteUrl: 'https://pets.example.com/' } },
      { id: 'pets', confirmation: 'Ubuntu Pets' },
      { id: 'pets', restored: true },
    ]);
  }, operations);
});

test('金鑰安裝 helper 防止 authorized_keys 符號連結並以公鑰資料欄位精確移除', () => {
  const helper = fs.readFileSync(path.join(__dirname, '..', 'ssh-password-status.ps1'), 'utf8');
  assert.match(helper, /-L "\$HOME\/\.ssh\/authorized_keys"/);
  assert.match(helper, /mktemp "\$authorized\.pets-operations\.XXXXXX"/);
  assert.match(helper, /awk -v key=\$quotedBlob/);
  assert.match(helper, /END \{ exit !found \}/);
});

test('主機私鑰採用專用檔案，舊版共用私鑰只作尚未輪替主機的備援', async () => {
  const { mkdtemp, rm, writeFile } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { OperationsManager } = require('../operations');
  const directory = await mkdtemp(path.join(tmpdir(), 'pets-ssh-key-path-test-'));
  try {
    const manager = new OperationsManager();
    manager.sshKeyPath = (id) => path.join(directory, `pets3_production-${id}`);
    manager.legacySshKeyPath = () => path.join(directory, 'pets3_production');
    await writeFile(manager.legacySshKeyPath(), 'legacy');
    assert.equal(await manager.activeSshKeyPath('pets'), manager.legacySshKeyPath());
    await writeFile(manager.sshKeyPath('pets'), 'dedicated');
    assert.equal(await manager.activeSshKeyPath('pets'), manager.sshKeyPath('pets'));
    assert.equal(await manager.activeSshKeyPath('pets-2'), manager.legacySshKeyPath());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('SSH 金鑰輪替先以密碼安裝並測試新金鑰，失敗時撤銷暫存公鑰並保留舊金鑰', async () => {
  if (process.platform !== 'win32') return;
  const { mkdtemp, readdir, readFile, rm, writeFile } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { OperationsManager } = require('../operations');
  const { DEFAULTS } = require('../hosts');
  const directory = await mkdtemp(path.join(tmpdir(), 'pets-ssh-rotation-test-'));
  const host = { ...DEFAULTS.find((profile) => profile.id === 'pets'), fingerprint: `SHA256:${'A'.repeat(43)}` };
  let generation = 0;
  const createManager = (keyDirectory, profiles = [host], loginSucceeds = true) => {
    const calls = [];
    const manager = new OperationsManager({ root: keyDirectory });
    manager.hostRegistry = {
      get: () => host,
      list: () => profiles,
    };
    manager.sshKeyPath = (id) => path.join(keyDirectory, `pets3_production-${id}`);
    manager.legacySshKeyPath = () => path.join(keyDirectory, 'pets3_production');
    manager.run = async (command, args) => {
      if (command.includes('whoami.exe')) return { stdout: '"DOMAIN\\tester","S-1-5-21-1-2-3-1001"\n', exitCode: 0 };
      if (command.includes('icacls.exe')) {
        calls.push({ type: 'acl', args });
        return { stdout: '', exitCode: 0 };
      }
      if (command.includes('ssh-keygen')) {
        const keyIndex = args.indexOf('-f');
        const privateKey = args[keyIndex + 1];
        const publicKey = `ssh-ed25519 ${Buffer.alloc(32, ++generation).toString('base64')}`;
        await writeFile(privateKey, 'mock-private-key');
        await writeFile(`${privateKey}.pub`, publicKey);
        return { stdout: '', exitCode: 0 };
      }
      throw new Error(`Unexpected process: ${command}`);
    };
    manager.runPasswordSshStatus = async (_username, _password, action, _backup, _hostId, publicKey) => {
      calls.push({ type: 'password-ssh', action, publicKey });
      return { stdout: '', exitCode: 0 };
    };
    manager.runSshWithKey = async (_command, key) => {
      calls.push({ type: 'key-login', key });
      return {
        stdout: loginSucceeds ? 'PETS_SSH_KEY_AUTH_OK\n' : '',
        exitCode: loginSucceeds ? 0 : 255,
      };
    };
    return { manager, calls };
  };
  try {
    const first = createManager(directory);
    const rotated = await first.manager.rotateSshKey('pets', 'one-time-password');
    const dedicatedKey = first.manager.sshKeyPath('pets');
    assert.equal(rotated.configured, true);
    assert.equal(rotated.oldKeyRevoked, true);
    assert.equal(await readFile(dedicatedKey, 'utf8'), 'mock-private-key');
    assert.deepEqual(first.calls.map((call) => call.type), ['acl', 'password-ssh', 'key-login']);
    assert.ok(first.calls[0].args.includes('*S-1-5-21-1-2-3-1001:(F)'));
    assert.equal(first.calls[1].action, 'install-key');
    assert.ok(first.calls[2].key.startsWith(`${dedicatedKey}.next-`));

    const sharedDirectory = path.join(directory, 'shared');
    await require('node:fs/promises').mkdir(sharedDirectory);
    const shared = createManager(sharedDirectory, [
      host,
      { ...host, id: 'pets-2' },
    ]);
    const legacyKey = shared.manager.legacySshKeyPath();
    const oldPublicKey = `ssh-ed25519 ${Buffer.alloc(32, 99).toString('base64')}`;
    await writeFile(legacyKey, 'old-private-key');
    await writeFile(`${legacyKey}.pub`, oldPublicKey);
    const sharedRotation = await shared.manager.rotateSshKey('pets', 'one-time-password');
    assert.equal(sharedRotation.oldKeyRevoked, false);
    assert.match(sharedRotation.warning, /其他相同 IP／帳號設定/);
    assert.equal(await readFile(legacyKey, 'utf8'), 'old-private-key');
    assert.equal(shared.calls.some((call) => call.type === 'password-ssh' && call.action === 'remove-key'), false);

    const failedDirectory = path.join(directory, 'failed');
    await require('node:fs/promises').mkdir(failedDirectory);
    const failed = createManager(failedDirectory, [host], false);
    const preservedLegacy = failed.manager.legacySshKeyPath();
    const oldPublic = `ssh-ed25519 ${Buffer.alloc(32, 101).toString('base64')}`;
    await writeFile(preservedLegacy, 'old-private-key');
    await writeFile(`${preservedLegacy}.pub`, oldPublic);
    await assert.rejects(failed.manager.rotateSshKey('pets', 'one-time-password'), /新私鑰登入測試未通過/);
    assert.equal(await readFile(preservedLegacy, 'utf8'), 'old-private-key');
    assert.deepEqual((await readdir(failedDirectory)).sort(), ['pets3_production', 'pets3_production.pub']);
    assert.deepEqual(failed.calls.filter((call) => call.type === 'password-ssh').map((call) => call.action), ['install-key', 'remove-key']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Production status returns both live checkout SHA and recorded deployment SHA', async () => {
  const { OperationsManager } = require('../operations');
  const manager = new OperationsManager();
  const recordedCommit = 'a'.repeat(40);
  const liveCommit = 'b'.repeat(40);
  const state = [
    'status=SUCCESS', `commit=${recordedCommit}`, `previous_commit=${'c'.repeat(40)}`,
    'timestamp=2026-10-20T12:00:00+08:00', 'backup=/home/zhe/pets-backups/pets_backup_20261020_120000.tar.gz',
    'verification=PASS', 'log_file=/home/zhe/pets-deploy-state/logs/deploy-20261020-120000.log',
    'verified_at=2026-10-20T12:10:00+08:00',
  ].join('\n');
  manager.runPasswordSshStatus = async () => ({
    exitCode: 0, stdout: `${state}\nPETS_LIVE_COMMIT=${liveCommit}\n`, stderr: '', error: null, timedOut: false,
  });
  const status = await manager.getProductionStatus({ username: 'zhe', password: 'mock-secret' });
  assert.equal(status.available, true);
  assert.equal(status.commit, recordedCommit);
  assert.equal(status.liveCommit, liveCommit);

  manager.runPasswordSshStatus = async () => ({
    exitCode: 0, stdout: state, stderr: '', error: null, timedOut: false,
  });
  const missingLiveSha = await manager.getProductionStatus({ username: 'zhe', password: 'mock-secret' });
  assert.equal(missingLiveSha.available, false);
  assert.match(missingLiveSha.reason, /目前程式 SHA/);
});

test('completed deployment reports the verified Pets Production SHA', () => {
  const deployment = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy-production.ps1'), 'utf8');
  const operations = fs.readFileSync(path.join(__dirname, '..', 'operations.js'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(deployment, /deploymentState = if \(\$Type -eq 'deployment-complete'/);
  assert.match(operations, /deploymentState: parsed\.result\.deploymentState/);
  assert.match(app, /displayCompletedDeployment\(operation\)/);
  assert.match(app, /result\?\.shaMatches/);
  assert.match(app, /Pets Production SHA 已核對/);
});

test('deployment console messages remain visible without analyzer Write-Host warnings', () => {
  const deployment = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy-production.ps1'), 'utf8');
  assert.match(deployment, /function Write-DeploymentMessage/);
  assert.match(deployment, /\[Console\]::Out\.WriteLine\(\$Message\)/);
  assert.doesNotMatch(deployment, /\bWrite-Host\b/);
});

test('Production deployment target preflight runs read-only before freeze authorization', () => {
  const deployment = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy-production.ps1'), 'utf8');
  const sshAuth = deployment.indexOf('Test-ProductionSshAuthentication');
  const targetCheck = deployment.indexOf('Test-ProductionDeploymentTarget -ExpectedSha $ExpectedCommit');
  const freezePrompt = deployment.indexOf("-Kind 'deploy-freeze'");
  const deployStart = deployment.indexOf('Starting Production deployment for');
  assert.ok(sshAuth >= 0 && targetCheck > sshAuth && freezePrompt > targetCheck && deployStart > freezePrompt);

  const targetFunction = deployment.slice(deployment.indexOf('function Test-ProductionDeploymentTarget'), deployment.indexOf('function Get-ProductionState'));
  assert.doesNotMatch(targetFunction, /git ls-remote|timeout 45s/);
  const readOnlySsh = deployment.slice(deployment.indexOf('function Invoke-ReadOnlySsh'), deployment.indexOf('function Test-ProductionSshAuthentication'));
  assert.match(readOnlySsh, /WaitForExit\(\$TimeoutSeconds \* 1000\)/);
  assert.match(readOnlySsh, /process\.Kill\(\)/);
  assert.match(targetFunction, /Invoke-ReadOnlySsh/);
  assert.match(targetFunction, /PETS_DEPLOY_PREFLIGHT_READY/);
  assert.match(targetFunction, /deploy\/deploy\.sh/);

  const bootstrap = deployment.slice(deployment.indexOf('$bootstrapScript = @\''), deployment.indexOf("\n'@", deployment.indexOf('$bootstrapScript = @\'')));
  assert.match(bootstrap, /bash "\$tmp_dir\/deploy\/deploy\.sh"/);
  assert.match(bootstrap, /BACKUP_DIR='__BACKUP_DIRECTORY__'/);
  assert.match(bootstrap, /STATE_DIR='__STATE_DIRECTORY__'/);
  const deployCommand = deployment.match(/\$deployCommand = "([^"]+)"/)?.[1];
  assert.ok(deployCommand);
  assert.match(deployCommand, /base64 -d/);
  assert.doesNotMatch(deployCommand, /ls-remote|remote_url/);
  const mutationStart = deployment.indexOf("$script:DeploymentPhase = 'production-deploy'");
  const mutationFlag = deployment.indexOf('$script:WebRemoteMutationStarted = $true', mutationStart);
  const sshInvocation = deployment.indexOf('& $script:SshPath', mutationStart);
  assert.ok(mutationFlag > mutationStart && sshInvocation > mutationFlag);
});

test('設定頁的 Pets SSH 與服務連接埠設定會傳入遠端部署並套用', () => {
  const operations = fs.readFileSync(path.join(__dirname, '..', 'operations.js'), 'utf8');
  const deployment = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy-production.ps1'), 'utf8');
  const deploy = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy', 'deploy.sh'), 'utf8');
  const helper = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy', 'pets-apply-runtime-settings.sh'), 'utf8');
  for (const setting of ['SshPort', 'SshKeyPath', 'PublicPort', 'BackendPort', 'FrontendPort', 'AllowedOrigins']) {
    assert.ok(operations.includes(`'-${setting}'`), `${setting} must be passed by the operations manager`);
  }
  for (const setting of ['PUBLIC', 'BACKEND', 'FRONTEND', 'ALLOWED_ORIGINS']) {
    assert.match(deployment, new RegExp(`export PETS_DEPLOY_${setting}`));
  }
  assert.match(deploy, /sudo -n \/usr\/local\/sbin\/pets-apply-runtime-settings/);
  assert.match(deploy, /127\.0\.0\.1:\$\{BACKEND_PORT\}\/api\/health/);
  assert.match(deploy, /check_http_with_retry "http:\/\/127\.0\.0\.1:\$\{FRONTEND_PORT\}\//);
  assert.match(helper, /EnvironmentFile=-\/etc\/pets\/runtime-settings/);
  assert.match(helper, /systemctl daemon-reload/);
  assert.match(helper, /systemctl reload nginx/);
});

test('Production state parser preserves a single SSH output line', () => {
  const deployment = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy-production.ps1'), 'utf8');
  const stateFunction = deployment.slice(deployment.indexOf('function Get-ProductionState'), deployment.indexOf('function Assert-ProductionState'));
  assert.match(stateFunction, /\$lines = @\(Invoke-ReadOnlySsh -RemoteCommand \$remoteCommand\)/);
  assert.match(stateFunction, /\$lines\.Count -eq 1 -and \$lines\[0\] -ceq 'PETS_DEPLOY_STATE_NONE'/);
});

test('GitHub 推送結果未確認時不會誤報為 Production 部署已開始', () => {
  const deployment = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy-production.ps1'), 'utf8');
  const operations = fs.readFileSync(path.join(__dirname, '..', 'operations.js'), 'utf8');
  assert.match(deployment, /phase = \$script:DeploymentPhase/);
  assert.match(deployment, /\$script:DeploymentPhase = 'github-push'/);
  assert.match(operations, /parsed\.result\.phase === 'github-push'/);
  assert.match(operations, /正式伺服器部署尚未開始/);
});

test('部署 SSH 金鑰被拒絕時明確指出部署尚未開始及修正方向', () => {
  const deployment = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy-production.ps1'), 'utf8');
  assert.ok(deployment.includes('Permission denied'));
  assert.ok(deployment.includes('publickey(?:,password)?'));
  assert.match(deployment, /正式部署尚未開始/);
  assert.match(deployment, /對應公鑰是否已授權給 \$\(\$script:SshTarget\.Split\('@'\)\[0\]\) 帳號/);
});

test('遠端備份逾時會標示結果未確認，mock 不會連線 Production', async () => {
  const { OperationsManager } = require('../operations');
  const manager = new OperationsManager();
  manager.runSsh = async (command, options) => {
    assert.match(command, /BACKUP_DIR='\/home\/zhe\/pets-backups'.*deploy\/backup\.sh/);
    options.onSpawn();
    return { exitCode: null, stdout: '', stderr: '', error: null, timedOut: true };
  };
  const operation = await manager.startOperation('backup', { hostId: 'mvp' });
  await manager.operations.get(operation.id).promise;
  const result = manager.getOperation(operation.id);
  assert.equal(result.status, 'unconfirmed');
  assert.match(result.error, /結果未確認/);
});

test('備份與還原腳本明確回報失敗時標示失敗；mock 不會連線 Production', async () => {
  const { OperationsManager } = require('../operations');
  const backupManager = new OperationsManager();
  backupManager.runSsh = async () => ({ exitCode: 2, stdout: '[backup.sh ERROR] mock failure', stderr: '', error: null, timedOut: false });
  const backup = await backupManager.startOperation('backup', { hostId: 'mvp' });
  await backupManager.operations.get(backup.id).promise;
  assert.equal(backupManager.getOperation(backup.id).status, 'failed');

  const restoreManager = new OperationsManager();
  let restoreCall = 0;
  restoreManager.runSsh = async (command, options) => {
    restoreCall += 1;
    if (command.startsWith('test -f')) return { exitCode: 0, stdout: '', stderr: '', error: null, timedOut: false };
    if (command.startsWith('for service in')) {
      return {
        exitCode: 0,
        stdout: 'mysql.service=active\npets-backend.service=active\npets-frontend.service=active\nnginx.service=active\n',
        stderr: '', error: null, timedOut: false,
      };
    }
    if (command.includes('restore.sh')) {
      assert.equal(options.stdinText, 'RESTORE\n');
      return { exitCode: 1, stdout: '[restore.sh ERROR] mock failure', stderr: '', error: null, timedOut: false };
    }
    if (command.includes('systemctl start') && command.includes('pets-backend.service')) {
      throw new Error('mock SSH reconnect failure');
    }
    return { exitCode: 0, stdout: '', stderr: '', error: null, timedOut: false };
  };
  const restore = await restoreManager.startOperation('restore', {
    backupName: 'pets_backup_20261020_123456.tar.gz', hostId: 'mvp',
  });
  await restoreManager.operations.get(restore.id).promise;
  const restoreResult = restoreManager.getOperation(restore.id);
  assert.equal(restoreResult.status, 'failed');
  assert.match(restoreResult.error, /還原腳本回報失敗/);
  assert.match(restoreResult.error, /mock SSH reconnect failure/);
  assert.equal(restoreCall, 7, 'failed restore should restore both previously active services');
});

test('啟動檔與服務入口使用同一路徑及連接埠', () => {
  const bat = fs.readFileSync(path.join(__dirname, '..', '啟動管理中心.bat'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(bat, /node\.exe "%~dp0server\.js"/i);
  assert.match(bat, /randomUUID/);
  assert.match(server, /const HOST = '127\.0\.0\.1'/);
  assert.match(server, /const PORT = 4173/);
  assert.match(server, /function start\(\{ host = HOST, port,/);
  assert.match(server, /const listenPort = port === undefined \? operations\.getSettings\(\)\.managerPort : port/);
  assert.match(server, /server\.listen\(listenPort, host/);
  assert.match(server, /const url = `http:\/\/\$\{host\}:\$\{listenPort\}\//);
});
