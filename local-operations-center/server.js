'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { OperationsManager, SAFE_BACKUP_NAME, safeText } = require('./operations');

const HOST = '127.0.0.1';
const PORT = 4173;
const PUBLIC_ROOT = path.resolve(__dirname, 'public');
const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
]);

function sendText(response, statusCode, message) {
  response.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  response.end(message);
}

function sendJson(response, statusCode, value) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  });
  response.end(JSON.stringify(value));
}

function sendBackupDownload(response, artifact) {
  response.writeHead(200, {
    'Content-Type': 'application/gzip',
    'Content-Length': artifact.size,
    'Content-Disposition': `attachment; filename="${artifact.name}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  const stream = fs.createReadStream(artifact.path);
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try { await fs.promises.rm(artifact.directory, { recursive: true, force: true }); }
    catch (error) { console.error(`無法清理暫存備份下載檔：${safeText(error.message)}`); }
  };
  stream.once('error', (error) => {
    console.error(`讀取暫存備份下載檔失敗：${safeText(error.message)}`);
    response.destroy();
  });
  stream.once('close', cleanup);
  response.once('close', () => stream.destroy());
  stream.pipe(response);
}

async function readJsonBody(request, maxBytes = 8192) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('請求內容太大。');
    chunks.push(chunk);
  }
  if (total === 0) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value;
  } catch {
    throw new Error('請求格式無效。');
  }
}

function validHostId(value) {
  return value === undefined || (typeof value === 'string' && /^[a-z0-9-]{1,32}$/.test(value));
}

function createServer({ host = HOST, port = PORT, operations = new OperationsManager() } = {}) {
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD' &&
        !(request.method === 'POST' && request.url.startsWith('/api/'))) {
      response.setHeader('Allow', 'GET, HEAD');
      return sendText(response, 405, '不支援此請求方式。');
    }

    let parsedUrl;
    let pathname;
    try {
      parsedUrl = new URL(request.url, `http://${HOST}:${PORT}`);
      pathname = decodeURIComponent(parsedUrl.pathname);
    } catch {
      return sendText(response, 400, '網址格式無效。');
    }

    if (pathname.startsWith('/api/')) {
      const authority = `127.0.0.1:${server.address()?.port || port}`;
      const origin = request.headers.origin;
      let validOrigin = false;
      try {
        const originUrl = new URL(origin);
        validOrigin = originUrl.protocol === 'http:' && originUrl.hostname === '127.0.0.1' &&
          originUrl.port === String(server.address()?.port || port);
      } catch {}
      if (request.headers.host !== authority || (request.method === 'POST' && !validOrigin) ||
          (origin && !validOrigin) || request.headers['x-ops-token'] !== operations.token) {
        return sendJson(response, 403, { error: '本機管理頁面驗證失敗，請重新載入頁面。' });
      }

      try {
        if (request.method === 'GET' && pathname === '/api/hosts') {
          return sendJson(response, 200, {
            hosts: operations.listHosts(),
            removedHosts: operations.listRemovedHosts(),
          });
        }
        if (request.method === 'GET' && pathname === '/api/settings') {
          return sendJson(response, 200, operations.getSettings());
        }
        if (request.method === 'POST' && pathname === '/api/settings') {
          const body = await readJsonBody(request);
          return sendJson(response, 200, await operations.updateSettings(body));
        }
        const hostSettingsRoute = /^\/api\/hosts\/(mvp|pets|pets-2)\/(update|remove|restore)$/.exec(pathname);
        if (request.method === 'POST' && hostSettingsRoute) {
          const [, hostId, action] = hostSettingsRoute;
          if (action === 'update') {
            const body = await readJsonBody(request);
            return sendJson(response, 200, { host: await operations.updateHostProfile(hostId, body) });
          }
          if (action === 'remove') {
            const body = await readJsonBody(request);
            if (typeof body.confirmation !== 'string' || body.confirmation.length > 80) {
              return sendJson(response, 400, { error: '請輸入所選主機名稱以確認移除。' });
            }
            return sendJson(response, 200, await operations.removeHostProfile(hostId, body.confirmation));
          }
          return sendJson(response, 200, await operations.restoreHostProfile(hostId));
        }
        if (request.method === 'GET' && pathname === '/api/ssh/key') {
          const hostId = parsedUrl.searchParams.get('hostId') || 'mvp';
          if (!validHostId(hostId)) return sendJson(response, 400, { error: '所選主機設定無效。' });
          return sendJson(response, 200, await operations.getSshKeyStatus(hostId));
        }
        if (request.method === 'GET' && pathname === '/api/ssh-agent') {
          const hostId = parsedUrl.searchParams.get('hostId') || 'mvp';
          if (!validHostId(hostId)) return sendJson(response, 400, { error: '所選主機設定無效。' });
          return sendJson(response, 200, await operations.getSshAgentStatus(hostId));
        }
        if (request.method === 'POST' && pathname === '/api/ssh-agent/start') {
          const body = await readJsonBody(request);
          if (!validHostId(body.hostId)) return sendJson(response, 400, { error: '所選主機設定無效。' });
          return sendJson(response, 200, await operations.startSshAgentAndLoadKey(body.hostId || 'mvp'));
        }
        if (request.method === 'POST' && pathname === '/api/ssh/key/rotate') {
          const body = await readJsonBody(request);
          if (!validHostId(body.hostId) || typeof body.password !== 'string' ||
              body.password.length < 1 || body.password.length > 1024 || /[\r\n\0]/.test(body.password)) {
            return sendJson(response, 400, { error: '請輸入所選 Ubuntu 帳號的有效 SSH 密碼。' });
          }
          const credentials = { password: body.password };
          try {
            return sendJson(response, 200, await operations.rotateSshKey(body.hostId, credentials.password));
          } finally {
            credentials.password = '';
            body.password = '';
          }
        }
        const hostTrustRoute = /^\/api\/hosts\/([a-z0-9-]{1,32})\/trust$/.exec(pathname);
        if (request.method === 'POST' && hostTrustRoute) {
          const body = await readJsonBody(request);
          if (typeof body.fingerprint !== 'string' || body.fingerprint.length > 64) {
            return sendJson(response, 400, { error: '請輸入從 Ubuntu 主機本機取得的 SHA256 ED25519 指紋。' });
          }
          return sendJson(response, 200, await operations.trustHostKey(hostTrustRoute[1], body.fingerprint));
        }
        if (request.method === 'GET' && pathname === '/api/status/local') {
          return sendJson(response, 200, await operations.getLocalStatus());
        }
        if (request.method === 'GET' && pathname === '/api/releases') {
          return sendJson(response, 200, {
            releases: await operations.getReleaseTags(),
            status: await operations.getLocalStatus(),
          });
        }
        if (request.method === 'POST' && pathname === '/api/releases') {
          const body = await readJsonBody(request);
          if (typeof body.tag !== 'string' || body.tag.length > 32 ||
              typeof body.expectedHead !== 'string') {
            return sendJson(response, 400, { error: '版本標籤資料或確認內容無效；未執行發布。' });
          }
          return sendJson(response, 200, await operations.publishReleaseTag(body.tag, body.expectedHead));
        }
        if (request.method === 'GET' && pathname === '/api/services') {
          const hostId = parsedUrl.searchParams.get('hostId') || 'mvp';
          if (!validHostId(hostId)) return sendJson(response, 400, { error: '所選主機設定無效。' });
          return sendJson(response, 200, await operations.getServiceStatus(hostId));
        }
        if (request.method === 'GET' && pathname === '/api/services/logs') {
          const hostId = parsedUrl.searchParams.get('hostId') || 'mvp';
          const service = parsedUrl.searchParams.get('service');
          if (!validHostId(hostId) || typeof service !== 'string' || service.length > 64) {
            return sendJson(response, 400, { error: '主機或服務名稱無效。' });
          }
          if (!['mysql.service', 'pets-backend.service', 'pets-frontend.service', 'nginx.service'].includes(service)) {
            return sendJson(response, 400, { error: '服務名稱不在 Pets 允許清單中。' });
          }
          return sendJson(response, 200, await operations.getServiceLogs(hostId, service));
        }
        if (request.method === 'GET' && pathname === '/api/git/changes') {
          return sendJson(response, 200, await operations.getGitChanges());
        }
        if (request.method === 'GET' && pathname === '/api/git/commit-preview') {
          return sendJson(response, 200, await operations.getCommitPreview());
        }
        if (request.method === 'GET' && pathname === '/api/git/diff') {
          const filePath = parsedUrl.searchParams.get('path');
          if (!filePath) return sendJson(response, 400, { error: '請指定要檢視的變更檔案。' });
          return sendJson(response, 200, await operations.getGitDiff(filePath));
        }
        if (request.method === 'POST' && pathname === '/api/git/commit-all') {
          const body = await readJsonBody(request, 1024 * 1024);
          if (!Array.isArray(body.expectedFiles) || body.expectedFiles.length > 500 ||
              typeof body.message !== 'string' || typeof body.expectedHead !== 'string') {
            return sendJson(response, 400, { error: '提交資料或確認內容無效，未執行提交。' });
          }
          return sendJson(response, 200, await operations.commitAll(
            body.expectedHead, body.expectedFiles, body.message,
          ));
        }
        if (request.method === 'GET' && pathname === '/api/backups') {
          const hostId = parsedUrl.searchParams.get('hostId') || undefined;
          if (!validHostId(hostId)) return sendJson(response, 400, { error: '目標主機設定無效。' });
          return sendJson(response, 200, await operations.listBackups(hostId));
        }
        if (request.method === 'GET' && pathname === '/api/backups/download') {
          const hostId = parsedUrl.searchParams.get('hostId') || 'mvp';
          const backupName = parsedUrl.searchParams.get('name');
          if (!validHostId(hostId) || typeof backupName !== 'string' || !SAFE_BACKUP_NAME.test(backupName)) {
            return sendJson(response, 400, { error: '主機設定或備份檔名無效；未下載資料。' });
          }
          sendBackupDownload(response, await operations.downloadBackupArtifact(hostId, backupName));
          return;
        }
        if (request.method === 'POST' && pathname === '/api/operations') {
          const body = await readJsonBody(request);
          if (!['backup', 'bootstrap', 'deploy', 'restore', 'service-control'].includes(body.kind)) {
            return sendJson(response, 400, { error: '不支援的操作。' });
          }
          if (!validHostId(body.hostId)) {
            return sendJson(response, 400, { error: '目標主機設定無效；未執行操作。' });
          }
          if (body.kind === 'deploy' && body.releaseTag !== undefined &&
              (typeof body.releaseTag !== 'string' || body.releaseTag.length > 32)) {
            return sendJson(response, 400, { error: '部署版本標籤無效；未執行操作。' });
          }
          if (body.kind === 'service-control' &&
              (!['start', 'restart', 'stop'].includes(body.action))) {
            return sendJson(response, 400, { error: 'Pets 服務操作無效；未執行操作。' });
          }
          if (body.kind === 'bootstrap' &&
              (body.confirmation !== 'BOOTSTRAP' || typeof body.sudoPassword !== 'string' ||
               body.sudoPassword.length < 1 || body.sudoPassword.length > 1024 ||
               /[\r\n\0]/.test(body.sudoPassword) ||
               typeof body.ownerUsername !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(body.ownerUsername) ||
               typeof body.ownerPassword !== 'string' || body.ownerPassword.length < 16 ||
               body.ownerPassword.length > 1024 || /[\x00-\x1f\x7f]/.test(body.ownerPassword) ||
               body.runtimeConfirmed !== true || body.githubReadConfirmed !== true)) {
            return sendJson(response, 400, { error: '首次建置資料無效；需完成版本相容與 GitHub 讀取方式確認，並提供有效的管理者帳密。' });
          }
          if (body.kind === 'restore' && !SAFE_BACKUP_NAME.test(String(body.backupName || ''))) {
            return sendJson(response, 400, { error: '備份檔名無效；未執行還原。' });
          }
          return sendJson(response, 202, await operations.startOperation(body.kind, body));
        }
        const operationRoute = /^\/api\/operations\/([0-9a-f-]{36})$/.exec(pathname);
        if (operationRoute && request.method === 'GET') {
          const operation = operations.getOperation(operationRoute[1]);
          return operation ? sendJson(response, 200, operation) : sendJson(response, 404, { error: '找不到此操作。' });
        }
        if (request.method !== 'GET' && request.method !== 'POST') {
          response.setHeader('Allow', 'GET, POST');
          return sendJson(response, 405, { error: '不支援此請求方式。' });
        }
        return sendJson(response, 404, { error: '找不到此管理功能。' });
      } catch (error) {
        return sendJson(response, 400, { error: safeText(error.message || '操作無法完成。') });
      }
    }

    if (pathname === '/') pathname = '/index.html';
    const filePath = path.resolve(PUBLIC_ROOT, `.${pathname}`);
    const relativePath = path.relative(PUBLIC_ROOT, filePath);
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      return sendText(response, 403, '禁止存取此路徑。');
    }

    fs.realpath(filePath, (realPathError, resolvedFilePath) => {
      if (realPathError) return sendText(response, 404, '找不到此頁面。');
      const resolvedRelativePath = path.relative(PUBLIC_ROOT, resolvedFilePath);
      if (resolvedRelativePath.startsWith('..') || path.isAbsolute(resolvedRelativePath)) {
        return sendText(response, 403, '禁止存取此路徑。');
      }
      fs.stat(resolvedFilePath, (statError, stat) => {
        if (statError || !stat.isFile()) return sendText(response, 404, '找不到此頁面。');
        const contentType = MIME_TYPES.get(path.extname(resolvedFilePath).toLowerCase());
        if (!contentType) return sendText(response, 404, '找不到此頁面。');

        response.writeHead(200, {
          'Content-Type': contentType,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'no-store',
        });
        if (request.method === 'HEAD') return response.end();
        if (path.basename(resolvedFilePath) === 'index.html') {
          fs.readFile(resolvedFilePath, 'utf8', (readError, html) => {
            if (readError) return response.destroy();
            response.end(html.replace('<!-- OPS_TOKEN -->', `<meta name="ops-token" content="${operations.token}">`));
          });
          return;
        }
        const stream = fs.createReadStream(resolvedFilePath);
        stream.on('error', () => {
          if (!response.headersSent) sendText(response, 500, '讀取頁面時發生錯誤。');
          else response.destroy();
        });
        stream.pipe(response);
      });
    });
  });
  server.operations = operations;
  return server;
}

function openBrowser(url) {
  if (process.platform !== 'win32') {
    console.log('請在瀏覽器開啟：' + url);
    return;
  }
  execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], (error) => {
    if (error) console.log('瀏覽器無法自動開啟，請手動前往：' + url);
  });
}

function start({ host = HOST, port, openBrowserFunction = openBrowser, operations = new OperationsManager() } = {}) {
  const listenPort = port === undefined ? operations.getSettings().managerPort : port;
  const server = createServer({ host, port: listenPort, operations });
  server.once('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`本機連接埠 ${listenPort} 已被使用。請關閉占用該連接埠的程式後，再重新啟動管理中心。`);
    } else {
      console.error(`本機服務啟動失敗：${error.message}`);
    }
    process.exitCode = 1;
  });
  server.listen(listenPort, host, () => {
    const url = `http://${host}:${listenPort}/`;
    console.log(`寵物3.0管理中心已啟動：${url}`);
    console.log('關閉此命令視窗即可停止本機服務。');
    openBrowserFunction(url);
  });
  return server;
}

if (require.main === module) start();

module.exports = { HOST, PORT, PUBLIC_ROOT, createServer, readJsonBody, start };
