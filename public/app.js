const SESSION_KEY = 'cf-temp-email-subdomain-session';
const APP_TOKEN_KEY = 'cf-temp-email-app-token';

const form = document.querySelector('#create-form');
const appTokenInput = document.querySelector('#app-token');
const saveTokenButton = document.querySelector('#save-token');
const nameInput = document.querySelector('#name');
const subdomainInput = document.querySelector('#subdomain');
const domainInput = document.querySelector('#domain');
const enablePrefixInput = document.querySelector('#enable-prefix');
const createMessage = document.querySelector('#create-message');
const addressPreview = document.querySelector('#address-preview');
const currentAddress = document.querySelector('#current-address');
const mailboxCard = document.querySelector('#mailbox-card');
const mailboxEmpty = document.querySelector('#mailbox-empty');
const mailList = document.querySelector('#mail-list');
const mailDetail = document.querySelector('#mail-detail');
const refreshButton = document.querySelector('#refresh');
const copyAddressButton = document.querySelector('#copy-address');
const clearSessionButton = document.querySelector('#clear-session');
const mailRowTemplate = document.querySelector('#mail-row-template');
const currentBackend = document.querySelector('#current-backend');

let backends = [];
let session = loadSession();
let activeMailId = null;

init();

appTokenInput.value = loadAppToken();

saveTokenButton.addEventListener('click', () => {
  saveAppToken(appTokenInput.value.trim());
  setMessage('访问令牌已保存。');
});

nameInput.addEventListener('input', () => {
  nameInput.value = normalizeAddressName(nameInput.value);
  updateAddressPreview();
});
subdomainInput.addEventListener('input', updateAddressPreview);
domainInput.addEventListener('change', updateAddressPreview);

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  setMessage('正在创建邮箱...');
  setBusy(true);

  try {
    const composedDomain = composeDomain();
    const subdomain = normalizeSubdomain(subdomainInput.value);
    if (!composedDomain) {
      throw new Error('请选择域名。');
    }
    const addressName = normalizeAddressName(nameInput.value);
    if (!addressName) {
      throw new Error('邮箱名称只能使用小写字母和数字。');
    }
    if (subdomain && !isValidSubdomain(subdomain)) {
      throw new Error('子域名格式不对，只能使用字母、数字、短横线和点，例如 team 或 dev.team。');
    }
    const payload = {
      backendId: 'auto',
      name: addressName,
      domain: composedDomain,
      enablePrefix: enablePrefixInput.checked,
    };
    const result = await api('/api/addresses', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    session = {
      address: result.address,
      jwt: result.jwt,
      addressId: result.address_id,
      backendId: result.backendId,
      backendLabel: result.backendLabel,
      createdAt: new Date().toISOString(),
    };
    saveSession(session);
    activeMailId = null;
    renderSession();
    setMessage(`已创建 ${result.address}`);
    await refreshMails();
  } catch (error) {
    setMessage(error.message);
  } finally {
    setBusy(false);
  }
});

refreshButton.addEventListener('click', () => {
  refreshMails();
});

copyAddressButton.addEventListener('click', async () => {
  if (!session?.address) return;
  await navigator.clipboard.writeText(session.address);
  setMessage('邮箱地址已复制');
});

clearSessionButton.addEventListener('click', () => {
  clearSession();
  setMessage('已清空当前邮箱会话，可以重新创建。');
});

async function refreshMails() {
  if (!session) {
    setMessage('先创建邮箱，再收件。');
    return;
  }

  refreshButton.disabled = true;
  try {
    const data = await api('/api/mails?limit=30&offset=0', {
      headers: authHeaders(),
    });
    renderMails(data.results || [], data.count || 0);
    setMessage(`收件箱已刷新，共 ${data.count || 0} 封`);
  } catch (error) {
    setMessage(error.message);
  } finally {
    refreshButton.disabled = false;
  }
}

async function openMail(mailId, row) {
  if (!session) return;
  activeMailId = mailId;
  document.querySelectorAll('.mail-row').forEach((item) => item.classList.remove('active'));
  row.classList.add('active');
  mailDetail.innerHTML = '<p class="empty-state">正在加载邮件详情...</p>';

  try {
    const mail = await api(`/api/mails/${mailId}`, {
      headers: authHeaders(),
    });
    renderMailDetail(mail);
  } catch (error) {
    mailDetail.innerHTML = `<p class="empty-state">${escapeHtml(error.message)}</p>`;
  }
}

function renderSession() {
  if (!session) {
    mailboxEmpty.classList.remove('hidden');
    mailboxCard.classList.add('hidden');
    refreshButton.disabled = true;
    return;
  }

  mailboxEmpty.classList.add('hidden');
  mailboxCard.classList.remove('hidden');
  refreshButton.disabled = false;
  currentAddress.textContent = session.address;
  currentBackend.textContent = session.backendLabel || session.backendId || 'Default Worker';
}

function renderMails(mails, count) {
  mailList.innerHTML = '';
  if (mails.length === 0) {
    mailList.innerHTML = `<p class="empty-state">${count ? '当前页没有邮件。' : '暂时没收到邮件，刷新看看，Cloudflare 也不是东北快递当场到。'}</p>`;
    mailDetail.innerHTML = '<p class="empty-state">选择一封邮件查看内容。</p>';
    return;
  }

  for (const mail of mails) {
    const row = mailRowTemplate.content.firstElementChild.cloneNode(true);
    const mailId = String(mail.id);
    row.dataset.id = mailId;
    row.querySelector('.mail-subject').textContent = mail.subject || '(无主题)';
    row.querySelector('.mail-meta').textContent = [
      mail.sender || mail.from || '未知发件人',
      formatDate(mail.created_at || mail.date),
    ].filter(Boolean).join(' · ');
    if (activeMailId === mailId) row.classList.add('active');
    row.addEventListener('click', () => openMail(mailId, row));
    mailList.append(row);
  }
}

function renderMailDetail(mail) {
  if (!mail) {
    mailDetail.innerHTML = '<p class="empty-state">邮件不存在或已删除。</p>';
    return;
  }

  const body = mail.text || stripHtml(mail.html || '') || '(无正文)';
  const attachments = Array.isArray(mail.attachments) && mail.attachments.length > 0
    ? `<p class="muted">附件：${mail.attachments.map((item) => escapeHtml(item.filename || 'attachment')).join(', ')}</p>`
    : '';

  mailDetail.innerHTML = `
    <header>
      <h3>${escapeHtml(mail.subject || '(无主题)')}</h3>
      <p class="muted">From: ${escapeHtml(mail.sender || mail.from || '未知发件人')}</p>
      <p class="muted">Time: ${escapeHtml(formatDate(mail.created_at || mail.date) || '未知时间')}</p>
      ${attachments}
    </header>
    <div class="mail-body">${escapeHtml(body)}</div>
  `;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...appAuthHeader(),
      ...(options.headers || {}),
    },
  });
  const contentType = response.headers.get('content-type') || '';
  const body = contentType.includes('application/json')
    ? await response.json()
    : { error: await response.text() };
  if (!response.ok) {
    throw new Error(body.detail || body.error || `请求失败：${response.status}`);
  }
  return body;
}

function authHeaders() {
  return {
    ...appAuthHeader(),
    authorization: `Bearer ${session.jwt}`,
    'x-mail-backend-id': session.backendId,
  };
}

function appAuthHeader() {
  const token = loadAppToken();
  return token ? { 'x-app-auth': token } : {};
}

async function init() {
  try {
    const data = await api('/api/backends');
    backends = data.results || [];
    renderDomainOptions();
    updateAddressPreview();
    migrateSessionBackend();
  } catch (error) {
    setMessage(error.message);
  }

  renderSession();
  if (session) {
    refreshMails();
  }
}

function renderDomainOptions() {
  const selectedDomain = domainInput.value;
  const domains = getVisibleDomains();
  domainInput.innerHTML = '<option value="">请选择域名</option>';

  for (const domain of domains) {
    const option = document.createElement('option');
    option.value = domain;
    option.textContent = domain;
    domainInput.append(option);
  }

  if (domains.includes(selectedDomain)) {
    domainInput.value = selectedDomain;
  } else if (domains.length === 1) {
    domainInput.value = domains[0];
  }
}

function getVisibleDomains() {
  const domains = backends.flatMap((backend) => backend.domains || []);
  return [...new Set(domains.map(normalizeDomain).filter(Boolean))].sort();
}

function composeDomain() {
  const baseDomain = normalizeDomain(domainInput.value);
  const subdomain = normalizeSubdomain(subdomainInput.value);
  if (!baseDomain) return '';
  return subdomain ? `${subdomain}.${baseDomain}` : baseDomain;
}

function composeAddress() {
  const name = normalizeAddressName(nameInput.value) || 'project001';
  const domain = composeDomain() || getVisibleDomains()[0] || 'vmemory.space';
  return `${name}@${domain}`;
}

function updateAddressPreview() {
  addressPreview.textContent = composeAddress();
}

function normalizeSubdomain(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^\.|\.$/g, '')
    .replace(/\s+/g, '');
}

function isValidSubdomain(value) {
  return value.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function normalizeAddressName(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function loadAppToken() {
  return localStorage.getItem(APP_TOKEN_KEY) || '';
}

function saveAppToken(token) {
  if (token) {
    localStorage.setItem(APP_TOKEN_KEY, token);
    return;
  }
  localStorage.removeItem(APP_TOKEN_KEY);
}

function loadSession() {
  try {
    const value = localStorage.getItem(SESSION_KEY);
    return value ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

function saveSession(nextSession) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(nextSession));
}

function clearSession() {
  session = null;
  activeMailId = null;
  localStorage.removeItem(SESSION_KEY);
  mailList.innerHTML = '';
  mailDetail.innerHTML = '<p class="empty-state">选择一封邮件查看内容。</p>';
  renderSession();
}

function migrateSessionBackend() {
  if (!session || session.backendId) return;

  const addressDomain = session.address?.split('@')[1] || '';
  const matched = findBackendByDomain(addressDomain);
  const fallback = matched || (backends.length === 1 ? backends[0] : null);
  if (!fallback) {
    setMessage('旧邮箱会话缺少后端实例，请清空当前邮箱后重新创建。');
    return;
  }

  session = {
    ...session,
    backendId: fallback.id,
    backendLabel: fallback.label,
  };
  saveSession(session);
}

function findBackendByDomain(domain) {
  const normalized = normalizeDomain(domain);
  if (!normalized) return null;
  return backends
    .filter((backend) => backend.domains?.length)
    .sort((a, b) => longestDomainLength(b) - longestDomainLength(a))
    .find((backend) => backend.domains.some((item) => {
      const baseDomain = normalizeDomain(item);
      return normalized === baseDomain || normalized.endsWith(`.${baseDomain}`);
    })) || null;
}

function normalizeDomain(value) {
  return String(value || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
}

function longestDomainLength(backend) {
  return (backend.domains || []).reduce((max, domain) => Math.max(max, normalizeDomain(domain).length), 0);
}

function setMessage(message) {
  createMessage.textContent = message || '';
}

function setBusy(isBusy) {
  form.querySelector('button[type="submit"]').disabled = isBusy;
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function stripHtml(value) {
  const doc = new DOMParser().parseFromString(value, 'text/html');
  return doc.body.textContent || '';
}
