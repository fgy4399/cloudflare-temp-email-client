import 'dotenv/config';

import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = Number(process.env.PORT || 3000);
const backends = loadBackends();
const appAccessToken = String(process.env.APP_ACCESS_TOKEN || '').trim();
const rateLimitWindowMs = Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000);
const rateLimitMax = Number(process.env.RATE_LIMIT_MAX || 30);
const workerFetchTimeoutMs = Number(process.env.WORKER_FETCH_TIMEOUT_MS || 15_000);
const rateLimitBuckets = new Map();

app.use(express.json({ limit: '128kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    configured: backends.length > 0,
    backendCount: backends.length,
  });
});

app.get('/api/backends', (_req, res) => {
  res.json({
    results: backends.map(toPublicBackend),
  });
});

app.use('/api', requireAppAccessToken);
app.use('/api', rateLimitByClient);

app.post('/api/addresses', async (req, res) => {
  if (!ensureConfigured(res)) return;

  const { name, domain, enablePrefix = false } = req.body || {};
  if (!isSafeAddressName(name)) {
    res.status(400).json({ error: 'name must be 1-64 chars and contain only lowercase letters and numbers' });
    return;
  }
  if (!isValidDomain(domain)) {
    res.status(400).json({ error: 'domain must be a valid domain, for example team.example.com' });
    return;
  }

  const backend = resolveBackendByDomain(domain);
  if (!backend) {
    res.status(400).json({
      error: 'mail backend not found',
      detail: `No backend matches ${normalizeDomain(domain)}. Add its base domain to MAIL_BACKENDS.domains or choose a backend manually.`,
      availableBackends: backends.map(toPublicBackend),
    });
    return;
  }

  try {
    const result = await workerFetch(backend, '/admin/new_address', {
      method: 'POST',
      headers: adminHeaders(backend),
      body: JSON.stringify({
        name,
        domain: domain.toLowerCase(),
        enablePrefix: Boolean(enablePrefix),
      }),
    });
    res.status(result.status).json({
      ...result.body,
      backendId: backend.id,
      backendLabel: backend.label,
    });
  } catch (error) {
    res.status(502).json({ error: error.message || 'failed to create address' });
  }
});

app.get('/api/mails', async (req, res) => {
  if (!ensureConfigured(res)) return;

  const backend = resolveBackend(req.get('x-mail-backend-id') || req.query.backendId);
  if (!backend) {
    res.status(400).json({
      error: 'mail backend not found',
      detail: 'The mailbox session does not contain a valid backendId. Recreate the mailbox or choose the correct backend.',
      availableBackends: backends.map(toPublicBackend),
    });
    return;
  }

  const jwt = getBearerToken(req);
  if (!jwt) {
    res.status(401).json({ error: 'missing mailbox token' });
    return;
  }

  const limit = clampInt(req.query.limit, 20, 1, 100);
  const offset = clampInt(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER);

  try {
    const result = await workerFetch(backend, `/api/parsed_mails?limit=${limit}&offset=${offset}`, {
      headers: mailboxHeaders(backend, jwt),
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    res.status(502).json({ error: error.message || 'failed to fetch mails' });
  }
});

app.get('/api/mails/:mailId', async (req, res) => {
  if (!ensureConfigured(res)) return;

  const backend = resolveBackend(req.get('x-mail-backend-id') || req.query.backendId);
  if (!backend) {
    res.status(400).json({
      error: 'mail backend not found',
      detail: 'The mailbox session does not contain a valid backendId. Recreate the mailbox or choose the correct backend.',
      availableBackends: backends.map(toPublicBackend),
    });
    return;
  }

  const jwt = getBearerToken(req);
  if (!jwt) {
    res.status(401).json({ error: 'missing mailbox token' });
    return;
  }

  const mailId = String(req.params.mailId || '').trim();
  if (!/^\d+$/.test(mailId)) {
    res.status(400).json({ error: 'mailId must be numeric' });
    return;
  }

  try {
    const result = await workerFetch(backend, `/api/parsed_mail/${mailId}`, {
      headers: mailboxHeaders(backend, jwt),
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    res.status(502).json({ error: error.message || 'failed to fetch mail detail' });
  }
});

app.listen(port, () => {
  console.log(`Subdomain mail client listening on http://localhost:${port}`);
  if (backends.length === 0) {
    console.warn('Missing MAIL_BACKENDS or legacy CLOUDFLARE_TEMP_EMAIL_API_BASE/CLOUDFLARE_TEMP_EMAIL_ADMIN_AUTH. Copy .env.example to .env and fill them.');
  }
});

function normalizeBaseUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function requireAppAccessToken(req, res, next) {
  if (!appAccessToken) {
    res.status(500).json({
      error: 'app access token is not configured',
      detail: 'Set APP_ACCESS_TOKEN in .env before using API endpoints',
    });
    return;
  }

  const providedToken = req.get('x-app-auth') || getBearerToken(req);
  if (providedToken !== appAccessToken) {
    res.status(401).json({ error: 'invalid app access token' });
    return;
  }

  next();
}

function rateLimitByClient(req, res, next) {
  const clientKey = `${getClientIp(req)}|${req.path}`;
  const now = Date.now();
  const bucket = rateLimitBuckets.get(clientKey);

  if (!bucket || now >= bucket.resetAt) {
    rateLimitBuckets.set(clientKey, {
      count: 1,
      resetAt: now + rateLimitWindowMs,
    });
    next();
    return;
  }

  bucket.count += 1;
  if (bucket.count > rateLimitMax) {
    res.status(429).json({
      error: 'rate limit exceeded',
      retryAfterMs: Math.max(bucket.resetAt - now, 0),
    });
    return;
  }

  next();
}

function getClientIp(req) {
  return req.get('cf-connecting-ip')
    || req.get('x-forwarded-for')?.split(',')[0]?.trim()
    || req.ip
    || 'unknown';
}

function ensureConfigured(res) {
  if (backends.length > 0) return true;
  res.status(500).json({
    error: 'server is not configured',
    detail: 'Set MAIL_BACKENDS or CLOUDFLARE_TEMP_EMAIL_API_BASE/CLOUDFLARE_TEMP_EMAIL_ADMIN_AUTH in .env',
  });
  return false;
}

function adminHeaders(backend) {
  const headers = {
    'content-type': 'application/json',
    'x-admin-auth': backend.adminAuth,
  };
  if (backend.customAuth) headers['x-custom-auth'] = backend.customAuth;
  return headers;
}

function mailboxHeaders(backend, jwt) {
  const headers = {
    authorization: `Bearer ${jwt}`,
  };
  if (backend.customAuth) headers['x-custom-auth'] = backend.customAuth;
  return headers;
}

function getBearerToken(req) {
  const header = req.get('authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || '';
}

async function workerFetch(backend, route, init) {
  const signal = AbortSignal.timeout(workerFetchTimeoutMs);
  const response = await fetch(`${backend.apiBase}${route}`, {
    ...init,
    signal,
  });
  const contentType = response.headers.get('content-type') || '';
  const body = contentType.includes('application/json')
    ? await response.json()
    : { error: await response.text() };
  return {
    status: response.status,
    body,
  };
}

function loadBackends() {
  const configured = parseBackendsJson(process.env.MAIL_BACKENDS);
  if (configured.length > 0) return configured;

  const legacyBackend = normalizeBackend({
    id: 'default',
    label: 'Default Worker',
    apiBase: process.env.CLOUDFLARE_TEMP_EMAIL_API_BASE,
    adminAuth: process.env.CLOUDFLARE_TEMP_EMAIL_ADMIN_AUTH,
    customAuth: process.env.CLOUDFLARE_TEMP_EMAIL_CUSTOM_AUTH,
    domains: process.env.CLOUDFLARE_TEMP_EMAIL_DOMAINS
      ? process.env.CLOUDFLARE_TEMP_EMAIL_DOMAINS.split(',')
      : [],
  });
  return legacyBackend ? [legacyBackend] : [];
}

function parseBackendsJson(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      console.error('MAIL_BACKENDS must be a JSON array');
      return [];
    }
    return parsed.map(normalizeBackend).filter(Boolean);
  } catch (error) {
    console.error('Failed to parse MAIL_BACKENDS', error);
    return [];
  }
}

function normalizeBackend(raw) {
  const id = String(raw?.id || '').trim();
  const label = String(raw?.label || id || '').trim();
  const apiBase = normalizeBaseUrl(raw?.apiBase);
  const adminAuth = String(raw?.adminAuth || '').trim();
  const customAuth = String(raw?.customAuth || '').trim();
  const domains = Array.isArray(raw?.domains)
    ? raw.domains.map(normalizeDomain).filter(Boolean)
    : [];

  if (!id || !apiBase || !adminAuth) return null;
  return {
    id,
    label: label || id,
    apiBase,
    adminAuth,
    customAuth,
    domains,
  };
}

function toPublicBackend(backend) {
  return {
    id: backend.id,
    label: backend.label,
    domains: backend.domains,
  };
}

function resolveBackendByDomain(domain) {
  const normalizedDomain = normalizeDomain(domain);
  if (!normalizedDomain) return null;

  const matched = backends
    .filter((backend) => backend.domains.length > 0)
    .sort((a, b) => longestDomainLength(b) - longestDomainLength(a))
    .find((backend) => backend.domains.some((item) => isDomainOrSubdomain(normalizedDomain, item)));
  if (matched) return matched;

  const unscopedBackends = backends.filter((backend) => backend.domains.length === 0);
  return unscopedBackends.length === 1 ? unscopedBackends[0] : null;
}

function resolveBackend(backendId, domain) {
  const id = String(backendId || '').trim();
  if (id && id !== 'auto') {
    return backends.find((backend) => backend.id === id) || null;
  }

  const normalizedDomain = normalizeDomain(domain);
  if (normalizedDomain) {
    const matched = backends
      .filter((backend) => backend.domains.length > 0)
      .sort((a, b) => longestDomainLength(b) - longestDomainLength(a))
      .find((backend) => backend.domains.some((item) => isDomainOrSubdomain(normalizedDomain, item)));
    if (matched) return matched;
  }

  return backends.length === 1 ? backends[0] : null;
}

function normalizeDomain(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/^\.+|\.+$/g, '') : '';
}

function isDomainOrSubdomain(domain, baseDomain) {
  return domain === baseDomain || domain.endsWith(`.${baseDomain}`);
}

function longestDomainLength(backend) {
  return backend.domains.reduce((max, domain) => Math.max(max, domain.length), 0);
}

function isSafeAddressName(value) {
  return typeof value === 'string'
    && value.length >= 1
    && value.length <= 64
    && /^[a-z0-9]+$/.test(value);
}

function isValidDomain(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  if (normalized.length < 3 || normalized.length > 253) return false;
  const labels = normalized.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}
