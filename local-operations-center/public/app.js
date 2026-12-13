'use strict';

const token = document.querySelector('meta[name="ops-token"]')?.content || '';
const dialog = document.querySelector('#confirm-dialog');
const dialogForm = document.querySelector('#confirm-form');
const dialogTitle = document.querySelector('#dialog-title');
const dialogEyebrow = document.querySelector('#dialog-eyebrow');
const dialogContent = document.querySelector('#dialog-content');
const dialogConfirm = document.querySelector('#dialog-confirm');
const dialogCancel = document.querySelector('#dialog-cancel');
const operationPanel = document.querySelector('#operation-panel');
const operationOutput = document.querySelector('#operation-output');
const activeOperationLabel = document.querySelector('#active-operation-label');
let busy = false;
let currentOperationId = null;
let currentChanges = [];
let hosts = [];
let removedHosts = [];
let activeHostId = 'mvp';
let releases = [];
let managerPort = 4173;

const changeList = document.querySelector('#change-list');
const changeSummary = document.querySelector('#changes-summary');
const commitButton = document.querySelector('#commit-selected');

function selectedHost() {
  return hosts.find((host) => host.id === activeHostId) || hosts.find((host) => host.id === 'mvp') || null;
}

async function loadHosts() {
  const [result, localSettings] = await Promise.all([
    api('/api/hosts'),
    api('/api/settings'),
  ]);
  hosts = result.hosts;
  removedHosts = result.removedHosts;
  managerPort = localSettings.managerPort;
  const selector = document.querySelector('#host-profile');
  selector.replaceChildren();
  for (const host of hosts) {
    const option = element('option', '', `${host.name} · ${host.host}${host.trusted ? '' : '（尚未信任）'}`);
    option.value = host.id;
    selector.append(option);
  }
  if (!hosts.some((host) => host.id === activeHostId)) activeHostId = hosts[0]?.id || '';
  selector.value = activeHostId;
  const removedSelector = document.querySelector('#removed-host-profile');
  removedSelector.replaceChildren();
  for (const host of removedHosts) {
    const option = element('option', '', host.name);
    option.value = host.id;
    removedSelector.append(option);
  }
  removedSelector.disabled = removedHosts.length === 0;
  document.querySelector('#restore-host').disabled = removedHosts.length === 0;
  document.querySelector('#remove-host').disabled = hosts.length <= 1;
  updateSelectedHost();
  await loadSshKeyStatus();
  await loadSshAgentStatus();
}

function updateSelectedHost() {
  const host = selectedHost();
  if (!host) return;
  activeHostId = host.id;
  document.querySelector('#current-host-label').textContent = `${host.name} · ${host.host}`;
  document.querySelector('#service-status').textContent =
    `${host.name} · ${host.trusted ? '主機指紋已信任' : '尚未信任主機指紋'}`;
  document.querySelector('#status-message').textContent = host.trusted
    ? `目前選擇：${host.name}（${host.host}）。`
    : `目前選擇：${host.name}。請先核對新主機指紋，才能連線。`;
  document.querySelector('#settings-host-input').value = host.host;
  document.querySelector('#settings-user-input').value = host.username;
  document.querySelector('#settings-ssh-port').value = host.sshPort;
  document.querySelector('#settings-remote-project-root').value = host.projectRoot;
  document.querySelector('#settings-key-path').value = host.keyPath || '';
  document.querySelector('#settings-site-url').value = host.siteUrl;
  document.querySelector('#settings-public-port').value = host.publicPort;
  document.querySelector('#settings-backend-port').value = host.backendPort;
  document.querySelector('#settings-frontend-port').value = host.frontendPort;
  document.querySelector('#settings-manager-port').value = managerPort;
  document.querySelector('#settings-allowed-origins').value = host.allowedOrigins.join('\n');
  document.querySelector('#settings-fingerprint-value').textContent = host.fingerprint
    ? `ED25519 主機指紋：${host.fingerprint}`
    : '尚未信任；連線前須核對 Ubuntu ED25519 SHA256 指紋。';
  document.querySelector('#home-settings-meta').replaceChildren(
    document.createTextNode(`${host.username}@${host.host} `),
    element('b', '', '→'),
  );
}

async function trustSelectedHost() {
  const host = selectedHost();
  if (!host) throw new Error('目前沒有可選的主機設定。');
  const answer = await openConfirmation({
    title: `核對並信任 ${host.name}`, eyebrow: 'SSH 主機身分驗證',
    paragraphs: [
      { text: `目標：${host.username}@${host.host}。管理中心會掃描該主機公開的 ED25519 金鑰。` },
      { text: '請先在該 Ubuntu 主機的本機主控台執行 sudo ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub，將 SHA256 指紋與下方掃描結果比對。只有完全相符才會儲存此主機專用的信任記錄。', note: true },
      { text: '確認你選擇的是正確的 Ubuntu 主機；若目標不符，請取消，不要信任掃描結果。' },
    ],
    fields: [{ name: 'fingerprint', label: 'Ubuntu 主控台顯示的 SHA256 指紋', placeholder: 'SHA256:...' }],
    confirmText: '比對並信任此主機',
    validate: (value) => /^SHA256:[A-Za-z0-9+/]{43}$/.test(value.fingerprint.trim())
      ? '' : '請輸入完整的 SHA256: 指紋（不含尾端等號）。',
  });
  if (!answer) return;
  const result = await api(`/api/hosts/${encodeURIComponent(host.id)}/trust`, {
    method: 'POST', body: JSON.stringify({ fingerprint: answer.fingerprint.trim() }),
  });
  await loadHosts();
  setPanel(`${host.name} 主機指紋已核對並分開儲存：${result.fingerprint}`, 'success');
}

async function loadSshKeyStatus() {
  const host = selectedHost();
  const status = document.querySelector('#ssh-key-status');
  if (!host) {
    status.textContent = '目前沒有可選主機。';
    return;
  }
  try {
    const result = await api(`/api/ssh/key?hostId=${encodeURIComponent(host.id)}`);
    status.textContent = result.configured
      ? `已設定：${result.path}${result.path.endsWith(`pets3_production-${host.id}`) ? '（此主機專用）' : '（沿用舊版共用私鑰）'}`
      : `尚未建立私鑰；設定時會在 Windows 產生並保護私鑰：${result.path}`;
    if (!host.keyPath) document.querySelector('#settings-key-path').value = result.path;
  } catch (error) {
    status.textContent = `無法讀取 SSH 金鑰狀態：${error.message}`;
  }
}

async function saveSettings(event) {
  event.preventDefault();
  const host = selectedHost();
  if (!host) throw new Error('目前沒有可編輯的 Pets 主機。');
  const profile = {
    name: host.name,
    host: document.querySelector('#settings-host-input').value.trim(),
    username: document.querySelector('#settings-user-input').value.trim(),
    sshPort: Number(document.querySelector('#settings-ssh-port').value),
    projectRoot: document.querySelector('#settings-remote-project-root').value.trim(),
    keyPath: document.querySelector('#settings-key-path').value.trim(),
    siteUrl: document.querySelector('#settings-site-url').value.trim(),
    publicPort: Number(document.querySelector('#settings-public-port').value),
    backendPort: Number(document.querySelector('#settings-backend-port').value),
    frontendPort: Number(document.querySelector('#settings-frontend-port').value),
    allowedOrigins: document.querySelector('#settings-allowed-origins').value
      .split(/\r?\n/).flatMap((line) => line.split(',')).map((origin) => origin.trim()).filter(Boolean),
  };
  const nextManagerPort = Number(document.querySelector('#settings-manager-port').value);
  if (!Number.isInteger(nextManagerPort) || nextManagerPort < 1 || nextManagerPort > 65535) {
    throw new Error('本機管理中心 Port 必須介於 1 到 65535。');
  }
  const previousManagerPort = managerPort;
  const saveButton = document.querySelector('#save-settings');
  saveButton.disabled = true;
  try {
  const result = await api(`/api/hosts/${encodeURIComponent(host.id)}/update`, {
      method: 'POST', body: JSON.stringify(profile),
    });
    await api('/api/settings', {
      method: 'POST', body: JSON.stringify({ managerPort: nextManagerPort }),
    });
    managerPort = nextManagerPort;
    const hostIdentityChanged = host.host !== profile.host || host.sshPort !== profile.sshPort;
    const sshSettingsChanged = host.username !== profile.username ||
      host.sshPort !== profile.sshPort || host.keyPath !== profile.keyPath;
    const runtimeSettingsChanged = profile.publicPort !== host.publicPort ||
      profile.backendPort !== host.backendPort || profile.frontendPort !== host.frontendPort ||
      profile.projectRoot !== host.projectRoot || profile.allowedOrigins.join(',') !== host.allowedOrigins.join(',');
    await loadHosts();
    const portNotice = nextManagerPort === previousManagerPort
      ? '' : ' 本機管理中心 Port 已儲存，關閉並重新啟動管理中心後生效。';
    const identityNotice = hostIdentityChanged ? ' 主機或 SSH Port 已變更，請重新核對主機指紋。' : '';
    const sshNotice = sshSettingsChanged ? ' SSH 帳號、Port 或私鑰設定已套用於後續連線。' : '';
    const runtimeNotice = runtimeSettingsChanged ? ' 遠端專案路徑、服務 Port 與允許來源會在下次部署套用。' : '';
    setPanel(`${result.host.name} 設定已儲存。${identityNotice}${sshNotice}${portNotice}${runtimeNotice}`, 'success');
  } finally {
    saveButton.disabled = false;
  }
}

async function loadSshAgentStatus() {
  const host = selectedHost();
  const status = document.querySelector('#ssh-agent-status');
  if (!host) {
    status.textContent = '目前沒有可選的 Pets 主機。';
    return;
  }
  try {
    const result = await api(`/api/ssh-agent?hostId=${encodeURIComponent(host.id)}`);
    const state = result.serviceState === 'Running' ? 'Running' : result.serviceState;
    const loaded = result.selectedKeyLoaded === true ? '（目前主機金鑰已載入）'
      : result.selectedKeyLoaded === false ? '（目前主機金鑰尚未載入）' : '';
    status.textContent = `服務：${state} · 已載入金鑰：${result.loadedKeyCount} 把 ${loaded}`;
  } catch (error) {
    status.textContent = `無法檢查 SSH Agent：${error.message}`;
  }
}

async function startSshAgent() {
  const host = selectedHost();
  if (!host) throw new Error('目前沒有可選的 Pets 主機。');
  const result = await api('/api/ssh-agent/start', {
    method: 'POST', body: JSON.stringify({ hostId: host.id }),
  });
  if (result.alreadyLoaded) {
    setPanel(`${host.name} 私鑰已載入 SSH Agent。`, 'success');
  } else {
    setPanel(`已開啟 PowerShell 金鑰視窗，請在視窗中完成 ${host.name} 私鑰載入。需要 UAC 權限時請允許；不會儲存私鑰口令。`, 'success');
  }
  await loadSshAgentStatus();
}

async function removeSelectedHost() {
  const host = selectedHost();
  if (!host) throw new Error('目前沒有可移除的主機設定。');
  const answer = await openConfirmation({
    title: `移除 ${host.name}`, eyebrow: '移除本機主機設定',
    paragraphs: [
      { text: '這只會移除此管理中心的主機設定與本機信任記錄，不會移除 Ubuntu 主機、網站檔案或 Ubuntu 上的公鑰。' },
      { text: `請輸入「${host.name}」確認移除。`, note: true },
    ],
    fields: [{ name: 'confirmation', label: '主機名稱確認' }],
    confirmText: '移除主機設定',
    validate: (value) => value.confirmation === host.name ? '' : '主機名稱不符，未移除設定。',
  });
  if (!answer) return;
  await api(`/api/hosts/${encodeURIComponent(host.id)}/remove`, {
    method: 'POST', body: JSON.stringify(answer),
  });
  await loadHosts();
  setPanel(`${host.name} 設定已移除；Ubuntu 主機與其資料未受影響。`, 'success');
}

async function restoreHost() {
  const id = document.querySelector('#removed-host-profile').value;
  if (!id) throw new Error('沒有可還原的預設主機。');
  const host = removedHosts.find((item) => item.id === id);
  const answer = await openConfirmation({
    title: `還原 ${host?.name || id}`, eyebrow: '還原預設主機設定',
    paragraphs: [{ text: '會還原初始預設連線資料，不會還原舊的指紋信任；還原後必須重新核對 Ubuntu 主機指紋。' }],
    confirmText: '還原設定',
  });
  if (!answer) return;
  await api(`/api/hosts/${encodeURIComponent(id)}/restore`, { method: 'POST', body: '{}' });
  await loadHosts();
  setPanel(`${host?.name || id} 預設設定已還原；請先核對主機指紋。`, 'success');
}

async function rotateSelectedSshKey() {
  const host = selectedHost();
  if (!host) throw new Error('目前沒有可用的主機設定。');
  if (!host.trusted) throw new Error('請先完成此主機的 ED25519 指紋核對，再設定 SSH 金鑰。');
  const answer = await openConfirmation({
    title: `設定／輪替 ${host.name} SSH 金鑰`, eyebrow: 'Windows 私鑰與 Ubuntu 公鑰',
    paragraphs: [
      { text: `請輸入 ${host.username} 的 Ubuntu SSH 密碼。管理中心會在 Windows 產生新 ED25519 金鑰，暫時以密碼連線加入公鑰，再測試新私鑰登入。` },
      { text: '私鑰只留在這台 Windows 電腦並限制檔案權限；Ubuntu 只會收到公鑰。每個主機各自使用專用私鑰；尚未輪替的主機會繼續沿用舊版共用私鑰。', note: true },
      { text: '為支援既有非互動 SSH 操作，新私鑰不設定 passphrase；安全性依賴 Windows 帳號權限與電腦本身保護。請勿複製或傳送私鑰。' },
      { text: 'Ubuntu 必須已啟用 SSH、網路可達，且允許此帳號使用密碼 SSH 登入一次。若尚未能登入，請先用 Ubuntu 主控台設定。' },
    ],
    fields: [{ name: 'password', label: 'Ubuntu SSH 密碼', type: 'password', autocomplete: 'current-password' }],
    confirmText: '安裝並測試新公鑰',
    validate: (value) => value.password.length > 0 ? '' : '請輸入 Ubuntu SSH 密碼。',
  });
  if (!answer) return;
  let password = answer.password;
  answer.password = '';
  const button = document.querySelector('#rotate-ssh-key');
  button.disabled = true;
  try {
    const result = await api('/api/ssh/key/rotate', {
      method: 'POST', body: JSON.stringify({ hostId: host.id, password }),
    });
    await loadSshKeyStatus();
    setPanel(result.warning || `${host.name} 專用 SSH 私鑰已在 Windows 啟用，Ubuntu 公鑰登入測試成功。`, result.warning ? 'unconfirmed' : 'success');
  } finally {
    password = '';
    button.disabled = false;
  }
}

function element(name, className, text) {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function api(path, options = {}) {
  const headers = { 'X-Ops-Token': token, ...(options.headers || {}) };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, { ...options, headers, cache: 'no-store', credentials: 'same-origin' });
  let body;
  try { body = await response.json(); }
  catch { throw new Error('管理中心回傳無法辨識的結果。'); }
  if (!response.ok) throw new Error(body.error || '操作未能完成。');
  return body;
}

function setPanel(message, state = '') {
  operationPanel.textContent = message;
  operationPanel.dataset.state = state;
}

function setBadge(id, label, state = '') {
  const badge = document.querySelector(id);
  badge.textContent = label;
  badge.classList.toggle('good', state === 'good');
  badge.classList.toggle('bad', state === 'bad');
}

function displayCompletedDeployment(operation) {
  const result = operation.result;
  if (operation.kind !== 'deploy' || operation.status !== 'succeeded' ||
      !result?.shaMatches || !/^[a-f0-9]{40}$/.test(result.deployedCommit || '')) return;
  document.querySelector('#status-message').textContent =
    `部署完成；Pets Production SHA 已核對：${result.deployedCommit}`;
}

function openConfirmation({ title, eyebrow = '確認操作', paragraphs = [], fields = [], checkbox, checkboxes = [], confirmText = '確認', validate }) {
  return new Promise((resolve) => {
    dialogTitle.textContent = title;
    dialogEyebrow.textContent = eyebrow;
    dialogContent.replaceChildren();
    const controls = new Map();
    for (const paragraph of paragraphs) {
      dialogContent.append(element('p', paragraph.note ? 'dialog-note' : '', paragraph.text));
    }
    for (const field of fields) {
      const label = element('label', 'dialog-field', field.label);
      let input;
      if (field.options) {
        input = element('select');
        input.name = field.name;
        for (const option of field.options) {
          const item = element('option', '', option.label);
          item.value = option.value;
          input.append(item);
        }
      } else {
        input = element('input');
        input.name = field.name;
        input.type = field.type || 'text';
        input.autocomplete = 'off';
        if (field.autocomplete) input.autocomplete = field.autocomplete;
        if (field.placeholder) input.placeholder = field.placeholder;
        if (field.value) input.value = field.value;
      }
      label.append(input);
      dialogContent.append(label);
      controls.set(field.name, input);
    }
    for (const item of [...(checkbox ? [checkbox] : []), ...checkboxes]) {
      const label = element('label', 'dialog-check');
      const input = element('input');
      input.type = 'checkbox';
      input.name = item.name;
      const text = element('span', '', item.label);
      label.append(input, text);
      dialogContent.append(label);
      controls.set(item.name, input);
    }
    const errorNode = element('p', 'dialog-error', '');
    errorNode.setAttribute('role', 'alert');
    dialogContent.append(errorNode);
    dialogConfirm.textContent = confirmText;
    dialogCancel.disabled = false;
    let complete = false;
    const clean = (value) => {
      if (complete) return;
      complete = true;
      dialogForm.removeEventListener('submit', onSubmit);
      dialogCancel.removeEventListener('click', onCancel);
      dialog.removeEventListener('cancel', onNativeCancel);
      if (dialog.open) dialog.close();
      for (const input of dialogContent.querySelectorAll('input[type="password"]')) input.value = '';
      resolve(value);
    };
    const values = () => Object.fromEntries([...controls].map(([name, input]) => [name, input.type === 'checkbox' ? input.checked : input.value]));
    const onSubmit = (event) => {
      event.preventDefault();
      const submitted = values();
      const message = validate ? validate(submitted) : '';
      if (message) {
        errorNode.textContent = message;
        const first = [...controls.values()].find((control) => control.type !== 'checkbox' && !control.disabled);
        first?.focus();
        return;
      }
      clean(submitted);
    };
    const onCancel = () => clean(null);
    const onNativeCancel = (event) => { event.preventDefault(); clean(null); };
    dialogForm.addEventListener('submit', onSubmit);
    dialogCancel.addEventListener('click', onCancel);
    dialog.addEventListener('cancel', onNativeCancel);
    dialog.showModal();
    const first = [...controls.values()].find((control) => control.type !== 'checkbox');
    first?.focus();
  });
}

function renderOperation(operation) {
  activeOperationLabel.textContent = operation.stage;
  if (operation.status === 'succeeded') {
    setPanel(operation.summary || '操作成功。', 'success');
  } else if (operation.status === 'unconfirmed') {
    setPanel(operation.error || '遠端結果未確認。請先查詢狀態，勿直接重試。', 'unconfirmed');
  } else if (operation.status === 'failed') {
    setPanel(operation.error || '操作失敗。', 'error');
  } else {
    setPanel(`操作進行中：${operation.stage}。請保持管理中心啟動視窗開啟。`);
  }
  operationOutput.replaceChildren();
  const outputLines = operation.output || [];
  for (const line of outputLines) operationOutput.append(element('li', '', line));
  if (outputLines.length === 0 && operation.status === 'running') {
    operationOutput.append(element('li', 'operation-output-empty', '目前沒有新的執行訊息；上方階段會在收到下一個部署回報時更新。請保持管理中心開啟，不要重複啟動部署。'));
  }
}

async function watchOperation(operationId) {
  currentOperationId = operationId;
  busy = true;
  setButtonsDisabled(true);
  try {
    while (currentOperationId === operationId) {
      const operation = await api(`/api/operations/${operationId}`);
      renderOperation(operation);
      displayCompletedDeployment(operation);
      if (['succeeded', 'failed', 'unconfirmed'].includes(operation.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 900));
    }
  } catch (error) {
    setPanel(`管理中心連線中斷：${error.message} 若遠端操作已開始，請先查詢狀態，不要重試。`, 'unconfirmed');
  } finally {
    busy = false;
    currentOperationId = null;
    setButtonsDisabled(false);
  }
}

function setButtonsDisabled(disabled) {
  document.querySelectorAll(
    '.feature-card, .back-button, [data-action], #trust-host, #host-profile, ' +
    '#load-changes, #restore-host, #removed-host-profile, #rotate-ssh-key, #save-settings, ' +
    '#check-ssh-agent, #start-ssh-agent, #settings-form input, #settings-form textarea, ' +
    '#refresh-releases, #refresh-deploy-releases, #publish-release, #release-select, ' +
    '#load-services, #load-service-logs, #service-log-name, #reload-backups, .release-row button, [data-service-action]',
  ).forEach((button) => { button.disabled = disabled; });
  document.querySelectorAll('.service-card button').forEach((button) => { button.disabled = disabled; });
  document.querySelector('#remove-host').disabled = disabled || hosts.length <= 1;
  document.querySelector('#restore-host').disabled = disabled || removedHosts.length === 0;
  document.querySelector('#removed-host-profile').disabled = disabled || removedHosts.length === 0;
  commitButton.disabled = disabled || currentChanges.filter((file) => !file.sensitive).length === 0;
}

function renderChanges(data) {
  currentChanges = data.files || [];
  changeList.replaceChildren();
  if (!currentChanges.length) {
    changeList.append(element('p', 'empty-changes', '目前沒有可檢視的變更。'));
  }
  for (const file of currentChanges) {
    const row = element('div', 'change-row');
    const displayPath = file.originalPath ? `${file.originalPath} → ${file.path}` : file.path;
    row.append(element('span', 'change-status', file.status), element('span', 'change-path', displayPath));
    if (file.sensitive) row.append(element('span', 'protected-file', '不納入提交'));
    else {
      const diffButton = element('button', 'small-button', '查看差異');
      diffButton.type = 'button';
      diffButton.addEventListener('click', () => viewDiff(file.path).catch((error) => setPanel(error.message, 'error')));
      row.append(diffButton);
    }
    changeList.append(row);
  }
  const eligibleCount = currentChanges.filter((file) => !file.sensitive).length;
  const protectedCount = currentChanges.length - eligibleCount;
  commitButton.disabled = eligibleCount === 0;
  changeSummary.textContent = `分支 ${data.branch} · 版本 ${data.head.slice(0, 12)} · 將提交 ${eligibleCount} 項可提交變更${protectedCount ? `，另有 ${protectedCount} 項受保護檔案不納入` : ''}${data.hasProtectedChanges ? '；另有受保護路徑不顯示、不納入提交' : ''}。`;
}

async function loadChanges() {
  const button = document.querySelector('#load-changes');
  button.disabled = true;
  changeSummary.textContent = '正在讀取本機變更…';
  try {
    const data = await api('/api/git/changes');
    renderChanges(data);
    document.querySelector('#settings-project-root').textContent = data.root;
    document.querySelector('#settings-project-root-detail').textContent = data.root;
    document.querySelector('#worktree-branch').textContent = data.branch;
    document.querySelector('#worktree-head').textContent = data.head;
    const status = await api('/api/status/local');
    document.querySelector('#worktree-sync').textContent = status.githubMaster === status.head
      ? '同步' : status.githubMaster ? '本機與 GitHub 有差異' : status.githubReason || '無法確認';
    document.querySelector('#home-worktree-meta').replaceChildren(
      document.createTextNode(`${data.files.filter((file) => !file.sensitive).length} 個可提交修改 `),
      element('b', '', '→'),
    );
  }
  finally { button.disabled = false; }
}

async function viewDiff(filePath) {
  const result = await api(`/api/git/diff?path=${encodeURIComponent(filePath)}`);
  await openConfirmation({
    title: result.protected ? '檔案內容已保護' : `檢視差異：${result.path}`,
    eyebrow: '本機變更檢視',
    paragraphs: [
      { text: result.message || (result.truncated ? '差異內容過長，畫面只顯示前段。' : '以下是此檔案目前已暫存與尚未暫存的差異。') },
      { text: result.diff || (result.protected ? '' : '沒有可顯示的文字差異。'), note: true },
    ],
    confirmText: '關閉', validate: () => '',
  });
}

async function commitReviewedChanges() {
  const message = document.querySelector('#commit-message').value.trim();
  if (!message || busy) return;
  const preview = await api('/api/git/commit-preview');
  if (!preview.files.length) {
    setPanel('沒有可提交的本機變更。受保護檔案不會由此功能處理。', 'error');
    return;
  }
  busy = true;
  setButtonsDisabled(true);
  try {
    const result = await api('/api/git/commit-all', { method: 'POST', body: JSON.stringify({
      expectedHead: preview.head, expectedFiles: preview.files, message,
    }) });
    document.querySelector('#commit-message').value = '';
    setPanel(`已提交並推送至 GitHub master：${result.head}`, 'success');
    if (result.output) operationOutput.replaceChildren(element('li', '', result.output));
    await loadChanges();
  } catch (error) { setPanel(error.message, 'error'); }
  finally { busy = false; setButtonsDisabled(false); }
}

async function beginBackup() {
  const host = selectedHost();
  if (!host?.trusted) throw new Error('所選主機尚未完成指紋核對；未連線。');
  await beginOperation('backup', { hostId: host.id });
  await loadBackupList().catch((error) => {
    document.querySelector('#backup-message').textContent = error.message;
  });
}

async function beginDeployment() {
  const host = selectedHost();
  if (!host?.trusted) throw new Error('所選主機尚未完成指紋核對；未連線。');
  const releaseTag = document.querySelector('#release-select').value;
  const release = releases.find((item) => item.tag === releaseTag);
  if (!release) throw new Error('請先讀取並選擇一個已發布的 Pets 版本標籤。');
  const local = await api('/api/status/local');
  if (local.branch !== 'master' || !local.clean) {
    setPanel(`部署已阻擋：分支為「${local.branch}」，工作樹${local.clean ? '乾淨' : `有 ${local.changedCount} 項變更`}。請先處理本機 Git 狀態。`, 'error');
    return;
  }
  if (local.head !== release.commit || local.githubMaster !== release.commit) {
    throw new Error(`所選版本 ${releaseTag} 不等於目前 GitHub master；Pets 既有部署安全檢查只允許部署最新同步版本。`);
  }
  await beginOperation('deploy', { hostId: host.id, releaseTag });
}

async function beginBootstrap() {
  const host = selectedHost();
  if (!host) throw new Error('目前沒有可選的主機設定。');
  if (host.id === 'mvp') throw new Error('首次建置僅能選擇 PETS 或 PETS 2.0，MVP 主機受到保護。');
  if (!host.trusted) throw new Error('請先核對新主機的 ED25519 指紋；尚未連線。');
  const answer = await openConfirmation({
    title: `首次建置 ${host.name}`, eyebrow: '新 Ubuntu 主機初始化',
    paragraphs: [
      { text: `唯一目標：${host.name}（${host.username}@${host.host}），網站網址 ${host.siteUrl}。` },
      { text: '這會在所選主機安裝 Node.js 24、Git、MySQL、Nginx，建立空白正式資料庫、專案服務及初始管理者，並執行既有部署檢查。MVP profile 不可用此功能。' },
      { text: '版本基準已盤點：MVP 為 Node.js 24.22.2、MySQL 8.4.13；腳本安裝 Node.js 24.x 與 Oracle MySQL 8.4 LTS，並驗證 major version。MySQL patch 更新時可能比 MVP 新，請確認仍在 8.4 LTS 系列。', note: true },
      { text: 'GitHub Repository 目前公開，腳本透過無憑證 HTTPS 讀取；若日後改為 private，必須先設計安全的唯讀存取方式。' },
      { text: '前提：Ubuntu 24.04 已完成安裝、SSH 服務可連線、管理端部署公鑰已加入此帳號，且此帳號具備 sudo 權限。請先從該 VM 主控台核對指紋。', note: true },
      { text: 'sudo 密碼只經 SSH 加密輸入流傳送，不會儲存；初始管理者密碼只供 seed 使用，成功後會從 .env 移除，請自行妥善保存。' },
      { text: '若主機已有資料庫表格或 .env，初始化會拒絕覆寫。確認這是可初始化的新主機後，輸入 BOOTSTRAP。' },
    ],
    fields: [
      { name: 'sudoPassword', label: `SSH 帳號 ${host.username} 的 sudo 密碼`, type: 'password', autocomplete: 'current-password' },
      { name: 'ownerUsername', label: '初始系統管理者帳號', value: 'owner', autocomplete: 'username' },
      { name: 'ownerPassword', label: '初始系統管理者密碼（至少 16 字元）', type: 'password', autocomplete: 'new-password' },
      { name: 'confirmation', label: '輸入 BOOTSTRAP 確認' },
    ],
    checkboxes: [
      { name: 'runtimeConfirmed', label: '我已完成 MVP 版本盤點，並確認此 Bootstrap 的 Node.js／MySQL 版本適用於專案。' },
      { name: 'githubReadConfirmed', label: '我已確認 GitHub Repository 可由此新主機讀取，且不需在腳本或 .env 中放入個人存取權杖。' },
    ],
    confirmText: '開始新主機建置',
    validate: (value) => !value.sudoPassword ? '請輸入 sudo 密碼。'
      : !value.runtimeConfirmed ? '請先完成版本盤點並確認執行環境相容。'
        : !value.githubReadConfirmed ? '請先確認新主機可以安全讀取 GitHub Repository。'
        : !/^[A-Za-z0-9._-]{1,64}$/.test(value.ownerUsername) ? '管理者帳號格式無效。'
        : value.ownerPassword.length < 16 ? '初始管理者密碼至少需要 16 個字元。'
        : /[\x00-\x1f\x7f]/.test(value.ownerPassword) ? '初始管理者密碼不可包含控制字元。'
          : value.confirmation !== 'BOOTSTRAP' ? '請輸入精確的 BOOTSTRAP。' : '',
  });
  if (!answer) return;
  try {
    const operation = await api('/api/operations', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'bootstrap',
        hostId: host.id,
        sudoPassword: answer.sudoPassword,
        ownerUsername: answer.ownerUsername,
        ownerPassword: answer.ownerPassword,
        runtimeConfirmed: answer.runtimeConfirmed,
        githubReadConfirmed: answer.githubReadConfirmed,
        confirmation: answer.confirmation,
      }),
    });
    await watchOperation(operation.id);
  } finally {
    answer.sudoPassword = '';
    answer.ownerPassword = '';
  }
}

async function beginRestore(backupName) {
  const host = selectedHost();
  if (!host?.trusted) throw new Error('所選主機尚未完成指紋核對；未連線。');
  if (!/^pets_backup_\d{8}_\d{6}\.tar\.gz$/.test(backupName || '')) throw new Error('備份檔名無效。');
  await beginOperation('restore', { backupName, hostId: host.id });
  await Promise.all([
    loadBackupList().catch((error) => { document.querySelector('#backup-message').textContent = error.message; }),
    loadServices().catch((error) => { document.querySelector('#service-summary').textContent = error.message; }),
  ]);
}

async function beginOperation(kind, payload) {
  if (busy) return;
  const operation = await api('/api/operations', {
    method: 'POST', body: JSON.stringify({ kind, ...payload }),
  });
  await watchOperation(operation.id);
}

function compareReleaseTags(left, right) {
  const a = left.slice(1).split('.').map(Number);
  const b = right.slice(1).split('.').map(Number);
  return b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
}

function nextReleaseTag(latest) {
  if (!latest) return 'v1.0.0';
  const [major, minor, patch] = latest.slice(1).split('.').map(Number);
  return `v${major}.${minor}.${patch + 1}`;
}

async function loadReleases() {
  const result = await api('/api/releases');
  releases = result.releases.sort((a, b) => compareReleaseTags(a.tag, b.tag));
  const status = result.status;
  document.querySelector('#release-master-sha').textContent = status.githubMaster || status.githubReason || '無法確認';
  const synchronized = status.branch === 'master' && status.clean && status.head === status.githubMaster;
  setBadge('#release-sync-status', synchronized ? 'master 已同步' : '需先同步 master', synchronized ? 'good' : 'bad');
  document.querySelector('#release-list').replaceChildren();
  for (const release of releases) {
    const row = element('li', 'release-row');
    const details = element('div', 'release-details');
    details.append(element('strong', '', release.tag), element('span', 'mono', release.commit));
    row.append(details);
    if (release.commit === status.githubMaster) row.append(element('span', 'mini-badge good', '目前 master'));
    document.querySelector('#release-list').append(row);
  }
  if (!releases.length) document.querySelector('#release-list').append(element('li', 'empty-changes', 'GitHub 尚無 Pets vX.Y.Z 標籤。'));
  const select = document.querySelector('#release-select');
  select.replaceChildren();
  if (!releases.length) {
    select.append(element('option', '', '尚無已發布版本'));
    select.value = '';
  } else {
    for (const release of releases) {
      const option = element('option', '', `${release.tag} · ${release.commit.slice(0, 12)}`);
      option.value = release.tag;
      select.append(option);
    }
    select.value = releases.find((release) => release.commit === status.githubMaster)?.tag || releases[0].tag;
  }
  document.querySelector('#release-message').textContent = synchronized
    ? `master 已推送且工作樹乾淨；目前 GitHub master 為 ${status.head.slice(0, 12)}。`
    : `發布標籤前需在 master 分支整理修改，並確認 GitHub 與本機版本同步。${status.githubReason ? ` ${status.githubReason}` : ''}`;
  document.querySelector('#home-release-meta').replaceChildren(
    document.createTextNode(releases.length ? `${releases.length} 個 Pets 版本標籤` : '尚無已發布版本'),
    element('b', '', '→'),
  );
  document.querySelector('#home-deploy-meta').replaceChildren(
    document.createTextNode(releases.length ? `最新版本 ${releases[0].tag}` : '尚無已發布版本'),
    element('b', '', '→'),
  );
  const tagInput = document.querySelector('#release-tag');
  if (!tagInput.dataset.edited) tagInput.value = nextReleaseTag(releases[0]?.tag);
  return result;
}

async function publishRelease() {
  if (busy) return;
  busy = true;
  setButtonsDisabled(true);
  try {
  const tag = document.querySelector('#release-tag').value.trim();
  if (!/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag)) {
    throw new Error('Pets 版本標籤需使用 vX.Y.Z 格式，例如 v1.2.3。');
  }
  const result = await api('/api/releases');
  const { status } = result;
  if (status.branch !== 'master' || !status.clean || status.head !== status.githubMaster) {
    throw new Error('建立標籤前需確認 master 工作樹乾淨，且本機、GitHub master SHA 完全一致。');
  }
  if (result.releases.some((release) => release.tag === tag)) throw new Error(`${tag} 已發布；標籤不可覆寫。`);
  const published = await api('/api/releases', {
    method: 'POST',
    body: JSON.stringify({ tag, expectedHead: status.head }),
  });
  document.querySelector('#release-message').textContent = `${published.tag} 已推送至 GitHub，commit ${published.commit}。`;
  setPanel(`${published.tag} 已建立並推送至 GitHub。`, 'success');
  await loadReleases();
  } finally {
    busy = false;
    setButtonsDisabled(false);
  }
}

async function loadServices() {
  const host = selectedHost();
  if (!host?.trusted) throw new Error('所選主機尚未完成 ED25519 指紋核對；未連線。');
  const result = await api(`/api/services?hostId=${encodeURIComponent(host.id)}`);
  const serviceList = document.querySelector('#service-list');
  serviceList.replaceChildren();
  for (const service of result.services) {
    const card = element('article', 'service-card');
    const label = service.name === 'pets-backend.service' ? 'Pets Backend'
      : service.name === 'pets-frontend.service' ? 'Pets Frontend'
        : service.name === 'mysql.service' ? 'MySQL 資料庫' : 'Nginx 網站入口';
    const stateLabel = service.status === 'active' ? '運作正常' : service.status;
    card.append(element('strong', '', label), element(`span`, `service-state ${service.status === 'active' ? 'good' : 'bad'}`, stateLabel));
    serviceList.append(card);
  }
  document.querySelector('#service-summary').textContent = `${host.name} 服務狀態已更新。`;
  setPanel(`${host.name} Pets 服務狀態已更新。`, 'success');
}

async function controlServices(action) {
  const host = selectedHost();
  if (!host?.trusted) throw new Error('所選主機尚未完成指紋核對；未連線。');
  await beginOperation('service-control', { hostId: host.id, action });
  await loadServices().catch((error) => {
    document.querySelector('#service-summary').textContent = `重新查詢狀態失敗：${error.message}`;
  });
}

async function loadServiceLogs() {
  const host = selectedHost();
  if (!host?.trusted) throw new Error('所選主機尚未完成指紋核對；未連線。');
  const service = document.querySelector('#service-log-name').value;
  const result = await api(`/api/services/logs?hostId=${encodeURIComponent(host.id)}&service=${encodeURIComponent(service)}`);
  const output = document.querySelector('#service-logs');
  output.textContent = result.lines.join('\n') || '此服務目前沒有可顯示的日誌。';
  output.hidden = false;
  setPanel(`${service} 最近 ${result.lines.length} 行日誌已載入。`, 'success');
}

async function loadBackupList() {
  const host = selectedHost();
  const list = document.querySelector('#backup-list');
  if (!host?.trusted) throw new Error('所選主機尚未完成指紋核對；未連線。');
  document.querySelector('#backup-message').textContent = '正在讀取 Production 備份清單…';
  const result = await api(`/api/backups?hostId=${encodeURIComponent(host.id)}`);
  list.replaceChildren();
  for (const name of result.backups) {
    const row = element('li', 'release-row');
    const label = element('span', '', window.OperationsTime.formatBackupOption(name));
    const actions = element('div', 'backup-row-actions');
    const download = element('button', 'small-button', '下載到其他位置');
    download.type = 'button';
    download.addEventListener('click', () => downloadBackup(name).catch((error) => setPanel(error.message, 'error')));
    const restore = element('button', 'small-button', '還原');
    restore.type = 'button';
    restore.addEventListener('click', () => beginRestore(name).catch((error) => setPanel(error.message, 'error')));
    actions.append(download, restore);
    row.append(label, actions);
    list.append(row);
  }
  if (!result.backups.length) list.append(element('li', 'empty-changes', '目前沒有可用的 Pets Production 備份。'));
  document.querySelector('#backup-message').textContent =
    `資料庫 ${result.database} · ${result.backups.length} 個備份。清單為唯讀查詢。`;
  document.querySelector('#home-backup-meta').replaceChildren(
    document.createTextNode(`${result.backups.length} 個 Production 備份`),
    element('b', '', '→'),
  );
}

async function downloadBackup(name) {
  const host = selectedHost();
  if (!host?.trusted) throw new Error('所選主機尚未完成指紋核對；未連線。');
  if (busy) return;
  busy = true;
  setButtonsDisabled(true);
  setPanel(`正在從 ${host.name} 下載 ${name}…`);
  try {
    const response = await fetch(
      `/api/backups/download?hostId=${encodeURIComponent(host.id)}&name=${encodeURIComponent(name)}`,
      { headers: { 'X-Ops-Token': token }, cache: 'no-store', credentials: 'same-origin' },
    );
    if (!response.ok) {
      let body;
      try { body = await response.json(); }
      catch { throw new Error('備份下載失敗；管理中心回傳無法辨識的結果。'); }
      throw new Error(body.error || '備份下載失敗。');
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = element('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setPanel(`備份 ${name} 已送交瀏覽器下載。`, 'success');
  } finally {
    busy = false;
    setButtonsDisabled(false);
  }
}

function navigateTo(page) {
  const pages = new Map([
    ['home', '#home-page'], ['worktree', '#page-worktree'], ['releases', '#page-releases'],
    ['deploy', '#page-deploy'], ['services', '#page-services'], ['backups', '#page-backups'],
    ['settings', '#page-settings'],
  ]);
  if (!pages.has(page)) return;
  for (const selector of pages.values()) document.querySelector(selector).hidden = selector !== pages.get(page);
  window.scrollTo({ top: 0, behavior: 'auto' });
  const loaders = {
    worktree: loadChanges,
    releases: loadReleases,
    deploy: loadReleases,
    services: loadServices,
    backups: loadBackupList,
  };
  if (loaders[page]) {
    loaders[page]().catch((error) => {
      setPanel(error.message, 'error');
      const messageId = page === 'services' ? '#service-summary'
        : page === 'backups' ? '#backup-message'
          : page === 'releases' ? '#release-message' : null;
      if (messageId) document.querySelector(messageId).textContent = error.message;
    });
  }
}

document.querySelectorAll('[data-navigate]').forEach((button) => {
  button.addEventListener('click', (event) => {
    if (button.tagName === 'A') event.preventDefault();
    navigateTo(button.dataset.navigate);
  });
});
document.querySelector('#host-profile').addEventListener('change', () => {
  activeHostId = document.querySelector('#host-profile').value;
  updateSelectedHost();
  loadSshKeyStatus().catch((error) => setPanel(error.message, 'error'));
  loadSshAgentStatus();
});
document.querySelector('#trust-host').addEventListener('click', () => trustSelectedHost().catch((error) => setPanel(error.message, 'error')));
document.querySelector('#settings-form').addEventListener('submit', (event) => {
  saveSettings(event).catch((error) => setPanel(error.message, 'error'));
});
document.querySelector('#check-ssh-agent').addEventListener('click', () => loadSshAgentStatus());
document.querySelector('#start-ssh-agent').addEventListener('click', () => {
  startSshAgent().catch((error) => setPanel(error.message, 'error'));
});
document.querySelector('#remove-host').addEventListener('click', () => removeSelectedHost().catch((error) => setPanel(error.message, 'error')));
document.querySelector('#restore-host').addEventListener('click', () => restoreHost().catch((error) => setPanel(error.message, 'error')));
document.querySelector('#rotate-ssh-key').addEventListener('click', () => rotateSelectedSshKey().catch((error) => setPanel(error.message, 'error')));
document.querySelector('#load-changes').addEventListener('click', () => loadChanges().catch((error) => { changeSummary.textContent = error.message; setPanel(error.message, 'error'); }));
commitButton.addEventListener('click', () => commitReviewedChanges().catch((error) => setPanel(error.message, 'error')));
document.querySelector('#refresh-releases').addEventListener('click', () => loadReleases().catch((error) => {
  document.querySelector('#release-message').textContent = error.message;
  setPanel(error.message, 'error');
}));
document.querySelector('#refresh-deploy-releases').addEventListener('click', () => loadReleases().catch((error) => setPanel(error.message, 'error')));
document.querySelector('#release-tag').addEventListener('input', (event) => { event.currentTarget.dataset.edited = 'true'; });
document.querySelector('#publish-release').addEventListener('click', () => publishRelease().catch((error) => {
  document.querySelector('#release-message').textContent = error.message;
  setPanel(error.message, 'error');
}));
document.querySelector('#load-services').addEventListener('click', () => loadServices().catch((error) => {
  document.querySelector('#service-summary').textContent = error.message;
  setPanel(error.message, 'error');
}));
document.querySelector('#load-service-logs').addEventListener('click', () => loadServiceLogs().catch((error) => setPanel(error.message, 'error')));
document.querySelector('#reload-backups').addEventListener('click', () => loadBackupList().catch((error) => {
  document.querySelector('#backup-message').textContent = error.message;
  setPanel(error.message, 'error');
}));
document.querySelectorAll('[data-service-action]').forEach((button) => {
  button.addEventListener('click', () => controlServices(button.dataset.serviceAction).catch((error) => {
    document.querySelector('#service-summary').textContent = error.message;
    setPanel(error.message, 'error');
  }));
});
document.querySelectorAll('[data-action]').forEach((button) => {
  button.addEventListener('click', async () => {
    if (busy) return;
    try {
      const action = button.dataset.action;
      if (action === 'bootstrap') await beginBootstrap();
      else if (action === 'backup') await beginBackup();
      else if (action === 'deploy') await beginDeployment();
    } catch (error) {
      setPanel(error.message, 'error');
    }
  });

});

document.querySelector('#settings-project-root-detail').textContent = '正在讀取本機 Pets 專案目錄…';
loadHosts().catch((error) => {
  setPanel(`無法載入主機設定：${error.message}`, 'error');
  document.querySelector('#host-profile').disabled = true;
  document.querySelector('#trust-host').disabled = true;
});
