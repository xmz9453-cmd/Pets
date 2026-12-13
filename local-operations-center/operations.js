'use strict';

const { randomBytes, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { DEFAULTS: DEFAULT_HOSTS, HostRegistry, fingerprintOf } = require('./hosts');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_HOST_ID = 'mvp';
const PRODUCTION = Object.freeze({
  host: DEFAULT_HOSTS[0].host,
  username: DEFAULT_HOSTS[0].username,
  projectRoot: DEFAULT_HOSTS[0].projectRoot,
  backupDirectory: DEFAULT_HOSTS[0].backupDirectory,
  stateFile: DEFAULT_HOSTS[0].stateFile,
});
const SAFE_BACKUP_NAME = /^pets_backup_\d{8}_\d{6}\.tar\.gz$/;
const MUTATING_ACTIONS = new Set(['backup', 'bootstrap', 'deploy', 'restore', 'service-control']);
const OPERATION_OUTPUT_LIMIT = 80;
const OUTPUT_LINE_LIMIT = 1200;
const GIT_MUTATION_TIMEOUT = 120000;
const RELEASE_TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const PETS_SERVICES = ['mysql.service', 'pets-backend.service', 'pets-frontend.service', 'nginx.service'];
const MANAGED_PETS_SERVICES = ['pets-backend.service', 'pets-frontend.service'];
const BLOCKED_REVIEW_PATH = /(^|[\\/])\.github([\\/]|$)/i;
const SENSITIVE_REVIEW_PATH = /(^|[\\/])(?:\.env(?:\.|$)|[^\\/]*(?:\.pem|\.key|\.pfx|\.p12|\.cer|\.crt)$|id_(?:rsa|ed25519)|[^\\/]*(?:secret|credential|password)[^\\/]*$)/i;
const REVIEWED_PASSWORD_DIAGNOSTIC = 'local-operations-center/ssh-password-status.ps1';

function isSensitiveReviewPath(filePath) {
  const normalizedPath = String(filePath).replace(/\\/g, '/');
  return normalizedPath !== REVIEWED_PASSWORD_DIAGNOSTIC && SENSITIVE_REVIEW_PATH.test(filePath);
}

function safeText(value) {
  return String(value ?? '')
    .replace(/(https?:\/\/)[^/@\s]+@/gi, '$1[REDACTED]@')
    .replace(/^(\s*Authorization\s*[:=]\s*).*$/gim, '$1[REDACTED]')
    .replace(/\b(DB_PASSWORD|PASSWORD|PASSWD|PASSPHRASE|TOKEN|SECRET|API_KEY)\s*=\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .slice(0, OUTPUT_LINE_LIMIT);
}

function quotePosix(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function quotePowerShell(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function parseDeploymentState(text) {
  if (String(text).trim().length === 0) {
    throw new Error('Production 部署狀態查詢沒有收到資料；遠端狀態檔可能是空檔。');
  }
  const fields = Object.create(null);
  const allowed = new Set(['status', 'commit', 'previous_commit', 'timestamp', 'backup', 'verification', 'log_file', 'verified_at']);
  for (const line of String(text).split(/\r?\n/).filter(Boolean)) {
    const match = /^([a-z_]+)=(.*)$/.exec(line);
    if (!match || !allowed.has(match[1]) || fields[match[1]] !== undefined || !match[2]) {
      throw new Error('Production 部署狀態內容無法安全解析。');
    }
    fields[match[1]] = match[2];
  }
  const requiredFields = ['status', 'commit', 'previous_commit', 'timestamp', 'backup', 'verification', 'log_file'];
  const missingFields = requiredFields.filter((required) => !fields[required]);
  if (missingFields.length > 0) {
    throw new Error(`Production 部署狀態缺少必要欄位：${missingFields.join(', ')}`);
  }
  if (!['RUNNING', 'FAILED', 'DEPLOYED', 'SUCCESS'].includes(fields.status) ||
      !/^(pending|NONE|[a-f0-9]{40})$/i.test(fields.commit) ||
      !/^(NONE|[a-f0-9]{40})$/i.test(fields.previous_commit) ||
      !/^(pending|NONE|.+\/pets_backup_\d{8}_\d{6}\.tar\.gz)$/.test(fields.backup) ||
      !/^(pending|failed|PASS)$/.test(fields.verification) ||
      !/^.+\/logs\/deploy-\d{8}-\d{6}\.log$/.test(fields.log_file) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/.test(fields.timestamp)) {
    throw new Error('Production 部署狀態欄位值無效。');
  }
  const hasSha = /^[a-f0-9]{40}$/i.test(fields.commit);
  const hasBackup = /^.+\/pets_backup_\d{8}_\d{6}\.tar\.gz$/.test(fields.backup);
  const valid = {
    RUNNING: fields.verification === 'pending' && (fields.commit === 'pending' || hasSha) && (fields.backup === 'pending' || hasBackup),
    FAILED: fields.verification === 'failed' && (fields.commit === 'NONE' || hasSha) &&
      (fields.backup === 'NONE' || fields.backup === 'pending' || hasBackup),
    DEPLOYED: fields.verification === 'pending' && hasSha && hasBackup,
    SUCCESS: fields.verification === 'PASS' && hasSha && hasBackup && !!fields.verified_at && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/.test(fields.verified_at),
  }[fields.status];
  if (!valid || (fields.status !== 'SUCCESS' && fields.verified_at !== undefined)) {
    throw new Error('Production 部署狀態欄位組合不一致。');
  }
  return {
    status: fields.status,
    commit: fields.commit.toLowerCase(),
    verification: fields.verification,
    timestamp: fields.timestamp,
    verifiedAt: fields.verified_at || null,
  };
}

function createChild(command, args, { cwd, timeoutMs, onLine, onSpawn, rawStdout = false, env = process.env, spawnImpl = spawn } = {}) {
  const child = spawnImpl(command, args, {
    cwd,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
  });
  if (onSpawn) child.once('spawn', () => onSpawn(child));
  let stdout = '';
  let rawStdoutBytes = 0;
  let stderr = '';
  let timedOut = false;
  let outputTruncated = false;
  const outLines = rawStdout ? null : readline.createInterface({ input: child.stdout });
  const errLines = readline.createInterface({ input: child.stderr });
  const append = (target, line) => {
    const safeLine = safeText(line);
    if (target === 'stdout') stdout += `${safeLine}\n`;
    else stderr += `${safeLine}\n`;
    if (stdout.length + stderr.length > 60000) {
      stdout = stdout.slice(-30000);
      stderr = stderr.slice(-30000);
      outputTruncated = true;
    }
    if (onLine) onLine(target, line);
  };
  if (rawStdout) {
    const chunks = [];
    child.stdout.on('data', (chunk) => {
      rawStdoutBytes += chunk.length;
      if (rawStdoutBytes > 8 * 1024 * 1024) {
        outputTruncated = true;
        child.kill();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    child.stdout.on('end', () => { stdout = Buffer.concat(chunks).toString('utf8'); });
  } else {
    outLines.on('line', (line) => append('stdout', line));
  }
  errLines.on('line', (line) => append('stderr', line));
  const timer = setTimeout(() => {
    timedOut = true;
    if (process.platform === 'win32' && child.pid) {
      const taskkill = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'taskkill.exe');
      const stopper = spawnImpl(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        shell: false,
      });
      stopper.on('error', () => child.kill());
      stopper.once('exit', (exitCode) => {
        if (exitCode !== 0 && !child.killed) child.kill();
      });
    } else {
      child.kill('SIGKILL');
    }
  }, timeoutMs);
  timer.unref?.();
  const done = new Promise((resolve) => {
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ exitCode: null, stdout, stderr, error, timedOut, outputTruncated });
    });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      if (outputTruncated) append('stderr', '[管理中心] 輸出過長，僅保留最後一段摘要。');
      resolve({ exitCode, signal, stdout, stderr, error: null, timedOut, outputTruncated });
    });
  });
  return { child, done };
}

class OperationsManager {
  constructor({ root = PROJECT_ROOT, spawnImpl = spawn, clock = () => new Date(), hostRegistry } = {}) {
    this.root = root;
    this.spawnImpl = spawnImpl;
    this.clock = clock;
    this.hostRegistry = hostRegistry || new HostRegistry({
      scanHostKey: (host, port) => this.scanHostKey(host, port),
    });
    this.token = randomBytes(32).toString('hex');
    this.operations = new Map();
    this.activeMutationId = null;
    this.gitMutation = false;
  }

  now() { return this.clock().toISOString(); }

  publicOperation(operation) {
    const { id, kind, status, stage, createdAt, updatedAt, confirmation, summary, output, error, result } = operation;
    return { id, kind, status, stage, createdAt, updatedAt, confirmation, summary, output: [...output], error, result };
  }

  addOutput(operation, line) {
    const cleaned = safeText(line).trim();
    if (!cleaned) return;
    if (!operation.output.includes(cleaned)) operation.output.push(cleaned);
    if (operation.output.length > OPERATION_OUTPUT_LIMIT) operation.output.shift();
    operation.updatedAt = this.now();
  }

  async run(command, args, options = {}) {
    const processHandle = createChild(command, args, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs || 30000,
      onLine: options.onLine,
      onSpawn: options.onSpawn,
      rawStdout: options.rawStdout,
      env: options.env,
      spawnImpl: this.spawnImpl,
    });
    if (options.stdinText !== undefined) {
      processHandle.child.stdin.end(options.stdinText);
    } else {
      processHandle.child.stdin.end();
    }
    return processHandle.done;
  }

  async git(args, timeoutMs = 30000, { trimOutput = true, rawStdout = false } = {}) {
    const result = await this.run('git.exe', ['-C', this.root, ...args], {
      cwd: this.root,
      timeoutMs,
      rawStdout,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
    });
    if (result.error || result.timedOut || result.outputTruncated || result.exitCode !== 0) {
      throw new Error('無法讀取本機 Git 狀態。');
    }
    return trimOutput ? result.stdout.trim() : result.stdout;
  }

  parseChangedPaths(porcelain) {
    const fields = String(porcelain).split('\0');
    const entries = [];
    for (let index = 0; index < fields.length; index += 1) {
      const record = fields[index];
      if (!record) continue;
      if (record.length < 4 || record[2] !== ' ') throw new Error('無法安全解析本機變更清單。');
      const status = record.slice(0, 2);
      const filePath = record.slice(3);
      const originalPath = /^[RC]/.test(status[0]) || /^[RC]/.test(status[1]) ? fields[++index] : null;
      if (!filePath || filePath.length > 4096) throw new Error('變更清單含有無效路徑。');
      entries.push({ path: filePath, status, originalPath: originalPath || null,
        sensitive: isSensitiveReviewPath(filePath) || Boolean(originalPath && isSensitiveReviewPath(originalPath)) });
    }
    return entries;
  }

  async getGitChanges() {
    const [branch, head, porcelain] = await Promise.all([
      this.git(['branch', '--show-current']),
      this.git(['rev-parse', '--verify', 'HEAD']),
      this.git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], 30000, { trimOutput: false, rawStdout: true }),
    ]);
    if (!/^[a-f0-9]{40}$/i.test(head)) throw new Error('本機版本格式無效。');
    const allFiles = this.parseChangedPaths(porcelain);
    return {
      branch: branch || 'detached HEAD', head: head.toLowerCase(),
      root: this.root,
      files: allFiles.filter((entry) => !BLOCKED_REVIEW_PATH.test(entry.path) &&
        !(entry.originalPath && BLOCKED_REVIEW_PATH.test(entry.originalPath))),
      hasProtectedChanges: allFiles.some((entry) => BLOCKED_REVIEW_PATH.test(entry.path) ||
        (entry.originalPath && BLOCKED_REVIEW_PATH.test(entry.originalPath))),
    };
  }

  async getCommitPreview() {
    const changes = await this.getGitChanges();
    if (changes.branch !== 'master') throw new Error('目前分支不是 master；已停止提交。');
    const eligible = changes.files.filter((entry) => !entry.sensitive);
    return {
      branch: changes.branch,
      head: changes.head,
      files: eligible.map(({ path: filePath, status, originalPath }) => ({ path: filePath, status, originalPath })),
      excludedSensitiveCount: changes.files.length - eligible.length,
      protectedChangesRemain: changes.hasProtectedChanges,
    };
  }

  validateReviewPath(filePath, changes) {
    if (typeof filePath !== 'string' || !filePath || filePath.length > 4096 ||
        filePath.includes('\0') || path.isAbsolute(filePath) || /^[A-Za-z]:/.test(filePath) ||
        filePath.split(/[\\/]/).some((part) => !part || part === '.' || part === '..') ||
        BLOCKED_REVIEW_PATH.test(filePath)) throw new Error('檔案路徑無效或不允許操作。');
    const current = changes.find((entry) => entry.path === filePath);
    if (!current) throw new Error('此檔案已不在目前變更清單中，請重新載入。');
    return current;
  }

  async getGitDiff(filePath) {
    const changes = await this.getGitChanges();
    const entry = this.validateReviewPath(filePath, changes.files);
    if (entry.sensitive) return { path: entry.path, protected: true, diff: '', message: '此類檔案可能含有憑證或機密，管理中心不顯示內容。' };
    const absolutePath = path.resolve(this.root, filePath);
    const relative = path.relative(this.root, absolutePath);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('檔案路徑超出專案範圍。');
    const stat = await fs.lstat(absolutePath).catch(() => null);
    if (stat?.isSymbolicLink()) throw new Error('為避免讀取專案外內容，不顯示符號連結差異。');
    const deleted = !stat && entry.status.includes('D');
    const untracked = entry.status === '??';
    if (!stat && !entry.originalPath && !deleted) throw new Error('檔案已不存在，請重新載入變更清單。');
    if (stat && !stat.isFile()) throw new Error('只允許檢視一般檔案差異。');
    if (stat && stat.size > 2 * 1024 * 1024) throw new Error('檔案超過 2 MB，管理中心不顯示其差異。');
    if (stat) {
      const actualPath = await fs.realpath(absolutePath);
      const actualRelative = path.relative(this.root, actualPath);
      if (actualRelative === '..' || actualRelative.startsWith(`..${path.sep}`) || path.isAbsolute(actualRelative)) throw new Error('為避免讀取專案外內容，已拒絕此路徑。');
    }
    const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat' };
    const args = (stat && !untracked) || deleted
      ? ['-C', this.root, '--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--', filePath]
      : ['-C', this.root, '--literal-pathspecs', 'diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '--', process.platform === 'win32' ? 'NUL' : '/dev/null', absolutePath];
    const result = await this.run('git.exe', args, { cwd: this.root, timeoutMs: 30000, env });
    const isExpectedNoIndexDiff = untracked && result.exitCode === 1;
    if (result.error || result.timedOut || (result.exitCode !== 0 && !isExpectedNoIndexDiff)) throw new Error('無法讀取這個檔案的差異。');
    const staged = await this.run('git.exe', ['-C', this.root, '--literal-pathspecs', 'diff', '--cached', '--no-ext-diff', '--no-textconv', '--', filePath], {
      cwd: this.root, timeoutMs: 30000,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat' },
    });
    if (staged.error || staged.timedOut || staged.exitCode !== 0) throw new Error('無法讀取已暫存的差異。');
    const combinedDiff = `${staged.stdout ? '[已暫存變更]\n' + staged.stdout : ''}${result.stdout ? '\n[尚未暫存變更]\n' + result.stdout : ''}`;
    const diff = combinedDiff.split(/\r?\n/).map((line) => safeText(line)).join('\n');
    return { path: entry.path, protected: false, truncated: diff.length > 24000, diff: diff.slice(0, 24000) };
  }

  async commitAll(expectedHead, expectedFiles, message) {
    if (!/^[a-f0-9]{40}$/.test(expectedHead) || !Array.isArray(expectedFiles) || expectedFiles.length < 1 ||
        expectedFiles.length > 500 || expectedFiles.some((item) => !item || typeof item.path !== 'string' ||
          typeof item.status !== 'string' || (item.originalPath !== null && item.originalPath !== undefined && typeof item.originalPath !== 'string'))) {
      throw new Error('變更清單無效或已過期，請重新載入。');
    }
    if (typeof message !== 'string' || !message.trim() || message.trim().length > 200 || /[\r\n\0]/.test(message)) {
      throw new Error('請輸入 1 至 200 個字元的單行提交說明。');
    }
    if (this.gitMutation || this.activeMutationId) throw new Error('目前已有其他變更或 Production 操作執行中。');
    this.gitMutation = true;
    try {
      const changes = await this.getGitChanges();
      if (changes.branch !== 'master') throw new Error('目前分支不是 master；已停止提交。');
      const selected = changes.files.filter((entry) => !entry.sensitive);
      const actualSnapshot = selected.map(({ path: filePath, status, originalPath }) => ({ path: filePath, status, originalPath: originalPath || null }));
      const expectedSnapshot = expectedFiles.map(({ path: filePath, status, originalPath }) => ({ path: filePath, status, originalPath: originalPath || null }));
      const sortSnapshot = (items) => items.sort((left, right) => left.path.localeCompare(right.path));
      if (changes.head !== expectedHead || JSON.stringify(sortSnapshot(actualSnapshot)) !== JSON.stringify(sortSnapshot(expectedSnapshot))) {
        throw new Error('確認畫面開啟後本機變更已改變；未提交，請重新載入清單。');
      }
      if (selected.length === 0) throw new Error('沒有可提交的檔案。');
      const gitPaths = [...new Set(selected.flatMap((entry) => [entry.path, entry.originalPath].filter(Boolean)))];
      const add = await this.run('git.exe', ['-C', this.root, '--literal-pathspecs', 'add', '-A', '--', ...gitPaths], {
        cwd: this.root, timeoutMs: GIT_MUTATION_TIMEOUT,
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
      });
      if (add.error || add.timedOut || add.exitCode !== 0) {
        const detail = safeText(add.stderr || add.stdout || add.error?.message || '').trim()
          .split(/\r?\n/).filter(Boolean).slice(-4).join('\n');
        const error = new Error([
          add.timedOut ? '整理變更檔案逾時。' : add.error ? '無法啟動 Git 整理程序。' : `Git 整理變更檔案失敗（退出碼 ${add.exitCode}）。`,
          'Git 可能已暫存部分變更；請先重新載入變更清單查看狀態，勿直接重試。',
          detail,
        ].filter(Boolean).join('\n'));
        error.operationStatus = add.timedOut || add.error ? 'unconfirmed' : 'failed';
        throw error;
      }
      let commitStarted = false;
      const commit = await this.run('git.exe', ['-C', this.root, '--literal-pathspecs', 'commit', '--only', '-m', message.trim(), '--', ...gitPaths], {
        cwd: this.root, timeoutMs: GIT_MUTATION_TIMEOUT,
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
        onSpawn: () => { commitStarted = true; },
      });
      if (commit.error || commit.timedOut) {
        throw new Error(commitStarted ? '提交程序已開始但中斷或逾時；結果未確認。請先重新載入變更清單與版本，再決定下一步。' : '提交程序未能啟動，尚未確認提交結果。');
      }
      if (commit.exitCode !== 0) {
        throw new Error(`提交未完成；檔案仍可能已暫存。請重新載入變更清單檢查。${safeText(commit.stderr).slice(-800)}`);
      }
      const committedHead = (await this.git(['rev-parse', '--verify', 'HEAD'])).toLowerCase();
      const push = await this.run('git.exe', ['-C', this.root, 'push', '--porcelain', 'origin', 'HEAD:refs/heads/master'], {
        cwd: this.root, timeoutMs: GIT_MUTATION_TIMEOUT,
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
      });
      const remote = await this.run('git.exe', ['-C', this.root, 'ls-remote', '--exit-code', 'origin', 'refs/heads/master'], {
        cwd: this.root, timeoutMs: 30000,
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
      });
      const remoteLines = String(remote.stdout || '').split(/\r?\n/).filter(Boolean);
      const remoteMatch = remoteLines.length === 1 && /^([a-f0-9]{40})\s+refs\/heads\/master$/i.exec(remoteLines[0]);
      if (remote.error || remote.timedOut || remote.exitCode !== 0 || !remoteMatch) {
        const error = new Error('本機提交已建立，但無法確認 GitHub master 是否已更新；請重新查詢狀態後再操作，不要直接重試推送。');
        error.operationStatus = 'unconfirmed';
        throw error;
      }
      if (remoteMatch[1].toLowerCase() !== committedHead) {
        if (push.error || push.timedOut || push.exitCode !== 0) {
          throw new Error(`本機提交已建立，但 GitHub master 尚未更新至 ${committedHead}。請先同步遠端並檢查衝突，再重新整理工作樹。`);
        }
        const error = new Error(`GitHub master 回報 ${remoteMatch[1].toLowerCase()}，與本機提交 ${committedHead} 不一致；推送結果未確認，請勿重試。`);
        error.operationStatus = 'unconfirmed';
        throw error;
      }
      return {
        branch: changes.branch,
        head: committedHead,
        files: selected.length,
        pushed: true,
        output: `已將 ${selected.length} 個檔案提交並推送至 GitHub master。`,
      };
    } finally { this.gitMutation = false; }
  }

  async getReleaseTags() {
    const result = await this.run('git.exe', ['-C', this.root, 'ls-remote', '--tags', 'origin'], {
      cwd: this.root, timeoutMs: 30000,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
    });
    if (result.error || result.timedOut || result.exitCode !== 0) {
      throw new Error('無法讀取 GitHub 版本標籤；請確認網路及 GitHub 存取權限。');
    }
    const refs = new Map();
    for (const line of String(result.stdout || '').split(/\r?\n/).filter(Boolean)) {
      const match = /^([a-f0-9]{40})\s+refs\/tags\/(v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:\^\{\})?$/.exec(line);
      if (!match) continue;
      const peeled = line.includes('^{}');
      const current = refs.get(match[2]) || { tag: match[2], commit: null, object: null };
      if (peeled) current.commit = match[1].toLowerCase();
      else current.object = match[1].toLowerCase();
      refs.set(match[2], current);
    }
    return [...refs.values()]
      .map((release) => ({ tag: release.tag, commit: release.commit || release.object }))
      .sort((left, right) => {
        const a = left.tag.slice(1).split('.').map(Number);
        const b = right.tag.slice(1).split('.').map(Number);
        return b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
      });
  }

  async publishReleaseTag(tag, expectedHead) {
    if (typeof tag !== 'string' || !RELEASE_TAG.test(tag) || !/^[a-f0-9]{40}$/.test(expectedHead || '')) {
      throw new Error('版本標籤或目標版本無效；未執行發布。');
    }
    if (this.gitMutation || this.activeMutationId) throw new Error('目前已有其他變更或 Production 操作執行中。');
    this.gitMutation = true;
    try {
      const status = await this.getLocalStatus();
      if (status.branch !== 'master' || !status.clean || status.head !== expectedHead ||
          status.githubMaster !== expectedHead) {
        throw new Error('發布版本標籤前，需確認 master 工作樹乾淨且本機、GitHub master 位於同一版本。');
      }
      const releases = await this.getReleaseTags();
      if (releases.some((release) => release.tag === tag)) throw new Error(`GitHub 已存在 ${tag}；版本標籤不可覆寫。`);
      const existing = await this.git(['tag', '--list', tag]);
      if (existing === tag) throw new Error(`本機已存在 ${tag}；為避免覆寫標籤，已停止發布。`);
      const create = await this.run('git.exe', ['-C', this.root, 'tag', '-a', tag, '-m', tag, expectedHead], {
        cwd: this.root, timeoutMs: GIT_MUTATION_TIMEOUT,
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
      });
      if (create.error || create.timedOut || create.exitCode !== 0) {
        throw new Error('本機版本標籤建立失敗；請重新查詢標籤清單後再操作。');
      }
      const push = await this.run('git.exe', ['-C', this.root, 'push', 'origin', `refs/tags/${tag}`], {
        cwd: this.root, timeoutMs: GIT_MUTATION_TIMEOUT,
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
      });
      const published = await this.getReleaseTags();
      const remoteTag = published.find((release) => release.tag === tag);
      if (!remoteTag || remoteTag.commit !== expectedHead) {
        const error = new Error(push.error || push.timedOut
          ? `版本標籤 ${tag} 的推送結果未確認；請重新整理標籤清單，不要重複建立。`
          : `GitHub 未回報 ${tag} 指向預期版本；標籤發布結果未確認。`);
        error.operationStatus = 'unconfirmed';
        throw error;
      }
      return { tag, commit: expectedHead, published: true };
    } finally { this.gitMutation = false; }
  }

  async getServiceStatus(hostId = DEFAULT_HOST_ID) {
    const host = this.getHost(hostId);
    const command = [
      `for service in ${PETS_SERVICES.map(quotePosix).join(' ')}; do`,
      '  state=$(systemctl is-active "$service" 2>/dev/null || true)',
      '  printf "%s=%s\\n" "$service" "${state:-unknown}"',
      'done',
    ].join('\n');
    const result = await this.runSsh(command, { hostId: host.id, timeoutMs: 45000 });
    if (result.error || result.timedOut || result.exitCode !== 0) {
      throw new Error('無法讀取 Pets Ubuntu 服務狀態；請確認 SSH 連線與主機指紋。');
    }
    const services = String(result.stdout || '').split(/\r?\n/).filter(Boolean).map((line) => {
      const match = /^(mysql|pets-backend|pets-frontend|nginx)\.service=(active|inactive|failed|activating|deactivating|unknown)$/.exec(line);
      return match ? { name: match[1] + '.service', status: match[2] } : null;
    }).filter(Boolean);
    if (services.length !== PETS_SERVICES.length) throw new Error('Ubuntu 未回傳完整且有效的 Pets 服務狀態。');
    return { hostId: host.id, services };
  }

  async getServiceLogs(hostId = DEFAULT_HOST_ID, service) {
    if (!PETS_SERVICES.includes(service)) throw new Error('服務名稱不在允許清單中。');
    const result = await this.runSsh(
      `journalctl -u ${quotePosix(service)} --no-pager -n 120 --output=short-iso`,
      { hostId, timeoutMs: 45000 },
    );
    if (result.error || result.timedOut || result.exitCode !== 0) {
      throw new Error(`無法讀取 ${service} 日誌；請確認帳號權限及服務設定。`);
    }
    return { service, lines: String(result.stdout || '').split(/\r?\n/).filter(Boolean).slice(-120) };
  }

  async getLocalStatus() {
    const [branchValue, head, porcelain] = await Promise.all([
      this.git(['branch', '--show-current']),
      this.git(['rev-parse', '--verify', 'HEAD']),
      this.git(['status', '--porcelain=v1', '--untracked-files=all']),
    ]);
    if (!/^[a-f0-9]{40}$/i.test(head)) throw new Error('本機 HEAD 格式無效。');
    const entries = porcelain ? porcelain.split(/\r?\n/).filter(Boolean) : [];
    let githubMaster = null;
    let githubReason = null;
    try {
      const origin = await this.git(['remote', 'get-url', 'origin']);
      const originUrl = new URL(origin);
      if (originUrl.protocol !== 'https:' || originUrl.hostname.toLowerCase() !== 'github.com' || originUrl.username || originUrl.password) {
        throw new Error('Origin is not a plain GitHub HTTPS URL.');
      }
      const remote = await this.run('git.exe', ['-C', this.root, 'ls-remote', '--exit-code', 'origin', 'refs/heads/master'], {
        cwd: this.root,
        timeoutMs: 15000,
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
      });
      const lines = String(remote.stdout || '').split(/\r?\n/).filter(Boolean);
      const match = lines.length === 1 && /^([a-f0-9]{40})\s+refs\/heads\/master$/i.exec(lines[0]);
      if (remote.error || remote.timedOut || remote.exitCode !== 0 || !match) {
        throw new Error('GitHub master could not be confirmed.');
      }
      githubMaster = match[1].toLowerCase();
    } catch {
      githubReason = '目前無法查詢 GitHub；請確認網路後按「查看狀態」。';
    }
    return {
      branch: branchValue || 'detached HEAD',
      head: head.toLowerCase(),
      root: this.root,
      clean: entries.length === 0,
      changedCount: entries.length,
      githubMaster,
      githubReason,
    };
  }

  sshKeyPath(hostId = DEFAULT_HOST_ID) {
    return this.hostRegistry.get(hostId).keyPath ||
      path.join(os.homedir(), '.ssh', `pets3_production-${hostId}`);
  }

  legacySshKeyPath() {
    return path.join(os.homedir(), '.ssh', 'pets3_production');
  }

  async activeSshKeyPath(hostId = DEFAULT_HOST_ID) {
    const configuredPath = this.hostRegistry.get(hostId).keyPath;
    if (configuredPath) return configuredPath;
    const hostKey = this.sshKeyPath(hostId);
    try {
      await fs.access(hostKey);
      return hostKey;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const legacyKey = this.legacySshKeyPath();
    try {
      await fs.access(legacyKey);
      return legacyKey;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return hostKey;
    }
  }

  sshKeygenPath() {
    return path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keygen.exe');
  }

  sshPath() {
    return path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
  }

  sshAddPath() {
    return path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-add.exe');
  }

  async scanHostKey(host, port = 22) {
    if (process.platform !== 'win32') throw new Error('主機指紋管理僅支援此 Windows 管理中心。');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH 連接埠無效；未掃描主機金鑰。');
    const windowsKeyscan = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keyscan.exe');
    const candidates = [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'ssh-keyscan.exe'),
      windowsKeyscan,
    ];
    let sshKeyscan = null;
    for (const candidate of candidates) {
      try {
        await fs.access(candidate);
        sshKeyscan = candidate;
        break;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'EACCES') throw error;
      }
    }
    if (!sshKeyscan) throw new Error('找不到 Git for Windows 或 Windows OpenSSH 的 ssh-keyscan.exe。');
    const result = await this.run(sshKeyscan, ['-T', '8', '-t', 'ed25519', '-p', String(port), host], {
      cwd: this.root, timeoutMs: 12000,
    });
    if (result.error || result.timedOut || result.exitCode !== 0 || !result.stdout.trim()) {
      throw new Error('無法取得主機 ED25519 公開金鑰；尚未變更任何主機信任設定。');
    }
    return result.stdout;
  }

  async windowsShortPath(filePath) {
    if (process.platform !== 'win32' || !/\s/.test(filePath)) return filePath;
    const powershell = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const encodedPath = Buffer.from(filePath, 'utf16le').toString('base64');
    const command = [
      `$path = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedPath}'))`,
      "Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public static class PetsOperationsPath { [DllImport(\"kernel32.dll\", CharSet=CharSet.Unicode, SetLastError=true)] public static extern uint GetShortPathName(string longPath, StringBuilder shortPath, uint bufferSize); }'",
      '$buffer = New-Object System.Text.StringBuilder 32768',
      '$length = [PetsOperationsPath]::GetShortPathName($path, $buffer, $buffer.Capacity)',
      'if ($length -eq 0 -or $length -ge $buffer.Capacity) { exit 1 }',
      '[Console]::Out.WriteLine($buffer.ToString())',
    ].join('; ');
    const result = await this.run(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(command, 'utf16le').toString('base64'),
    ], { cwd: this.root, timeoutMs: 10000 });
    const shortPath = String(result.stdout || '').trim();
    if (result.error || result.timedOut || result.exitCode !== 0 || !shortPath || /\s/.test(shortPath)) {
      throw new Error('無法將含空格的 SSH known_hosts 路徑轉換為 Windows 短路徑；未建立 SSH 連線。');
    }
    return shortPath;
  }

  listHosts() {
    return this.hostRegistry.list();
  }

  listRemovedHosts() {
    return this.hostRegistry.listRemoved();
  }

  async updateHostProfile(hostId, profile) {
    return this.hostRegistry.update(hostId, profile);
  }

  getSettings() {
    return this.hostRegistry.getSettings();
  }

  async updateSettings(settings) {
    return this.hostRegistry.updateSettings(settings);
  }

  async removeHostProfile(hostId, confirmation) {
    return this.hostRegistry.remove(hostId, confirmation);
  }

  async restoreHostProfile(hostId) {
    return this.hostRegistry.restore(hostId);
  }

  async trustHostKey(hostId, fingerprint) {
    return this.hostRegistry.trust(hostId, fingerprint);
  }

  getHost(hostId = DEFAULT_HOST_ID) {
    const host = this.hostRegistry.get(hostId);
    if (!host.fingerprint) throw new Error('所選主機尚未完成指紋核對與信任；未建立 SSH 連線。');
    return host;
  }

  async runSsh(remoteCommand, { timeoutMs = 30000, stdinText, onSpawn, hostId = DEFAULT_HOST_ID } = {}) {
    if (process.platform !== 'win32') throw new Error('正式環境操作僅支援此 Windows 管理中心。');
    const host = this.getHost(hostId);
    const key = await this.activeSshKeyPath(hostId);
    return this.runSshWithKey(remoteCommand, key, { timeoutMs, stdinText, onSpawn, hostId, host });
  }

  async runSshWithKey(remoteCommand, key, { timeoutMs = 30000, stdinText, onSpawn, hostId = DEFAULT_HOST_ID, host } = {}) {
    if (process.platform !== 'win32') throw new Error('正式環境操作僅支援此 Windows 管理中心。');
    const target = host || this.getHost(hostId);
    const sshPath = this.sshPath();
    await Promise.all([fs.access(sshPath), fs.access(key)]).catch(() => {
      throw new Error('找不到 Windows OpenSSH 或 Production 私鑰，未建立連線。');
    });
    const managedKnownHosts = this.hostRegistry.knownHostsFile(hostId);
    const knownHostsFile = managedKnownHosts ? await this.windowsShortPath(managedKnownHosts) : null;
    const args = [
      '-T', '-i', key,
      '-p', String(target.sshPort),
      '-o', 'IdentitiesOnly=yes',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'BatchMode=yes',
      '-o', `HostKeyAlias=${target.hostKeyAlias}`,
      ...(knownHostsFile ? ['-o', `UserKnownHostsFile=${knownHostsFile}`] : []),
      '-o', 'ConnectTimeout=15',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=2',
      `${target.username}@${target.host}`,
      remoteCommand,
    ];
    return this.run(sshPath, args, { cwd: this.root, timeoutMs, stdinText, onSpawn });
  }

  async runPasswordSshStatus(username, password, action = 'status', backupName, hostId = DEFAULT_HOST_ID, publicKey) {
    if (process.platform !== 'win32') throw new Error('Production 密碼 SSH 操作僅支援此 Windows 管理中心。');
    const host = this.getHost(hostId);
    const script = path.join(__dirname, 'ssh-password-status.ps1');
    await fs.access(script);
    const powershell = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = await this.run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      cwd: __dirname, timeoutMs: action === 'backup' ? 60 * 60 * 1000 : 45000,
      stdinText: JSON.stringify({
        username, password, action, backupName,
        host: host.host, port: host.sshPort, fingerprint: host.fingerprint.slice('SHA256:'.length),
        hostId: host.id, projectRoot: host.projectRoot, backupDirectory: host.backupDirectory,
        stateFile: host.stateFile, publicKey,
      }),
    });
    return result;
  }

  async getSshKeyStatus(hostId = DEFAULT_HOST_ID) {
    this.hostRegistry.get(hostId);
    const privateKey = await this.activeSshKeyPath(hostId);
    let exists = false;
    try {
      await fs.access(privateKey);
      exists = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    let publicKey = null;
    if (exists) publicKey = await this.readSshPublicKey(privateKey);
    return { configured: exists, path: privateKey, publicKey };
  }

  async getSshAgentStatus(hostId = DEFAULT_HOST_ID) {
    if (process.platform !== 'win32') throw new Error('Windows SSH Agent 僅支援此 Windows 管理中心。');
    this.hostRegistry.get(hostId);
    const powershell = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const service = await this.run(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; (Get-Service -Name ssh-agent -ErrorAction Stop).Status.ToString()",
    ], { cwd: this.root, timeoutMs: 15000 });
    if (service.error || service.timedOut || service.exitCode !== 0) {
      throw new Error('無法查詢 Windows OpenSSH ssh-agent 服務；請確認已安裝 Windows OpenSSH Client。');
    }
    const serviceState = String(service.stdout || '').trim();
    if (!['Running', 'Stopped', 'StartPending', 'StopPending'].includes(serviceState)) {
      throw new Error('Windows ssh-agent 回報未知服務狀態；未嘗試變更服務。');
    }
    const keyPath = await this.activeSshKeyPath(hostId);
    let configured = false;
    try {
      await fs.access(keyPath);
      configured = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    let keys = [];
    if (serviceState === 'Running') {
      const identities = await this.run(this.sshAddPath(), ['-l'], { cwd: this.root, timeoutMs: 15000 });
      const output = `${identities.stdout || ''}\n${identities.stderr || ''}`;
      if (identities.error || identities.timedOut ||
          (identities.exitCode !== 0 && !/no identities/i.test(output))) {
        throw new Error('Windows ssh-agent 正在執行，但無法讀取已載入的金鑰清單。');
      }
      keys = [...new Set((output.match(/SHA256:[A-Za-z0-9+/]+/g) || []))];
    }
    let selectedFingerprint = null;
    if (configured) {
      try {
        const publicKey = this.validateSshPublicKey((await fs.readFile(`${keyPath}.pub`, 'utf8')).trim());
        selectedFingerprint = fingerprintOf(Buffer.from(publicKey.split(/\s+/)[1], 'base64'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return {
      serviceState,
      loadedKeyCount: keys.length,
      loadedFingerprints: keys,
      selectedKeyPath: keyPath,
      selectedKeyConfigured: configured,
      selectedKeyLoaded: selectedFingerprint ? keys.includes(selectedFingerprint) : null,
    };
  }

  async startSshAgentAndLoadKey(hostId = DEFAULT_HOST_ID) {
    if (process.platform !== 'win32') throw new Error('Windows SSH Agent 僅支援此 Windows 管理中心。');
    const status = await this.getSshAgentStatus(hostId);
    if (status.serviceState === 'StartPending' || status.serviceState === 'StopPending') {
      throw new Error('Windows SSH Agent 正在變更狀態；請稍後重新檢查後再操作。');
    }
    if (!status.selectedKeyConfigured) throw new Error('所選 Pets 主機尚未設定私鑰；尚未啟動 SSH Agent。');
    if (status.selectedKeyLoaded) {
      return { launched: false, alreadyLoaded: true, keyPath: status.selectedKeyPath };
    }
    const powershell = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const childScript = [
      "$ErrorActionPreference = 'Stop'",
      status.serviceState === 'Running' ? '' : "Set-Service -Name ssh-agent -StartupType Manual; Start-Service -Name ssh-agent",
      `& ${quotePowerShell(this.sshAddPath())} ${quotePowerShell(status.selectedKeyPath)}`,
      'if ($LASTEXITCODE -ne 0) { Write-Host "ssh-add failed. No passphrase was saved."; Read-Host "Press Enter to close"; exit $LASTEXITCODE }',
      'Write-Host "The selected Pets key was added to the Windows SSH Agent."',
      'Read-Host "Press Enter to close this window"',
    ].filter(Boolean).join('; ');
    const encodedChildScript = Buffer.from(childScript, 'utf16le').toString('base64');
    const elevated = status.serviceState !== 'Running';
    const launcherScript = [
      `$arguments = '-NoExit -EncodedCommand ${encodedChildScript}'`,
      `$launch = @{ FilePath = ${quotePowerShell(powershell)}; ArgumentList = $arguments; PassThru = $true }`,
      elevated ? '$launch.Verb = "RunAs"' : '',
      '$window = Start-Process @launch',
      '[Console]::Out.WriteLine("PETS_AGENT_WINDOW_STARTED:" + $window.Id)',
    ].filter(Boolean).join('; ');
    const launcher = await this.run(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', launcherScript,
    ], { cwd: this.root, timeoutMs: 15000 });
    if (launcher.error || launcher.timedOut || launcher.exitCode !== 0 ||
        !/PETS_AGENT_WINDOW_STARTED:\d+/.test(launcher.stdout || '')) {
      throw new Error('無法開啟 SSH Agent 金鑰載入視窗；請確認 UAC 權限或 Windows OpenSSH 狀態。');
    }
    return {
      launched: true,
      alreadyLoaded: false,
      elevated,
      keyPath: status.selectedKeyPath,
    };
  }

  async readSshPublicKey(privateKey) {
    const publicPath = `${privateKey}.pub`;
    try {
      const content = (await fs.readFile(publicPath, 'utf8')).trim();
      return this.validateSshPublicKey(content);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const result = await this.run(this.sshKeygenPath(), ['-y', '-f', privateKey], {
      cwd: this.root, timeoutMs: 15000,
    });
    if (result.error || result.timedOut || result.exitCode !== 0) {
      throw new Error('無法從目前 Windows 私鑰取得公鑰；若私鑰有口令或檔案無效，請先處理後再輪替。');
    }
    return this.validateSshPublicKey(String(result.stdout || '').trim());
  }

  validateSshPublicKey(value) {
    const parts = String(value || '').trim().split(/\s+/);
    if (parts.length < 2 || parts[0] !== 'ssh-ed25519' || !/^[A-Za-z0-9+/]+={0,2}$/.test(parts[1])) {
      throw new Error('SSH 公鑰格式無效；只接受 ED25519 公鑰。');
    }
    const decoded = Buffer.from(parts[1], 'base64');
    if (decoded.length < 32 || decoded.toString('base64').replace(/=+$/, '') !== parts[1].replace(/=+$/, '')) {
      throw new Error('SSH 公鑰資料格式無效。');
    }
    return `ssh-ed25519 ${parts[1]}`;
  }

  async securePrivateKey(privateKey) {
    const systemDirectory = path.join(process.env.WINDIR || 'C:\\Windows', 'System32');
    const identity = await this.run(path.join(systemDirectory, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
      cwd: this.root, timeoutMs: 10000,
    });
    const accountSid = /"?(S-1-(?:\d+-)*\d+)"?\s*$/.exec(String(identity.stdout || '').trim())?.[1];
    if (identity.error || identity.timedOut || identity.exitCode !== 0 ||
        !accountSid) {
      throw new Error('無法確認目前 Windows 帳號；未切換使用新私鑰。');
    }
    const result = await this.run(path.join(systemDirectory, 'icacls.exe'), [
      privateKey, '/inheritance:r', '/grant:r', `*${accountSid}:(F)`,
    ], { cwd: this.root, timeoutMs: 15000 });
    if (result.error || result.timedOut || result.exitCode !== 0) {
      throw new Error('無法限制新私鑰的 Windows 檔案權限；未切換使用此金鑰。');
    }
  }

  async sharedLegacyKeyStillNeeded(hostId, host) {
    for (const profile of this.hostRegistry.list()) {
      if (profile.id === hostId || profile.host !== host.host || profile.username !== host.username) continue;
      try {
        await fs.access(this.sshKeyPath(profile.id));
      } catch (error) {
        if (error.code === 'ENOENT') return true;
        throw error;
      }
    }
    return false;
  }

  async rotateSshKey(hostId, password) {
    if (process.platform !== 'win32') throw new Error('SSH 金鑰管理僅支援此 Windows 管理中心。');
    const host = this.getHost(hostId);
    const keyPath = this.sshKeyPath(hostId);
    const legacyKeyPath = this.legacySshKeyPath();
    const sshDirectory = path.dirname(keyPath);
    await fs.mkdir(sshDirectory, { recursive: true });
    const nextKey = `${keyPath}.next-${randomUUID()}`;
    const nextPublicPath = `${nextKey}.pub`;
    const suffix = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const previousKey = `${keyPath}.retired-${suffix}`;
    const previousPublic = `${previousKey}.pub`;
    let oldPublicKey = null;
    let oldKeyMoved = false;
    let oldPublicMoved = false;
    let newKeyInstalled = false;
    let remoteKeyInstallAttempted = false;
    let rotationCompleted = false;
    try {
      let existingKeyPath;
      try {
        existingKeyPath = await this.activeSshKeyPath(hostId);
        await fs.access(existingKeyPath);
        oldPublicKey = await this.readSshPublicKey(existingKeyPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        existingKeyPath = null;
      }

      const generated = await this.run(this.sshKeygenPath(), [
        '-q', '-t', 'ed25519', '-N', '', '-C', `pets-operations-${hostId}`, '-f', nextKey,
      ], { cwd: this.root, timeoutMs: 30000 });
      if (generated.error || generated.timedOut || generated.exitCode !== 0) {
        throw new Error('Windows 無法產生新的 ED25519 SSH 金鑰；目前金鑰未變更。');
      }
      await this.securePrivateKey(nextKey);
      const newPublicKey = this.validateSshPublicKey((await fs.readFile(nextPublicPath, 'utf8')).trim());
      remoteKeyInstallAttempted = true;
      const installed = await this.runPasswordSshStatus(host.username, password, 'install-key', undefined, hostId, newPublicKey);
      if (installed.error || installed.timedOut || installed.exitCode !== 0) {
        throw new Error('Ubuntu 未確認安裝新公鑰；目前 Windows 私鑰未變更。請確認 SSH、密碼登入與主機指紋。');
      }

      const verified = await this.runSshWithKey('printf PETS_SSH_KEY_AUTH_OK', nextKey, {
        hostId,
        host,
        timeoutMs: 20000,
      });
      if (verified.error || verified.timedOut || verified.exitCode !== 0 ||
          String(verified.stdout || '').trim() !== 'PETS_SSH_KEY_AUTH_OK') {
        throw new Error('新公鑰已送出，但新私鑰登入測試未通過；舊私鑰仍維持使用。');
      }

      if (existingKeyPath === keyPath && existingKeyPath !== legacyKeyPath) {
        try {
          await fs.rename(keyPath, previousKey);
          oldKeyMoved = true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        try {
          await fs.rename(`${keyPath}.pub`, previousPublic);
          oldPublicMoved = true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      try {
        await fs.rename(nextKey, keyPath);
        newKeyInstalled = true;
        await fs.rename(nextPublicPath, `${keyPath}.pub`);
        rotationCompleted = true;
      } catch (error) {
        if (newKeyInstalled) await fs.rename(keyPath, nextKey);
        if (oldKeyMoved) await fs.rename(previousKey, keyPath);
        if (oldPublicMoved) await fs.rename(previousPublic, `${keyPath}.pub`);
        throw error;
      }

      let oldKeyRevoked = !oldPublicKey;
      const preserveSharedKey = existingKeyPath === legacyKeyPath &&
        await this.sharedLegacyKeyStillNeeded(hostId, host);
      let revocationError = null;
      if (oldPublicKey && !preserveSharedKey) {
        try {
          const revoked = await this.runPasswordSshStatus(
            host.username, password, 'remove-key', undefined, hostId, oldPublicKey,
          );
          oldKeyRevoked = !revoked.error && !revoked.timedOut && revoked.exitCode === 0;
        } catch (error) {
          revocationError = error;
        }
      }
      let warning = null;
      if (oldKeyRevoked) {
        const cleanupFailures = [];
        for (const [shouldRemove, file] of [[oldKeyMoved, previousKey], [oldPublicMoved, previousPublic]]) {
          if (!shouldRemove) continue;
          try { await fs.unlink(file); }
          catch (error) {
            if (error.code !== 'ENOENT') cleanupFailures.push(file);
          }
        }
        if (cleanupFailures.length > 0) {
          warning = `新私鑰已啟用且舊公鑰已撤銷，但 Windows 無法清理舊私鑰備份：${cleanupFailures.join('、')}`;
        }
      } else if (preserveSharedKey) {
        warning = '新私鑰已啟用；因其他相同 IP／帳號設定仍沿用舊金鑰，暫時保留 Ubuntu 上的舊公鑰。輪替那些設定後，系統會再撤銷舊公鑰。';
      } else {
        warning = '新私鑰已啟用，但 Ubuntu 上的舊公鑰未能確認移除；舊私鑰備份留在 Windows，請勿刪除，待確認後再撤銷舊公鑰。';
        if (revocationError) warning += ` 撤銷錯誤：${revocationError.message}`;
      }
      return {
        configured: true,
        path: keyPath,
        publicKey: newPublicKey,
        oldKeyRevoked,
        warning,
      };
    } catch (error) {
      if (remoteKeyInstallAttempted && !rotationCompleted) {
        const cleanup = await this.runPasswordSshStatus(
          host.username, password, 'remove-key', undefined, hostId,
          (await fs.readFile(nextPublicPath, 'utf8')).trim(),
        );
        if (cleanup.error || cleanup.timedOut || cleanup.exitCode !== 0) {
          throw new Error(`${error.message} 新公鑰可能仍留在 Ubuntu 的 authorized_keys，請於主機端檢查。`);
        }
      }
      throw error;
    } finally {
      if (!rotationCompleted) {
        for (const file of [nextKey, nextPublicPath]) {
          try { await fs.unlink(file); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      }
    }
  }

  async getProductionStatus(credentials, hostId = DEFAULT_HOST_ID) {
    let result;
    try {
      if (!credentials || typeof credentials.username !== 'string' || typeof credentials.password !== 'string') {
        throw new Error('請輸入 Production 帳號與密碼。');
      }
      result = await this.runPasswordSshStatus(credentials.username, credentials.password, 'status', undefined, hostId);
    } catch (error) {
      return { available: false, reason: safeText(error.message || 'Production 狀態查詢未能啟動。') };
    }
    if (result.timedOut) return { available: false, reason: 'Production 狀態查詢逾時；狀態未確認。' };
    if (result.error) return { available: false, reason: 'Production 狀態查詢程序無法啟動。' };
    if (result.exitCode === 44) return { available: false, reason: 'Production 尚無可讀的部署狀態檔。' };
    if (result.exitCode !== 0) {
      const category = String(result.stderr || '').match(/(?:^|\r?\n)PROD_SSH_ERROR=([A-Z_]+)(?:\r?\n|$)/)?.[1];
      const stage = String(result.stderr || '').match(/(?:^|\r?\n)PROD_SSH_STAGE=([A-Z_]+)(?:\r?\n|$)/)?.[1];
      const exceptionMatch = String(result.stderr || '').match(/(?:^|\r?\n)PROD_SSH_EXCEPTION_CHAIN=([A-Za-z0-9_.+`|]+)(?:\r?\n|$)/);
      const exceptionChain = exceptionMatch && exceptionMatch[1].split('|').every((type) => /^[A-Za-z_][A-Za-z0-9_.+`]{0,127}$/.test(type))
        ? exceptionMatch[1].split('|').join(' → ')
        : null;
      const hostKeyEvent = String(result.stderr || '').match(/(?:^|\r?\n)PROD_SSH_HOSTKEY_EVENT=(True|False)(?:\r?\n|$)/i)?.[1];
      const missingAssembly = String(result.stderr || '').match(/(?:^|\r?\n)PROD_SSH_MISSING_ASSEMBLY=([A-Za-z0-9_.-]{1,128})(?:\r?\n|$)/)?.[1];
      const reasons = {
        INVALID_CREDENTIAL_INPUT: '帳號或密碼格式無效；未建立連線。',
        DEPENDENCY_ERROR: '本機 SSH 元件載入失敗；請確認管理中心的 SSH.NET 相依檔案完整。',
        DEPENDENCY_FILE_MISSING: '本機缺少 SSH.NET 相依 DLL；請先修復管理中心的本機相依套件。',
        DEPENDENCY_RESOLVER_FAILED: '本機 SSH.NET 相依組件解析器初始化失敗；請重新啟動管理中心，若仍發生請提供此診斷結果。',
        DEPENDENCY_LOAD_FAILED: '本機 SSH.NET DLL 存在，但 Windows PowerShell 無法載入其中一個組件；可能是檔案損毀、存取權限或 .NET Framework 載入衝突。',
        SSH_TYPE_MISSING: 'SSH.NET 組件已載入，但缺少必要 SSH 類型；本機套件版本或檔案可能不完整。',
        AUTHENTICATION_SETUP_FAILED: '本機無法建立 SSH 密碼認證物件；尚未連線伺服器。',
        CONNECT_DEPENDENCY_MISSING: 'SSH 連線時發現缺少執行階段組件；請回報下方組件名稱，以便修正本機相依設定。',
        HOST_KEY_MISMATCH: '伺服器主機指紋與固定值不符；為保護連線已拒絕。請透過可信管道向伺服器管理者核對指紋。',
        KEY_EXCHANGE_FAILED: '用戶端與伺服器沒有相容的 SSH 金鑰交換演算法；請伺服器管理者核對演算法設定，使用雙方支援且安全的組合。',
        SSH_HANDSHAKE_FAILED: '已進入 SSH 交握階段，但伺服器未完成 SSH 工作階段協商；請管理者查看伺服器 SSH 紀錄及演算法設定。',
        SSH_CONNECT_FAILED: 'SSH 連線階段失敗；請管理者查看伺服器 SSH 紀錄。',
        AUTHENTICATION_REJECTED: '伺服器拒絕密碼認證；可能是帳密錯誤、帳號政策或伺服器停用密碼登入，需由伺服器管理者查認證紀錄。',
        TIMEOUT: '連線逾時；請確認網路/VPN、防火牆及伺服器 SSH 連接埠。',
        CONNECTION_REFUSED: '伺服器拒絕 SSH 連線；請確認 SSH 服務正在執行且連接埠 22 可用。',
        CONNECTION_RESET: 'SSH 連線在完成前被伺服器或網路中斷；請管理者查看 SSH 服務紀錄，並確認防火牆或網路設備沒有重置連線。',
        HOST_RESOLUTION_FAILED: '無法解析 SSH 伺服器位址；請確認管理中心設定的固定主機位址及網路。',
        SOCKET_FAILURE: 'SSH 網路連線失敗；請確認網路、防火牆及伺服器 SSH 服務，並查看伺服器連線紀錄。',
        NETWORK_UNREACHABLE: '目前網路無法到達伺服器；請確認網路、VPN 或防火牆。',
        REMOTE_COMMAND_FAILED: 'SSH 已連線，但讀取部署狀態命令失敗；請確認遠端狀態檔及讀取權限。',
        CONNECTION_FAILED: 'SSH 連線失敗，原因無法安全分類；請查看伺服器 SSH 認證紀錄。',
      };
      let reason = reasons[category] || 'Production 唯讀查詢失敗；原因未能分類，狀態未確認。';
      if (category === 'SSH_CONNECT_FAILED' || category === 'SSH_HANDSHAKE_FAILED' || category === 'CONNECT_DEPENDENCY_MISSING') {
        const diagnostics = [];
        if (stage) diagnostics.push(`階段 ${stage}`);
        if (hostKeyEvent) diagnostics.push(`主機指紋事件 ${hostKeyEvent === 'True' ? '已觸發' : '未觸發'}`);
        if (missingAssembly) diagnostics.push(`缺少組件 ${missingAssembly}`);
        if (exceptionChain) diagnostics.push(`例外類型 ${exceptionChain}`);
        if (diagnostics.length) reason += `（診斷：${diagnostics.join('；')}）`;
      }
      return { available: false, reason };
    }
    try {
      const outputLines = String(result.stdout || '').split(/\r?\n/).filter(Boolean);
      const liveCommitLines = outputLines.filter((line) => /^PETS_LIVE_COMMIT=[a-f0-9]{40}$/i.test(line));
      if (liveCommitLines.length !== 1) {
        return { available: false, reason: 'Production 未回報唯一有效的目前程式 SHA；狀態無法確認。' };
      }
      const stateText = outputLines.filter((line) => !line.startsWith('PETS_LIVE_COMMIT=')).join('\n');
      const state = parseDeploymentState(stateText);
      const liveCommit = liveCommitLines[0].slice('PETS_LIVE_COMMIT='.length).toLowerCase();
      return { available: true, ...state, liveCommit };
    } catch (error) {
      return { available: false, reason: safeText(error.message) };
    }
  }

  async listBackups(hostId = DEFAULT_HOST_ID) {
    const host = this.getHost(hostId);
    const command = [
      `cd -- ${quotePosix(host.projectRoot)} || exit 90`,
      "database='psop_one'",
      'if [ -r .env ]; then configured_database=$(sed -n \'s/^DB_NAME=//p\' .env | tail -n 1 | tr -d \'"\\r\'); if [ -n "$configured_database" ]; then database="$configured_database"; fi; fi',
      'if [[ ! "$database" =~ ^[A-Za-z0-9_-]{1,64}$ ]]; then exit 91; fi',
      'printf "DATABASE=%s\\n" "$database"',
      `if [ -d ${quotePosix(host.backupDirectory)} ]; then find -- ${quotePosix(host.backupDirectory)} -mindepth 1 -maxdepth 1 -type f -name 'pets_backup_????????_??????.tar.gz' -printf '%f\\n' | sort -r; fi`,
    ].join('\n');
    const result = await this.runSsh(command, { hostId });
    if (result.timedOut) throw new Error('Production 備份清單查詢逾時。');
    if (result.error || result.exitCode !== 0) {
      const category = String(result.stderr || '').match(/(?:^|\r?\n)PROD_SSH_ERROR=([A-Z_]+)(?:\r?\n|$)/)?.[1];
      const reasons = {
        AUTHENTICATION_REJECTED: 'SSH 伺服器拒絕帳號或密碼，請確認帳密及伺服器密碼登入設定。',
        HOST_KEY_MISMATCH: '伺服器主機指紋與已固定指紋不符，為保護連線已停止。',
        TIMEOUT: '連線逾時，請確認網路及伺服器 SSH 服務。',
        DEPENDENCY_FILE_MISSING: '本機 SSH 元件不完整，無法查詢備份。',
        DEPENDENCY_LOAD_FAILED: '本機 SSH 元件載入失敗，無法查詢備份。',
        REMOTE_COMMAND_FAILED: '已連線，但伺服器未能回傳有效的備份清單。',
      };
      throw new Error(reasons[category] || 'Production 備份清單查詢失敗；請確認 SSH 連線及帳號權限。');
    }
    const lines = result.stdout.split(/\r?\n/).filter(Boolean);
    const databases = lines.filter((line) => /^DATABASE=[A-Za-z0-9_-]{1,64}$/.test(line));
    if (databases.length !== 1) throw new Error('Production 未回傳有效的目標資料庫資訊。');
    const names = lines.filter((line) => !line.startsWith('DATABASE='));
    if (names.some((name) => !SAFE_BACKUP_NAME.test(name))) throw new Error('Production 備份清單包含無效檔名，已停止提供還原選項。');
    return { database: databases[0].slice('DATABASE='.length), backups: names };
  }

  async downloadBackupArtifact(hostId, backupName) {
    if (!SAFE_BACKUP_NAME.test(String(backupName || ''))) throw new Error('Production 備份檔名無效。');
    const host = this.getHost(hostId);
    const key = await this.activeSshKeyPath(host.id);
    const sshPath = this.sshPath();
    const scpPath = path.join(path.dirname(sshPath), 'scp.exe');
    await Promise.all([fs.access(scpPath), fs.access(key)]).catch(() => {
      throw new Error('找不到 Windows OpenSSH SCP 或 Production 私鑰，未建立連線。');
    });
    const managedKnownHosts = this.hostRegistry.knownHostsFile(host.id);
    const knownHostsFile = managedKnownHosts ? await this.windowsShortPath(managedKnownHosts) : null;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pets-backup-download-'));
    const destination = path.join(directory, backupName);
    const remotePath = `${host.username}@${host.host}:${host.backupDirectory}/${backupName}`;
    const args = [
      '-B', '-P', String(host.sshPort), '-i', key,
      '-o', 'IdentitiesOnly=yes',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'BatchMode=yes',
      '-o', `HostKeyAlias=${host.hostKeyAlias}`,
      ...(knownHostsFile ? ['-o', `UserKnownHostsFile=${knownHostsFile}`] : []),
      '-o', 'ConnectTimeout=15',
      remotePath, destination,
    ];
    try {
      const result = await this.run(scpPath, args, { cwd: this.root, timeoutMs: 60 * 60 * 1000 });
      if (result.error || result.timedOut || result.exitCode !== 0) {
        throw new Error(result.timedOut
          ? 'Production 備份下載逾時；請確認本機下載資料夾後再操作。'
          : 'Production 備份下載失敗；請確認 SSH 私鑰、主機指紋與備份檔案權限。');
      }
      const stat = await fs.lstat(destination);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) {
        throw new Error('下載的 Production 備份不是有效的一般檔案。');
      }
      return { directory, path: destination, name: backupName, size: stat.size };
    } catch (error) {
      await fs.rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async verifyBackupArtifactWithKey(backupName, hostId = DEFAULT_HOST_ID) {
    if (!SAFE_BACKUP_NAME.test(String(backupName || ''))) throw new Error('Production 備份檔名無效。');
    const host = this.getHost(hostId);
    const archive = `${host.backupDirectory}/${backupName}`;
    const checksum = `${archive}.sha256`;
    const command = [
      `test -f ${quotePosix(archive)} && test ! -L ${quotePosix(archive)}`,
      `test -f ${quotePosix(checksum)} && test ! -L ${quotePosix(checksum)}`,
      `cd -- ${quotePosix(host.backupDirectory)} && sha256sum --check --status ${quotePosix(`${backupName}.sha256`)}`,
    ].join(' && ');
    const result = await this.runSsh(command, { hostId: host.id, timeoutMs: 120000 });
    if (result.error || result.timedOut || result.exitCode !== 0) {
      throw new Error('備份檔或 checksum 驗證失敗；請重新整理備份清單。');
    }
    return { backupName, verified: true };
  }

  async newOperation(kind) {
    if (this.activeMutationId || this.gitMutation) throw new Error('目前已有其他操作執行中，請等待它完成。');
    const operation = {
      id: randomUUID(), kind, status: 'running', stage: '準備中',
      createdAt: this.now(), updatedAt: this.now(),
      summary: null, output: [], error: null, result: null,
      sideEffectStarted: false,
    };
    this.operations.set(operation.id, operation);
    this.activeMutationId = operation.id;
    this.pruneOperations();
    return operation;
  }

  pruneOperations() {
    if (this.operations.size <= 40) return;
    for (const [id, operation] of this.operations) {
      if (id !== this.activeMutationId && operation.status !== 'running') {
        this.operations.delete(id);
        if (this.operations.size <= 30) break;
      }
    }
  }

  async startOperation(kind, payload = {}) {
    if (this.gitMutation) throw new Error('目前已有本機版本操作執行中，請等待它完成。');
    if (!MUTATING_ACTIONS.has(kind)) throw new Error('不支援的管理操作。');
    this.getHost(payload.hostId || DEFAULT_HOST_ID);
    if (kind === 'bootstrap') {
      const host = this.getHost(payload.hostId || DEFAULT_HOST_ID);
      if (!['pets', 'pets-2'].includes(host.id)) {
        throw new Error('首次建置僅支援 PETS 或 PETS 2.0 主機設定；未對其他目標執行。');
      }
      if (payload.confirmation !== 'BOOTSTRAP' ||
          typeof payload.sudoPassword !== 'string' || payload.sudoPassword.length < 1 ||
          payload.sudoPassword.length > 1024 || /[\r\n\0]/.test(payload.sudoPassword) ||
          typeof payload.ownerUsername !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(payload.ownerUsername) ||
          typeof payload.ownerPassword !== 'string' || payload.ownerPassword.length < 16 ||
          payload.ownerPassword.length > 1024 || /[\x00-\x1f\x7f]/.test(payload.ownerPassword) ||
          payload.runtimeConfirmed !== true || payload.githubReadConfirmed !== true) {
        throw new Error('首次建置資料無效；需完成版本相容與 GitHub 讀取方式確認，並提供有效的管理者帳密。');
      }
    }
    if (kind === 'service-control' &&
        (!['start', 'restart', 'stop'].includes(payload.action))) {
      throw new Error('Pets 服務操作無效；未執行操作。');
    }
    if (kind === 'restore' && !SAFE_BACKUP_NAME.test(String(payload.backupName || ''))) {
      throw new Error('備份檔名無效；未執行還原。');
    }
    const operation = await this.newOperation(kind);
    operation.promise = this.performOperation(operation, payload)
      .catch((error) => {
        operation.error = safeText(error.message || '操作失敗。');
        operation.status = error.operationStatus || (operation.sideEffectStarted ? 'unconfirmed' : 'failed');
        operation.stage = operation.status === 'unconfirmed' ? '遠端結果未確認' : '操作未完成';
      })
      .finally(() => {
        if (payload.credentials) payload.credentials.password = '';
        if (typeof payload.sudoPassword === 'string') payload.sudoPassword = '';
        if (typeof payload.ownerPassword === 'string') payload.ownerPassword = '';
        operation.updatedAt = this.now();
        if (this.activeMutationId === operation.id) this.activeMutationId = null;
      });
    return this.publicOperation(operation);
  }

  async performOperation(operation, payload) {
    if (operation.kind === 'backup') await this.performBackup(operation, payload);
    else if (operation.kind === 'bootstrap') await this.performBootstrap(operation, payload);
    else if (operation.kind === 'restore') await this.performRestore(operation, payload);
    else if (operation.kind === 'service-control') await this.performServiceControl(operation, payload);
    else await this.performDeployment(operation, payload);
  }

  async performServiceControl(operation, payload) {
    const host = this.getHost(payload.hostId || DEFAULT_HOST_ID);
    const action = payload.action;
    if (!['start', 'restart', 'stop'].includes(action)) throw new Error('Pets 服務操作無效。');
    const services = action === 'stop' ? [...MANAGED_PETS_SERVICES].reverse() : MANAGED_PETS_SERVICES;
    const completed = [];
    for (const service of services) {
      operation.stage = `${action === 'start' ? '啟動' : action === 'stop' ? '停止' : '重新啟動'} ${service}`;
      const result = await this.runSsh(`sudo -n /usr/bin/systemctl ${action} ${quotePosix(service)}`, {
        hostId: host.id, timeoutMs: 90000,
        onSpawn: () => { operation.sideEffectStarted = true; },
      });
      for (const line of `${result.stdout}\n${result.stderr}`.split(/\r?\n/).filter(Boolean)) this.addOutput(operation, line);
      if (result.error || result.timedOut) {
        throw new Error(`${service} ${action} 命令中斷或逾時；請重新查詢服務狀態，不要直接重試。`);
      }
      if (result.exitCode !== 0) {
        const error = new Error(`${service} ${action} 失敗；已完成：${completed.join('、') || '無'}。請查閱服務狀態與日誌。`);
        error.operationStatus = completed.length ? 'unconfirmed' : 'failed';
        throw error;
      }
      completed.push(service);
    }
    operation.status = 'succeeded';
    operation.stage = `Pets Backend／Frontend 已${action === 'start' ? '啟動' : action === 'stop' ? '停止' : '重新啟動'}`;
    operation.summary = `Pets Backend／Frontend 已${action === 'start' ? '啟動' : action === 'stop' ? '停止' : '重新啟動'}。`;
  }

  async performBootstrap(operation, payload) {
    const host = this.getHost(payload.hostId || DEFAULT_HOST_ID);
    if (!['pets', 'pets-2'].includes(host.id)) {
      throw new Error('首次建置僅支援 PETS 或 PETS 2.0 主機設定；未對其他目標執行。');
    }
    const scriptPath = path.join(this.root, 'deploy', 'bootstrap-ubuntu.sh');
    const script = await fs.readFile(scriptPath, 'utf8').then((contents) => contents.replace(/\r\n?/g, '\n')).catch(() => {
      throw new Error('找不到 Ubuntu 首次建置腳本；未連線主機。');
    });
    const ownerPasswordBase64 = Buffer.from(payload.ownerPassword, 'utf8').toString('base64');
    const scriptInput = [
      `export PETS_BOOTSTRAP_USER=${quotePosix(host.username)}`,
      `export PETS_BOOTSTRAP_HOST_ID=${quotePosix(host.id)}`,
      `export PETS_PROJECT_ROOT=${quotePosix(host.projectRoot)}`,
      `export PETS_BACKUP_DIR=${quotePosix(host.backupDirectory)}`,
      `export PETS_STATE_DIR=${quotePosix(path.posix.dirname(host.stateFile))}`,
      `export PETS_PUBLIC_PORT=${quotePosix(String(host.publicPort))}`,
      `export PETS_BACKEND_PORT=${quotePosix(String(host.backendPort))}`,
      `export PETS_FRONTEND_PORT=${quotePosix(String(host.frontendPort))}`,
      `export PETS_ALLOWED_ORIGINS=${quotePosix(host.allowedOrigins.join(','))}`,
      `export PETS_BOOTSTRAP_OWNER_USERNAME=${quotePosix(payload.ownerUsername)}`,
      `export PETS_BOOTSTRAP_OWNER_PASSWORD_B64=${quotePosix(ownerPasswordBase64)}`,
      script,
    ].join('\n');
    operation.stage = '以已核對的 SSH 主機身分執行 Ubuntu 初始化';
    this.addOutput(operation, `目標：${host.name}（${host.username}@${host.host}）。安裝過程不會套用到 MVP 主機。`);
    const result = await this.runSsh("sudo -k -S -p '' bash -s", {
      hostId: host.id,
      timeoutMs: 3 * 60 * 60 * 1000,
      stdinText: `${payload.sudoPassword}\n${scriptInput}`,
      onSpawn: () => { operation.sideEffectStarted = true; },
    });
    for (const line of `${result.stdout}\n${result.stderr}`.split(/\r?\n/).filter(Boolean)) {
      this.addOutput(operation, line);
      const progress = /^\[bootstrap(?: SUCCESS)?\](.*)$/.exec(line);
      if (progress) operation.stage = `首次建置：${safeText(progress[1]).trim()}`;
    }
    if (result.timedOut || result.error) {
      throw new Error('Ubuntu 初始化連線中斷或逾時；主機可能已部分變更。請先查詢主機與服務狀態，不要直接重試。');
    }
    if (result.exitCode !== 0 || !/^\[bootstrap SUCCESS\]/m.test(result.stdout)) {
      const error = new Error('Ubuntu 首次建置未回報成功；請依操作摘要檢查主機後再決定下一步。');
      error.operationStatus = 'failed';
      throw error;
    }
    operation.status = 'succeeded';
    operation.stage = 'Ubuntu 首次建置與部署技術檢查完成';
    operation.result = { hostId: host.id, siteUrl: host.siteUrl, technicalChecksPassed: true };
    operation.summary = `${host.name} 首次建置完成；部署技術檢查通過。請人工驗收網站後，再執行既有部署確認。`;
  }

  async performBackup(operation, payload) {
    operation.stage = '連線並執行備份腳本';
    this.addOutput(operation, '正在連線並準備執行 Production 備份；請保持管理中心視窗開啟。');
    const host = this.getHost(payload.hostId || DEFAULT_HOST_ID);
    const result = await this.runSsh(
      `cd -- ${quotePosix(host.projectRoot)} && BACKUP_DIR=${quotePosix(host.backupDirectory)} exec bash ${quotePosix(`${host.projectRoot}/deploy/backup.sh`)}`,
      {
        hostId: host.id,
        timeoutMs: 60 * 60 * 1000,
        onSpawn: () => { operation.sideEffectStarted = true; },
      },
    );
    for (const line of `${result.stdout}\n${result.stderr}`.split(/\r?\n/).filter(Boolean)) this.addOutput(operation, line);
    if (result.timedOut || result.error) {
      if (operation.sideEffectStarted) throw new Error('備份命令中斷或逾時；遠端結果未確認，請先查詢備份清單再決定是否重試。');
      const error = new Error('SSH 連線未完成，備份命令尚未送出；請確認私鑰與主機指紋設定。');
      error.operationStatus = 'failed';
      throw error;
    }
    if (result.exitCode !== 0) {
      const error = new Error('備份腳本回報失敗；請查看操作摘要並確認遠端備份清單。');
      error.operationStatus = 'failed';
      throw error;
    }
    const markers = result.stdout.split(/\r?\n/).filter((line) => line.startsWith('BACKUP_FILE='));
    if (markers.length !== 1) throw new Error('備份腳本沒有唯一回報備份檔；結果未確認。');
    const backupPath = markers[0].slice('BACKUP_FILE='.length);
    const prefix = host.backupDirectory + '/';
    const name = backupPath.startsWith(prefix) ? backupPath.slice(prefix.length) : '';
    if (!SAFE_BACKUP_NAME.test(name)) throw new Error('備份檔路徑或檔名不符合允許格式；結果未確認。');
    operation.stage = '驗證備份檔與 checksum';
    await this.verifyBackupArtifactWithKey(name, host.id);
    operation.status = 'succeeded';
    operation.stage = '備份與 checksum 驗證成功';
    operation.result = { backupName: name, verified: true };
    operation.summary = `備份完成：${name}；checksum 驗證成功。`;
  }

  async performRestore(operation, payload) {
    const host = this.getHost(payload.hostId || DEFAULT_HOST_ID);
    const name = String(payload.backupName || '');
    if (!SAFE_BACKUP_NAME.test(name)) throw new Error('所選備份檔名無效。');
    operation.stage = '再次確認所選備份仍存在';
    const exactPath = host.backupDirectory + '/' + name;
    const check = await this.runSsh(`test -f ${quotePosix(exactPath)} && test ! -L ${quotePosix(exactPath)}`, { timeoutMs: 30000, hostId: host.id });
    if (check.error || check.timedOut || check.exitCode !== 0) throw new Error('所選 Production 備份不存在或無法確認；未送出還原命令。');
    const currentServices = await this.getServiceStatus(host.id);
    const previouslyActive = currentServices.services
      .filter((service) => MANAGED_PETS_SERVICES.includes(service.name) && service.status === 'active')
      .map((service) => service.name);
    let restoreError = null;
    operation.stage = '暫停 Pets Backend／Frontend';
    try {
      for (const service of [...MANAGED_PETS_SERVICES].reverse()) {
        const stop = await this.runSsh(`sudo -n /usr/bin/systemctl stop ${quotePosix(service)}`, {
          hostId: host.id,
          timeoutMs: 90000,
          onSpawn: () => { operation.sideEffectStarted = true; },
        });
        if (stop.error || stop.timedOut || stop.exitCode !== 0) {
          throw new Error(`${service} 無法停止，已取消還原；請重新查詢服務狀態。`);
        }
      }
      operation.stage = '還原 Production 資料與檔案';
      this.addOutput(operation, `正在還原備份 ${name}；操作完成後會恢復原本運作中的 Pets 應用服務。`);
      const restoreScript = host.projectRoot + '/deploy/restore.sh';
      const result = await this.runSsh(
        `cd -- ${quotePosix(host.projectRoot)} && exec bash ${quotePosix(restoreScript)} ${quotePosix(exactPath)}`,
        {
          timeoutMs: 60 * 60 * 1000,
          hostId: host.id,
          stdinText: 'RESTORE\n',
          onSpawn: () => { operation.sideEffectStarted = true; },
        },
      );
      for (const line of `${result.stdout}\n${result.stderr}`.split(/\r?\n/).filter(Boolean)) this.addOutput(operation, line);
      if (result.timedOut || result.error) throw new Error('還原命令中斷或逾時；遠端結果未確認。請先查詢資料與服務狀態，不要直接重試。');
      if (result.exitCode !== 0) {
        const error = new Error('還原腳本回報失敗；請查看操作摘要及 Production 狀態。');
        error.operationStatus = 'failed';
        throw error;
      }
      if (!/^\[restore\.sh SUCCESS\] Database, \d+ Contract PDF file\(s\), and \d+ uploaded media file\(s\) restored and verified\.$/m.test(result.stdout)) {
        throw new Error('還原腳本未回報有效成功標記；請先確認 Production 狀態。');
      }
    } catch (error) {
      restoreError = error;
    }

    const startErrors = [];
    for (const service of MANAGED_PETS_SERVICES) {
      if (!previouslyActive.includes(service)) continue;
      let start;
      try {
        start = await this.runSsh(`sudo -n /usr/bin/systemctl start ${quotePosix(service)}`, {
          hostId: host.id,
          timeoutMs: 90000,
          onSpawn: () => { operation.sideEffectStarted = true; },
        });
      } catch (error) {
        startErrors.push(`${service} (${safeText(error.message || 'SSH 連線失敗')})`);
        continue;
      }
      if (start.error || start.timedOut || start.exitCode !== 0) startErrors.push(service);
    }
    if (restoreError) {
      if (startErrors.length) restoreError.message += ` 原本運作中的服務未能全部恢復：${startErrors.join('、')}。`;
      throw restoreError;
    }
    if (startErrors.length) throw new Error(`資料還原成功，但應用服務未能全部恢復：${startErrors.join('、')}。請立即查詢服務狀態。`);
    operation.status = 'succeeded';
    operation.stage = '還原資料與驗證完成';
    operation.result = { backupName: name, verified: true };
    operation.summary = `還原完成：${name}；資料庫、合約 PDF 與媒體檔已驗證。`;
  }

  async checkSiteAvailability(siteUrl) {
    let url;
    try { url = new URL(siteUrl); }
    catch { throw new Error('Pets 網站網址無效；未完成自動網站檢查。'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Pets 網站網址不符合允許格式；未完成自動網站檢查。');
    }
    let response;
    try {
      response = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(20000) });
    } catch {
      throw new Error(`無法連線 Pets 網站 ${url.origin}；部署保留為未驗收狀態。`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Pets 網站回應 HTTP ${response.status}；部署保留為未驗收狀態。`);
    }
    await response.body?.cancel();
    return { status: response.status, url: url.origin };
  }

  async resolveDeploymentPrompt(operation, child, prompt, host) {
    if (!prompt || !['push-authorization', 'unverified-recovery', 'deploy-freeze', 'browser-acceptance', 'remote-confirmation'].includes(prompt.type)) {
      throw new Error('部署入口回報未知步驟；已停止自動繼續。');
    }
    const expectedCommit = operation.result?.expectedCommit;
    if (prompt.type === 'push-authorization') {
      throw new Error('部署入口要求推送版本，但一鍵部署只接受已同步至 GitHub 的 Pets 標籤；請先同步版本。');
    }
    if (prompt.type === 'unverified-recovery') {
      throw new Error('Production 有尚未驗收的前次部署；需先查明狀態並完成復原，未自動覆蓋。');
    }
    let value;
    if (prompt.type === 'deploy-freeze') {
      if (!expectedCommit || prompt.expectedCommit?.toLowerCase() !== expectedCommit.toLowerCase()) {
        throw new Error('部署入口的 SHA 與所選 Pets 版本不一致；未自動繼續。');
      }
      const current = await this.getLocalStatus();
      if (!current.clean || current.branch !== 'master' ||
          current.head !== expectedCommit || current.githubMaster !== expectedCommit) {
        throw new Error('部署前 master 已不再與所選 Pets 版本同步；未啟動部署。');
      }
      value = `DEPLOY ${expectedCommit} FREEZE`;
      operation.sideEffectStarted = true;
    } else if (prompt.type === 'browser-acceptance') {
      if (!operation.output.some((line) => line.includes('All Technical Health Checks PASSED'))) {
        throw new Error('Pets 部署技術檢查未通過；不會自動標記驗收成功。');
      }
      const site = await this.checkSiteAvailability(host.siteUrl);
      operation.result = { ...operation.result, site };
      this.addOutput(operation, `Pets 網站自動檢查通過：HTTP ${site.status}。`);
      value = 'PASS';
    } else {
      if (!operation.result?.site) throw new Error('尚未通過 Pets 網站自動檢查；不會提交驗收狀態。');
      value = 'CONFIRM';
    }
    operation.stage = prompt.type === 'browser-acceptance'
      ? 'Pets 網站自動檢查通過，正在確認部署狀態'
      : prompt.type === 'remote-confirmation'
        ? '正在完成 Pets Production 部署狀態更新'
        : 'Pets 版本與 GitHub master 已核對，正在部署';
    operation.updatedAt = this.now();
    this.addOutput(operation, `已完成自動步驟：${prompt.type}。`);
    child.stdin.write(value + '\n');
  }

  async performDeployment(operation, payload = {}) {
    const host = this.getHost(payload.hostId || DEFAULT_HOST_ID);
    const status = await this.getLocalStatus();
    if (status.branch !== 'master') throw new Error(`目前分支為「${status.branch}」，部署只允許 master。`);
    if (!status.clean) throw new Error(`工作樹有 ${status.changedCount} 項未提交或未追蹤變更；既有部署安全檢查會阻擋部署。`);
    if (payload.releaseTag !== undefined) {
      if (typeof payload.releaseTag !== 'string' || !RELEASE_TAG.test(payload.releaseTag)) {
        throw new Error('部署版本標籤格式無效；未啟動部署。');
      }
      const release = (await this.getReleaseTags()).find((item) => item.tag === payload.releaseTag);
      if (!release || release.commit !== status.head || status.githubMaster !== status.head) {
        throw new Error('Pets 既有部署只接受與 GitHub master 相同的已發布版本；請先同步 master 並重新整理版本。');
      }
    }
    operation.result = { expectedCommit: status.head };
    operation.stage = '啟動既有 Production 部署入口';
    const powershell = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = path.join(this.root, 'deploy-production.ps1');
    try {
      await fs.access(script);
    } catch {
      throw new Error('找不到部署入口 deploy-production.ps1；未啟動部署或連線 Production。');
    }
    const parsed = { prompt: null, result: null };
    const knownHostsFile = await this.windowsShortPath(
      this.hostRegistry.knownHostsFile(host.id) || path.join(os.homedir(), '.ssh', 'known_hosts'),
    );
    const processHandle = createChild(powershell, [
      '-NoProfile', '-File', script, '-ExpectedCommit', status.head, '-WebControl',
      '-SshTarget', `${host.username}@${host.host}`,
      '-SshPort', String(host.sshPort),
      '-SshKeyPath', await this.activeSshKeyPath(host.id),
      '-ProductionRoot', host.projectRoot, '-StateFile', host.stateFile,
      '-BackupDirectory', host.backupDirectory, '-SiteUrl', host.siteUrl,
      '-PublicPort', String(host.publicPort),
      '-BackendPort', String(host.backendPort),
      '-FrontendPort', String(host.frontendPort),
      '-AllowedOrigins', host.allowedOrigins.join(','),
      '-HostKeyAlias', host.hostKeyAlias,
      '-KnownHostsFile', knownHostsFile,
    ], {
      cwd: this.root,
      timeoutMs: 3 * 60 * 60 * 1000,
      spawnImpl: this.spawnImpl,
      onLine: (stream, rawLine) => {
        const line = String(rawLine);
        if (stream === 'stdout' && line.startsWith('OPS_PROMPT:')) {
          try { parsed.prompt = JSON.parse(line.slice('OPS_PROMPT:'.length)); }
          catch { parsed.prompt = { type: 'invalid' }; }
          const currentPrompt = parsed.prompt;
          this.resolveDeploymentPrompt(operation, processHandle.child, currentPrompt, host).catch((error) => {
            operation.error = safeText(error.message);
            operation.status = operation.sideEffectStarted ? 'unconfirmed' : 'failed';
            processHandle.child.stdin.write('\n');
          });
          return;
        }
        if (stream === 'stdout' && line.startsWith('OPS_RESULT:')) {
          try { parsed.result = JSON.parse(line.slice('OPS_RESULT:'.length)); }
          catch { parsed.result = null; }
          return;
        }
        if (/^Starting Production deployment for [0-9a-f]{40}\.$/i.test(line)) {
          operation.stage = '正在連線 Production 並啟動部署';
          operation.updatedAt = this.now();
        } else {
          const step = /^\[Step (\d+)\/(\d+)\](?: PASS)?\s*(.*)$/.exec(line);
          if (step) {
            operation.stage = `Production 部署進度 ${step[1]}/${step[2]}${step[3] ? `：${safeText(step[3])}` : ''}`;
            operation.updatedAt = this.now();
          }
        }
        if (line.trim()) this.addOutput(operation, line);
      },
    });
    processHandle.child.stdin.on('error', () => {});
    const childDone = processHandle.done;
    const result = await childDone;
    if (result.timedOut) throw new Error('部署流程逾時；Production 結果未確認，請使用查看狀態確認後再決定下一步。');
    if (result.error) throw new Error('部署入口無法啟動。');
    if (result.exitCode === 0 && parsed.result?.type === 'deployment-complete' && parsed.result.status === 'SUCCESS' && parsed.result.commit?.toLowerCase() === status.head) {
      operation.status = 'succeeded';
      operation.stage = '部署完成；本機 SHA 與 Production SHA 一致';
      operation.result = {
        expectedCommit: status.head,
        deployedCommit: parsed.result.commit.toLowerCase(),
        shaMatches: true,
        status: 'SUCCESS',
        deploymentState: parsed.result.deploymentState || null,
      };
      operation.summary = `部署成功；本機與 Production SHA 一致：${status.head}`;
      return;
    }
    if (parsed.result?.type === 'deployment-stopped' && parsed.result.phase === 'github-push') {
      operation.sideEffectStarted = true;
      operation.result = { expectedCommit: status.head, outcome: 'github-push-unconfirmed' };
      const error = new Error('GitHub master 推送結果未確認；正式伺服器部署尚未開始。請先重新載入本機與 GitHub 狀態，確認 SHA 後再決定下一步，不要直接重試。');
      error.operationStatus = 'unconfirmed';
      throw error;
    }
    if (parsed.result?.type === 'deployment-stopped' && parsed.result.remoteMutationStarted === false) {
      operation.sideEffectStarted = false;
      operation.result = { expectedCommit: status.head, outcome: 'stopped-before-remote-operation' };
    } else if (parsed.result?.type === 'deployment-stopped' && parsed.result.remoteMutationStarted === true) {
      operation.sideEffectStarted = true;
      operation.result = { expectedCommit: status.head, outcome: 'production-result-unconfirmed', phase: parsed.result.phase || 'unknown' };
      const error = new Error('Production 部署命令已啟動，但未取得最終成功狀態。請先使用唯讀狀態查詢確認伺服器狀態，再決定後續操作；不要直接重試。');
      error.operationStatus = 'unconfirmed';
      throw error;
    } else if (operation.sideEffectStarted) {
      const error = new Error('部署確認後流程中斷，Production 結果未確認。請先使用唯讀狀態查詢確認伺服器狀態，再決定後續操作；不要直接重試。');
      error.operationStatus = 'unconfirmed';
      throw error;
    }
    throw new Error(result.exitCode === 0 ? '部署入口未回報有效的最終成功狀態。' : (operation.error || '部署入口未成功完成。'));
  }

  getOperation(id) {
    const operation = this.operations.get(id);
    return operation ? this.publicOperation(operation) : null;
  }
}

module.exports = {
  OperationsManager,
  PROJECT_ROOT,
  PRODUCTION,
  SAFE_BACKUP_NAME,
  parseDeploymentState,
  quotePosix,
  safeText,
};
