import { t, translateServerError, applyTranslations, bindLanguageSelect } from '/i18n.js';

const $ = id => document.getElementById(id);
let link = '';
let lastStatus = null;
let offline = false;
let savingKeys = false;
let keyNotice = null;
let inviteNotice = null;

async function api(path, body) {
  const res = await fetch('/manage/' + path, body ? {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  } : {});
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(data.error || t('errRoomRequest'));
    err.serverCode = data.code;
    throw err;
  }
  return data;
}

function tunnelMeta(code, rawState) {
  switch (code) {
    case 'connecting': return { label: t('tunnelConnecting'), tone: 'pending', pending: true, connected: false };
    case 'connected': return { label: t('tunnelConnected'), tone: 'connected', pending: false, connected: true };
    case 'missing': return { label: t('tunnelMissing'), tone: 'disconnected', pending: false, connected: false };
    case 'stopped': return { label: t('tunnelStopped'), tone: 'disconnected', pending: false, connected: false };
    case 'offline': return { label: t('tunnelOffline'), tone: 'disconnected', pending: false, connected: false };
    case 'idle': return { label: t('tunnelIdle'), tone: 'idle', pending: false, connected: false };
    default: {
      const state = rawState || '';
      const pending = state.includes('正在');
      const connected = state.includes('已连接');
      const failed = /停止|未找到|无法连接/.test(state);
      return {
        label: state || t('tunnelIdle'),
        tone: connected ? 'connected' : (pending ? 'pending' : (failed ? 'disconnected' : 'idle')),
        pending,
        connected,
      };
    }
  }
}

function renderTunnel(code, rawState, publicLink) {
  const info = tunnelMeta(code, rawState);
  const status = $('tunnelState');
  if (status.textContent !== info.label) status.textContent = info.label;
  status.dataset.status = info.tone;
  $('startTunnel').hidden = info.pending || info.connected;

  if (publicLink === link) return;
  link = publicLink;
  $('inviteTools').hidden = !link;
  $('invite').value = link;
  $('copy').disabled = !link;
  $('qr').hidden = !link;
  if (link) $('qr').src = '/manage/qr?v=' + Date.now();
  else $('qr').removeAttribute('src');
}

function renderNotice(el, notice) {
  if (!notice) { el.textContent = ''; return; }
  if (notice.key) el.textContent = t(notice.key);
  else if (notice.error) el.textContent = translateServerError(notice.error.serverCode, notice.error.message);
  else el.textContent = notice.text || '';
}

function renderStatus() {
  if (offline) {
    renderTunnel('offline', '', link);
    return;
  }
  if (!lastStatus) return;
  const s = lastStatus;
  $('keyStatus').textContent = s.configured ? t('keyConfigured') : t('keyUnconfigured');
  $('keys').hidden = s.configured;
  $('local').href = s.localLink;
  $('local').removeAttribute('aria-disabled');
  renderTunnel(s.tunnelCode, s.tunnelState, s.publicLink);
  $('samples').textContent = t('samplesCount', { n: s.samples });
}

function refreshLanguageUI() {
  document.title = t('ownerPageTitle');
  applyTranslations();
  $('saveKeys').textContent = savingKeys ? t('savingKeysBtn') : t('saveKeysBtn');
  renderStatus();
  renderNotice($('keyMsg'), keyNotice);
  renderNotice($('inviteMsg'), inviteNotice);
}

async function refresh() {
  const s = await api('status');
  offline = false;
  lastStatus = s;
  renderStatus();
}

$('keys').onsubmit = async e => {
  e.preventDefault();
  const button = $('saveKeys');
  savingKeys = true;
  button.disabled = true;
  button.textContent = t('savingKeysBtn');
  keyNotice = null;
  renderNotice($('keyMsg'), null);
  try {
    await api('keys', { id: $('appid').value.trim(), cert: $('cert').value.trim() });
    $('cert').value = '';
    $('appid').value = '';
    await refresh();
  } catch (err) {
    keyNotice = { error: err };
    renderNotice($('keyMsg'), keyNotice);
  } finally {
    savingKeys = false;
    button.disabled = false;
    button.textContent = t('saveKeysBtn');
  }
};

$('startTunnel').onclick = async () => {
  const button = $('startTunnel');
  button.disabled = true;
  inviteNotice = null;
  renderNotice($('inviteMsg'), null);
  try {
    await api('tunnel', {});
    await refresh();
  } catch (err) {
    inviteNotice = { error: err };
    renderNotice($('inviteMsg'), inviteNotice);
  } finally {
    button.disabled = false;
  }
};

$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(link);
    inviteNotice = { key: 'copiedInvite' };
  } catch {
    $('invite').focus();
    $('invite').select();
    inviteNotice = { key: 'selectInvite' };
  }
  renderNotice($('inviteMsg'), inviteNotice);
};

bindLanguageSelect($('lang'), refreshLanguageUI);
refreshLanguageUI();

const update = () => refresh().catch(() => {
  offline = true;
  renderStatus();
});
update();
setInterval(update, 3000);
