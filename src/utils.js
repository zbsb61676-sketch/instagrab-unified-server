const crypto = require('crypto');

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function generateLicenseKey(prefix = 'IGPRO') {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(12);
  const seg = (i) => Array.from(bytes.slice(i, i + 4), (b) => chars[b % chars.length]).join('');
  return `${prefix}-${seg(0)}-${seg(4)}-${seg(8)}`;
}

function maskKey(key) {
  if (!key || key.length <= 8) return '****';
  return `${key.slice(0, 5)}-****-****-${key.slice(-4)}`;
}

function signToken(secret, payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(secret, token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  if (!safeEqual(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (parsed.exp && Number(parsed.exp) < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > -1) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function sendTelegramMessage(config, chatId, text, replyMarkup = null) {
  if (!config.telegramBotToken || !chatId) return false;
  const body = { chat_id: String(chatId), text: String(text) };
  if (replyMarkup) body.reply_markup = replyMarkup;
  try {
    const r = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function sendLicenseEmail(config, { to, licenseKey, invoiceId, amountLabel, method }) {
  if (!config.resendApiKey || !to) return false;
  const safeKey = escapeHtml(licenseKey);
  const safeInv = escapeHtml(invoiceId);
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `ig-lic-${invoiceId}`,
      },
      body: JSON.stringify({
        from: config.emailFrom,
        to: [to],
        reply_to: config.emailReplyTo || undefined,
        subject: `Your InstaGrab PRO License Key (${safeInv})`,
        html: `<div style="font-family:Inter,Segoe UI,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#0f172a">
          <h2>Thank you for upgrading to InstaGrab PRO!</h2>
          <p>Order: <strong>${safeInv}</strong> (${escapeHtml(method)} &bull; ${escapeHtml(amountLabel)})</p>
          <p style="background:#f1f5f9;padding:14px;border-radius:8px;font-family:monospace;font-size:18px;font-weight:700;text-align:center">${safeKey}</p>
          <p>Activate this key inside the InstaGrab browser extension or Android app (<strong>PRO</strong> tab). Valid on up to 2 devices.</p>
        </div>`,
        text: `Thank you for upgrading to InstaGrab PRO!\nOrder: ${invoiceId} (${method} - ${amountLabel})\nLicense Key: ${licenseKey}`,
      }),
      signal: AbortSignal.timeout(8000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

function generateOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

function hashOtp(otp, secret) {
  return crypto
    .createHash('sha256')
    .update(`${String(secret || '')}:${String(otp || '').trim()}`)
    .digest('hex');
}

async function sendPartnerVerificationEmail(config, { to, name, verifyUrl, idempotencyKey }) {
  if (!config.resendApiKey || !config.emailFrom || !to) {
    return { sent: false, reason: 'EMAIL_NOT_CONFIGURED' };
  }
  const safeName = escapeHtml(name || 'Partner');
  const safeUrl = escapeHtml(verifyUrl);
  const headers = {
    Authorization: `Bearer ${config.resendApiKey}`,
    'Content-Type': 'application/json',
  };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        from: config.emailFrom,
        to: [to],
        reply_to: config.emailReplyTo || undefined,
        subject: 'Verify your InstaGrab Partner email',
        html: `<div style="font-family:Inter,-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#0f172a;background:#f8fafc;">
          <div style="background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;">
            <h2 style="margin:0 0 10px;font-size:20px;">Verify your InstaGrab Partner email</h2>
            <p style="margin:0 0 18px;color:#475569;font-size:14px;line-height:1.5;">
              Hi ${safeName}, confirm your email address to activate real commission payouts and protect your InstaGrab Partner account.
            </p>
            <a href="${safeUrl}" style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 20px;border-radius:8px;">
              Verify Email Address
            </a>
            <p style="margin:18px 0 0;color:#64748b;font-size:12px;line-height:1.5;">
              This link expires in 24 hours. If you didn't sign up for InstaGrab Partners, you can safely ignore this email.
            </p>
          </div>
        </div>`,
        text: `Hi ${name || 'Partner'}, verify your InstaGrab Partner email here (expires in 24h): ${verifyUrl}`,
      }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      return { sent: false, status: r.status, error: data.message || `HTTP ${r.status}` };
    }
    return { sent: true, id: data.id || null };
  } catch (err) {
    return { sent: false, error: err.message };
  }
}

module.exports = {
  safeEqual,
  generateLicenseKey,
  maskKey,
  signToken,
  verifyToken,
  parseCookies,
  escapeHtml,
  generateOtp,
  hashOtp,
  sendTelegramMessage,
  sendLicenseEmail,
  sendPartnerVerificationEmail,
};
