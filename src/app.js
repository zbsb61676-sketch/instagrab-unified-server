const crypto = require('crypto');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const QRCode = require('qrcode');
const {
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
} = require('./utils');
const { scanPendingTronInvoices } = require('./usdtScanner');

const ADMIN_COOKIE = 'ig_unified_admin';

function normalizeZapStatus(payload) {
  // NEVER trust outer payload.status (API envelope success) — read inner payment status only!
  const raw =
    payload?.payment_status ??
    payload?.txn_status ??
    payload?.data?.payment_status ??
    payload?.data?.txn_status ??
    payload?.data?.status ??
    payload?.result?.payment_status ??
    payload?.result?.status ??
    '';
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'success' || s === 'paid' || s === 'completed') return 'success';
  if (['failed', 'failure', 'cancelled', 'canceled', 'expired', 'timeout'].includes(s)) return 'failed';
  return 'pending';
}

function createApp(config, pool = null) {
  const app = express();
  const publicDir = path.join(__dirname, '..', 'public');

  app.set('trust proxy', 1);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
    })
  );
  app.use(express.json({ limit: '150kb' }));
  app.use('/static', express.static(publicDir));

  function isAdminAuthed(req) {
    const auth = req.get('authorization') || '';
    if (auth.startsWith('Bearer ') && config.adminApiKey && safeEqual(auth.slice(7).trim(), config.adminApiKey)) {
      return true;
    }
    const cookies = parseCookies(req);
    const verified = verifyToken(config.sessionSecret, cookies[ADMIN_COOKIE]);
    return Boolean(verified && verified.admin === true);
  }

  function requireAdmin(req, res, next) {
    if (!config.adminApiKey && !config.adminPanelPassword) {
      return res.status(503).json({ error: 'NOT_CONFIGURED' });
    }
    if (!isAdminAuthed(req)) return res.status(401).json({ error: 'UNAUTHORIZED' });
    return next();
  }

  async function mintLicenseInDb({ invoiceId, source, buyerEmail, network, amountLabel }) {
    if (!pool) return null;
    const existing = await pool.query('SELECT license_key FROM instagrab.licenses WHERE invoice_id = $1 LIMIT 1', [invoiceId]);
    if (existing.rowCount > 0) return existing.rows[0].license_key;
    const key = generateLicenseKey('IGPRO');
    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO instagrab.licenses (license_key, invoice_id, source, plan, buyer_email, payment_network, payment_amount, payment_fiat, max_devices, revoked, created_at, updated_at)
       VALUES ($1,$2,$3,'lifetime',$4,$5,$6,$6,2,0,$7,$7)`,
      [key, invoiceId, source, buyerEmail || null, network, amountLabel, now]
    );
    return key;
  }

  async function confirmZapOrder(orderId) {
    if (!pool) return { found: false, status: 'db_unavailable' };
    const ordRes = await pool.query('SELECT * FROM instagrab.zapupi_orders WHERE order_id = $1', [orderId]);
    if (ordRes.rowCount === 0) return { found: false, status: 'not_found' };
    const order = ordRes.rows[0];
    if (order.status === 'paid' && order.license_key) {
      return { found: true, status: 'paid', order, licenseKey: order.license_key };
    }
    if (!config.zapupiApiKey) {
      return { found: true, status: order.status, order, licenseKey: null };
    }
    try {
      const r = await fetch('https://pay.zapupi.com/api/order-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': config.zapupiApiKey },
        body: JSON.stringify({ zap_key: config.zapupiApiKey, order_id: orderId }),
        signal: AbortSignal.timeout(8000),
      });
      const payload = await r.json().catch(() => ({}));
      const d = payload?.data || payload?.result || payload || {};
      const st = normalizeZapStatus(payload);
      const utr = String(d?.utr ?? payload?.utr ?? '').trim();
      const now = new Date().toISOString();
      if (st === 'failed') {
        await pool.query("UPDATE instagrab.zapupi_orders SET status='failed', updated_at=$2 WHERE order_id=$1 AND status='pending'", [orderId, now]);
        return { found: true, status: 'failed', order, licenseKey: null };
      }
      if (st !== 'success' || utr.length < 6) {
        return { found: true, status: 'pending', order, licenseKey: null };
      }
      const key = await mintLicenseInDb({
        invoiceId: orderId,
        source: 'zapupi',
        buyerEmail: order.buyer_email,
        network: 'UPI',
        amountLabel: `${order.amount} INR`,
      });
      await pool.query(
        "UPDATE instagrab.zapupi_orders SET status='paid', utr=$2, license_key=$3, paid_at=COALESCE(paid_at,$4), updated_at=$4 WHERE order_id=$1",
        [orderId, utr, key, now]
      );
      if (order.buyer_email) {
        sendLicenseEmail(config, {
          to: order.buyer_email,
          licenseKey: key,
          invoiceId: orderId,
          amountLabel: `₹${order.amount}`,
          method: 'UPI',
        }).catch(() => {});
      }
      sendTelegramMessage(
        config,
        config.telegramAdminChatId,
        `New InstaGrab PRO UPI Sale!\nOrder: ${orderId}\nAmount: ₹${order.amount}\nUTR: ${utr}\nKey: ${key}`
      ).catch(() => {});
      return { found: true, status: 'paid', order: { ...order, utr, status: 'paid', license_key: key }, licenseKey: key };
    } catch {
      return { found: true, status: order.status, order, licenseKey: null };
    }
  }

  // ===== 1. HEALTH & STATUS =====
  app.get('/health', (_req, res) => {
    const networks = [
      config.bscWallet ? { network: 'BEP20', healthy: true } : null,
      config.aptosWallet ? { network: 'APTOS', healthy: true } : null,
      config.tronWallet ? { network: 'TRC20', healthy: true } : null,
      config.ethWallet || config.bscWallet ? { network: 'ERC20', healthy: true } : null,
    ].filter(Boolean);
    res.json({
      service: 'instagrab-unified-server',
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      database: pool ? 'postgres' : 'not_configured',
      networks,
      modules: {
        core: true,
        mobile: true,
        receipts: true,
        rewards: true,
        admin: Boolean(config.adminPanelPassword || config.adminApiKey),
        pay: Boolean(config.tronWallet),
        affiliate: true,
      },
      integrations: {
        zapupi: Boolean(config.zapupiApiKey),
        email: Boolean(config.resendApiKey),
        telegram: Boolean(config.telegramBotToken),
      },
    });
  });

  app.get('/status', (_req, res) => res.sendFile(path.join(publicDir, 'status.html')));
  app.get('/status/data', async (_req, res) => {
    let dbOk = false;
    if (pool) {
      try {
        await pool.query('SELECT 1');
        dbOk = true;
      } catch {}
    }
    const components = [
      { id: 'backend', name: 'Unified API & Website', status: dbOk ? 'operational' : 'degraded', detail: dbOk ? 'Supabase Postgres connected' : 'Database unreachable' },
      { id: 'zapupi', name: 'UPI Checkout (ZapUPI)', status: config.zapupiApiKey ? 'operational' : 'degraded', detail: config.zapupiApiKey ? 'Server-verified API configured' : 'API key missing' },
      { id: 'email', name: 'Email Delivery (Resend)', status: config.resendApiKey ? 'operational' : 'degraded', detail: config.resendApiKey ? config.emailFrom : 'Not configured' },
      { id: 'telegram', name: 'Telegram Bot (@' + config.telegramBotUsername + ')', status: config.telegramBotToken ? 'operational' : 'degraded', detail: config.telegramBotToken ? 'Bot & alerts configured' : 'Token missing' },
      { id: 'usdt', name: 'USDT Checkout Wallets', status: config.tronWallet ? 'operational' : 'degraded', detail: config.tronWallet ? 'TRC20 / BEP20 / ERC20 / APTOS ready' : 'No wallet configured' },
    ];
    const overall = components.every((c) => c.status === 'operational') ? 'operational' : 'degraded';
    res.json({ overall, checkedAt: new Date().toISOString(), components });
  });

  // ===== 2. LANDING, SEO, DOWNLOADS & PORTAL =====
  app.get('/', (_req, res) => res.sendFile(path.join(publicDir, 'landing.html')));
  app.get('/privacy', (_req, res) => res.sendFile(path.join(publicDir, 'privacy.html')));
  app.get('/portal', (_req, res) => res.sendFile(path.join(publicDir, 'portal.html')));
  app.get('/robots.txt', (_req, res) => res.type('text/plain').sendFile(path.join(publicDir, 'robots.txt')));
  app.get('/sitemap.xml', (_req, res) => res.type('application/xml').sendFile(path.join(publicDir, 'sitemap.xml')));
  app.get('/download', (_req, res) => res.download(path.join(publicDir, 'downloads', 'instagrab-v1.3.0.zip'), 'instagrab-v1.3.0.zip'));
  app.get('/download/android', (_req, res) => {
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    return res.download(path.join(publicDir, 'downloads', 'InstaGrab.apk'), 'InstaGrab.apk');
  });

  // ===== 3. EXTENSION CONFIG, SOCIAL PROOF & LICENSES =====
  app.get('/ext/config', (_req, res) => {
    res.json({
      config: {
        productSlug: 'instagrab-pro',
        priceLabel: `₹${config.priceInr}`,
        latestVersion: '1.3.0',
        minVersion: '1.0.2',
        usdtEnabled: Boolean(config.tronWallet),
        upiEnabled: Boolean(config.zapupiApiKey),
        upiUrl: `${config.publicBaseUrl}/zapupi/pay`,
        buyUrl: `${config.publicBaseUrl}/pay/usdt`,
      },
    });
  });

  app.get('/ext/social-proof', async (_req, res) => {
    if (!pool) return res.json({ status: 'ok', activeLicenses: 0 });
    try {
      const r = await pool.query('SELECT COUNT(*)::int AS cnt FROM instagrab.licenses WHERE revoked = 0');
      return res.json({ status: 'ok', activeLicenses: r.rows[0]?.cnt || 0 });
    } catch {
      return res.json({ status: 'ok', activeLicenses: 0 });
    }
  });

  app.post('/ext/ref-click', (_req, res) => res.json({ ok: true }));

  app.get('/licenses/check', async (req, res) => {
    const key = String(req.query?.key || '').trim().toUpperCase();
    if (key.length < 4) return res.status(400).json({ valid: false, message: 'Enter a valid IGPRO license key.' });
    if (!pool) return res.status(503).json({ valid: false, message: 'Database not configured.' });
    const r = await pool.query('SELECT * FROM instagrab.licenses WHERE license_key = $1', [key]);
    if (r.rowCount === 0) return res.status(404).json({ valid: false, revoked: false, message: 'License key not found.' });
    const rec = r.rows[0];
    const c = await pool.query('SELECT COUNT(*)::int AS cnt FROM instagrab.license_activations WHERE license_key = $1', [key]);
    const used = c.rows[0]?.cnt || 0;
    if (rec.revoked) {
      return res.json({ valid: false, revoked: true, deviceCount: used, maxDevices: Number(rec.max_devices || 2), message: 'This license key has been revoked.' });
    }
    return res.json({
      valid: true,
      revoked: false,
      plan: rec.plan || 'lifetime',
      deviceCount: used,
      maxDevices: Number(rec.max_devices || 2),
      message: `Active ${rec.plan || 'lifetime'} license (${used}/${rec.max_devices || 2} devices used).`,
    });
  });

  app.post('/licenses/verify', async (req, res) => {
    const key = String(req.body?.key || '').trim().toUpperCase();
    const deviceId = String(req.body?.deviceId || '').trim();
    const deviceLabel = String(req.body?.deviceLabel || '').trim() || null;
    const extVer = String(req.body?.extensionVersion || '').trim() || null;
    if (key.length < 4) return res.status(400).json({ valid: false, message: 'Enter a valid license key.' });
    if (!pool) return res.status(503).json({ valid: false, message: 'Database not configured.' });
    const r = await pool.query('SELECT * FROM instagrab.licenses WHERE license_key = $1', [key]);
    if (r.rowCount === 0) return res.status(401).json({ valid: false, code: 'INVALID_KEY', message: 'Invalid or unpaid license key.' });
    const rec = r.rows[0];
    if (rec.revoked) return res.status(403).json({ valid: false, code: 'LICENSE_REVOKED', message: 'This license key has been revoked.' });
    const maxDevices = Number(rec.max_devices || 2);
    const now = new Date().toISOString();
    let countRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM instagrab.license_activations WHERE license_key = $1', [key]);
    let deviceCount = countRes.rows[0]?.cnt || 0;
    if (deviceId) {
      const ex = await pool.query('SELECT device_id FROM instagrab.license_activations WHERE license_key=$1 AND device_id=$2', [key, deviceId]);
      if (ex.rowCount > 0) {
        await pool.query('UPDATE instagrab.license_activations SET device_label=COALESCE($3,device_label), extension_version=COALESCE($4,extension_version), last_seen_at=$5 WHERE license_key=$1 AND device_id=$2', [key, deviceId, deviceLabel, extVer, now]);
      } else if (deviceCount >= maxDevices) {
        return res.status(403).json({ valid: false, code: 'DEVICE_LIMIT_REACHED', deviceCount, maxDevices, message: `Device limit reached (${deviceCount}/${maxDevices}).` });
      } else {
        await pool.query('INSERT INTO instagrab.license_activations (license_key, device_id, device_label, extension_version, activated_at, last_seen_at) VALUES ($1,$2,$3,$4,$5,$5)', [key, deviceId, deviceLabel, extVer, now]);
        deviceCount += 1;
      }
    }
    const token = signToken(config.sessionSecret, { keyMasked: maskKey(key), deviceId: deviceId || null, plan: rec.plan || 'lifetime', exp: Date.now() + 7 * 86400000 });
    return res.json({ valid: true, plan: rec.plan || 'lifetime', deviceCount, maxDevices, token, message: 'License key verified! InstaGrab PRO unlocked.' });
  });

  app.post('/licenses/deactivate', async (req, res) => {
    const key = String(req.body?.key || '').trim().toUpperCase();
    const deviceId = String(req.body?.deviceId || '').trim();
    if (!pool || !key || !deviceId) return res.json({ deactivated: false, deviceCount: 0 });
    const del = await pool.query('DELETE FROM instagrab.license_activations WHERE license_key=$1 AND device_id=$2', [key, deviceId]);
    const c = await pool.query('SELECT COUNT(*)::int AS cnt FROM instagrab.license_activations WHERE license_key=$1', [key]);
    return res.json({ deactivated: del.rowCount > 0, deviceCount: c.rows[0]?.cnt || 0, message: del.rowCount > 0 ? 'Device seat released.' : 'Device not found on this key.' });
  });

  // Buyer self-serve portal lookup
  app.post('/portal/lookup', async (req, res) => {
    if (!pool) return res.status(503).json({ error: 'DATABASE_NOT_CONFIGURED' });
    const invoiceId = String(req.body?.invoiceId || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!invoiceId || !email) return res.status(400).json({ message: 'Enter both Order ID and buyer email.' });
    const r = await pool.query('SELECT * FROM instagrab.licenses WHERE invoice_id=$1 AND LOWER(buyer_email)=$2 LIMIT 1', [invoiceId, email]);
    if (r.rowCount === 0) return res.status(404).json({ message: 'No matching license found for that Order ID and email.' });
    const lic = r.rows[0];
    const devs = await pool.query('SELECT device_id, device_label, extension_version, last_seen_at FROM instagrab.license_activations WHERE license_key=$1 ORDER BY last_seen_at DESC', [lic.license_key]);
    return res.json({
      license: { key: lic.license_key, plan: lic.plan, revoked: Boolean(lic.revoked), maxDevices: Number(lic.max_devices || 2), invoiceId: lic.invoice_id },
      devices: devs.rows,
    });
  });

  // ===== 4. ZAPUPI REAL CHECKOUT (/zapupi/* & /pay/upi) =====
  app.get(['/zapupi/pay', '/pay/upi'], (_req, res) => res.sendFile(path.join(publicDir, 'zapupi-pay.html')));
  app.get('/zapupi/callback', (_req, res) => res.sendFile(path.join(publicDir, 'zapupi-callback.html')));
  app.get('/zapupi/info', (_req, res) => res.json({ enabled: Boolean(config.zapupiApiKey), priceInr: config.priceInr, productTitle: 'InstaGrab PRO (Lifetime)' }));

  app.post('/zapupi/create-order', async (req, res) => {
    if (!config.zapupiApiKey) return res.status(503).json({ message: 'ZAPUPI_API_KEY not configured.' });
    if (!pool) return res.status(503).json({ message: 'DATABASE_URL not configured.' });
    const orderId = `IGUPI${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const amount = Number(config.priceInr).toFixed(2);
    const email = String(req.body?.email || '').trim().toLowerCase() || null;
    const mobile = String(req.body?.mobile || '').trim();
    const refCode = String(req.body?.refCode || '').trim().toUpperCase() || null;
    const redirectUrl = `${config.publicBaseUrl}/zapupi/callback?order_id=${encodeURIComponent(orderId)}`;
    const body = { zap_key: config.zapupiApiKey, order_id: orderId, amount: Number(amount), redirect_url: redirectUrl };
    if (/^\d{10}$/.test(mobile)) body.customer_mobile = mobile;
    try {
      const apiRes = await fetch('https://pay.zapupi.com/api/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': config.zapupiApiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
      const data = await apiRes.json().catch(() => ({}));
      const paymentUrl = data?.payment_url || data?.result?.payment_url || data?.data?.payment_url || null;
      if (!apiRes.ok || !paymentUrl) return res.status(502).json({ message: data?.message || 'Could not start UPI payment.' });
      const now = new Date().toISOString();
      await pool.query(
        `INSERT INTO instagrab.zapupi_orders (order_id, txn_id, amount, status, buyer_email, payment_url, created_at, updated_at, ref_code)
         VALUES ($1,$2,$3,'pending',$4,$5,$6,$6,$7)`,
        [orderId, data?.txn_id || data?.data?.txn_id || null, amount, email, paymentUrl, now, refCode]
      );
      return res.status(201).json({ orderId, amount, paymentUrl });
    } catch (e) {
      return res.status(502).json({ message: e.message || 'UPI gateway unreachable.' });
    }
  });

  app.get('/zapupi/status/:orderId', async (req, res) => {
    const orderId = String(req.params.orderId || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 64);
    const result = await confirmZapOrder(orderId);
    if (!result.found) return res.status(404).json({ error: 'NOT_FOUND' });
    return res.json({
      orderId,
      status: result.status,
      amount: result.order?.amount || null,
      utr: result.status === 'paid' ? result.order?.utr || null : null,
      licenseKey: result.status === 'paid' ? result.licenseKey : null,
    });
  });

  app.post('/webhooks/zapupi', async (req, res) => {
    const orderId = String(req.body?.order_id || req.query?.order_id || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 64);
    if (orderId) await confirmZapOrder(orderId).catch(() => {});
    return res.status(200).json({ ok: true });
  });

  // ===== 5. MOBILE BACKEND (/mobile/app/*) =====
  app.get('/mobile/app/config', async (_req, res) => {
    if (!pool) return res.json({ config: { latestVersion: '1.3.0', minVersion: '1.0.0', apkUrl: `${config.publicBaseUrl}/download/android`, priceLabel: `₹${config.priceInr}` } });
    const r = await pool.query('SELECT * FROM mobile.app_config WHERE id = 1');
    const c = r.rows[0] || {};
    return res.json({
      config: {
        latestVersion: c.latest_version || '1.3.0',
        minVersion: c.min_version || '1.0.0',
        apkUrl: c.apk_url || `${config.publicBaseUrl}/download/android`,
        releaseNotes: c.release_notes || '',
        maintenanceMode: Boolean(c.maintenance_mode),
        priceLabel: c.price_label || `₹${config.priceInr}`,
        ghostModeEnabled: Boolean(c.ghost_mode_enabled ?? 1),
      },
    });
  });

  app.post('/mobile/app/register', async (req, res) => {
    if (!pool || !req.body?.deviceId) return res.json({ ok: false });
    await pool.query(
      `INSERT INTO mobile.devices (device_id, platform, app_version, is_pro, last_seen_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (device_id) DO UPDATE SET platform=EXCLUDED.platform, app_version=EXCLUDED.app_version, is_pro=EXCLUDED.is_pro, last_seen_at=EXCLUDED.last_seen_at`,
      [String(req.body.deviceId).slice(0, 128), String(req.body.platform || 'android').slice(0, 24), String(req.body.appVersion || '1.0.0').slice(0, 24), req.body.isPro ? 1 : 0, new Date().toISOString()]
    ).catch(() => {});
    return res.json({ ok: true });
  });

  app.post('/mobile/app/report', async (req, res) => {
    if (!pool) return res.status(202).json({ accepted: true });
    await pool.query(
      `INSERT INTO mobile.error_reports (id, feature, message, app_version, platform, resolved, created_at) VALUES ($1,$2,$3,$4,$5,0,$6)`,
      [crypto.randomUUID(), String(req.body?.feature || 'app').slice(0, 64), String(req.body?.message || '').slice(0, 500), String(req.body?.appVersion || '').slice(0, 24), String(req.body?.platform || 'android').slice(0, 24), new Date().toISOString()]
    ).catch(() => {});
    return res.status(202).json({ accepted: true });
  });

  // ===== 6. EXACT ORIGINAL USDT CHECKOUT (/buy/:slug, /pay/usdt, /pay/:id, /pay/:id/qr, /pay/:id/verify) =====
  const USDT_NETWORKS = {
    APTOS: {
      code: 'APTOS',
      name: 'Aptos Mainnet (USDt)',
      label: 'Aptos',
      subtitle: 'Native USDt',
      badge: 'Instant · ~$0.001',
      note: '1 confirm (BFT finality)',
      contractAddress: '0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b',
      decimals: 6,
      requiredConfirmations: 1,
      chainIdHex: null,
      explorerBaseUrl: 'https://explorer.aptoslabs.com/txn/',
      apiUrl: 'https://api.mainnet.aptoslabs.com/v1',
      wallet: () => config.aptosWallet,
    },
    BEP20: {
      code: 'BEP20',
      name: 'BNB Smart Chain (BEP-20)',
      label: 'BEP-20',
      subtitle: 'BNB Smart Chain',
      badge: 'Low fee',
      note: '~$0.01–$0.05 · 15 confirms',
      contractAddress: '0x55d398326f99059ff775485246999027b3197955',
      decimals: 18,
      requiredConfirmations: 15,
      chainIdHex: '0x38',
      explorerBaseUrl: 'https://bscscan.com/tx/',
      rpcUrl: 'https://bsc-rpc.publicnode.com',
      wallet: () => config.bscWallet,
    },
    TRC20: {
      code: 'TRC20',
      name: 'TRON (TRC-20)',
      label: 'TRC-20',
      subtitle: 'Tron network',
      badge: 'Popular',
      note: '19 confirms · Official USDT',
      contractAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
      decimals: 6,
      requiredConfirmations: 19,
      chainIdHex: null,
      explorerBaseUrl: 'https://tronscan.org/#/transaction/',
      apiUrl: 'https://api.trongrid.io',
      wallet: () => config.tronWallet,
    },
    ERC20: {
      code: 'ERC20',
      name: 'Ethereum Mainnet (ERC-20)',
      label: 'ERC-20',
      subtitle: 'Ethereum mainnet',
      badge: 'Mainnet',
      note: 'Higher gas · 12 confirms',
      contractAddress: '0xdac17f958d2ee523a2206206994597c13d831ec7',
      decimals: 6,
      requiredConfirmations: 12,
      chainIdHex: '0x1',
      explorerBaseUrl: 'https://etherscan.io/tx/',
      rpcUrl: 'https://ethereum-rpc.publicnode.com',
      wallet: () => config.ethWallet || config.bscWallet,
    },
  };

  function getActiveUsdtNetworks(allowedCodes = ['APTOS', 'BEP20', 'TRC20', 'ERC20']) {
    const order = { APTOS: 0, BEP20: 1, TRC20: 2, ERC20: 3 };
    return allowedCodes
      .filter((code) => USDT_NETWORKS[code] && Boolean(USDT_NETWORKS[code].wallet()))
      .sort((a, b) => (order[a] ?? 99) - (order[b] ?? 99))
      .map((code) => {
        const n = USDT_NETWORKS[code];
        return { code: n.code, name: n.name, label: n.label, subtitle: n.subtitle, badge: n.badge, note: n.note };
      });
  }

  function formatMicro(microVal, decimals = 6) {
    const m = BigInt(String(microVal || '0'));
    const whole = m / 1_000_000n;
    const frac = String(m % 1_000_000n).padStart(6, '0').slice(0, decimals);
    return `${whole}.${frac}`;
  }

  function serializePublicUsdtInvoice(row) {
    const net = USDT_NETWORKS[row.network];
    const baseMicro = BigInt(String(row.base_amount_micro || '0'));
    const expMicro = BigInt(String(row.expected_amount_micro || '0'));
    const tagMicro = expMicro > baseMicro ? expMicro - baseMicro : 0n;
    return {
      id: row.id,
      network: row.network,
      networkName: net?.name || row.network,
      recipientAddress: row.recipient_address,
      contractAddress: net?.contractAddress || null,
      decimals: net?.decimals ?? 6,
      chainIdHex: net?.chainIdHex || null,
      baseAmount: formatMicro(baseMicro, 2),
      verificationTag: formatMicro(tagMicro, 4),
      expectedAmount: row.expected_amount_formatted,
      expectedAmountMicro: String(row.expected_amount_micro),
      fiatCurrency: row.fiat_currency || null,
      fiatAmount: row.fiat_amount || null,
      exchangeRate: row.exchange_rate || null,
      status: row.status,
      txHash: row.tx_hash || null,
      explorerUrl: row.tx_hash && net?.explorerBaseUrl ? `${net.explorerBaseUrl}${row.tx_hash}` : null,
      confirmations: Number(row.confirmations || 0),
      requiredConfirmations: Number(row.required_confirmations || net?.requiredConfirmations || 1),
      returnUrl: row.return_url || null,
      delivery: row.status === 'paid' && row.delivery_content
        ? {
            type: row.delivery_type || 'keys',
            label: row.delivery_label || 'InstaGrab PRO License Key',
            content: row.delivery_content,
            instructions: row.delivery_instructions || 'Activate this key inside the InstaGrab browser extension or Android app (PRO tab). Valid on up to 2 devices.',
            deliveredAt: row.delivered_at || row.paid_at || null,
          }
        : null,
      expiresAt: row.expires_at,
      detectedAt: row.detected_at || null,
      paidAt: row.paid_at || null,
      createdAt: row.created_at,
    };
  }

  async function resolveUsdtLink(rawSlug) {
    const slug = String(rawSlug || 'instagrab-pro').toLowerCase();
    if (pool) {
      const r = await pool.query('SELECT * FROM payments.payment_links WHERE slug=$1 LIMIT 1', [slug]).catch(() => ({ rowCount: 0, rows: [] }));
      if (r.rowCount > 0) return r.rows[0];
    }
    if (slug === 'instagrab-pro') {
      return {
        id: 'default-instagrab-pro',
        slug: 'instagrab-pro',
        title: 'InstaGrab PRO — Lifetime License',
        description: 'Unlock unlimited Instagram downloads, bulk queue, and Stories on up to 2 devices (PC extension + Android app).',
        amount: String(config.productPriceUsdt || 6),
        currency: 'USDT',
        active: true,
        return_url: `${config.publicBaseUrl}/portal`,
        allowed_networks_json: JSON.stringify(['APTOS', 'BEP20', 'TRC20', 'ERC20']),
        delivery_type: 'keys',
        delivery_label: 'InstaGrab PRO License Key',
        delivery_content: 'Activate this key inside the InstaGrab browser extension or Android app (PRO tab). Valid on up to 2 devices.',
      };
    }
    return null;
  }

  async function settlePaidUsdtInvoice(inv, { txHash, senderAddress, paidAmountRaw, confirmations }) {
    let buyerEmail = null;
    try {
      const meta = inv.metadata_json ? JSON.parse(inv.metadata_json) : {};
      buyerEmail = meta.buyerEmail || null;
    } catch {}
    const net = USDT_NETWORKS[inv.network];
    const licenseKey = await mintLicenseInDb({
      invoiceId: inv.id,
      source: 'usdt',
      buyerEmail,
      network: inv.network,
      amountLabel: `${inv.expected_amount_formatted} USDT`,
    });
    const paidAt = new Date().toISOString();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE payments.invoices
         SET status='paid', tx_hash=$2, sender_address=$3, paid_amount_raw=$4, confirmations=$5,
             delivery_content=$6, delivered_at=$7, paid_at=$7, updated_at=$7
         WHERE id=$1`,
        [inv.id, txHash, senderAddress || null, String(paidAmountRaw || ''), Number(confirmations || net?.requiredConfirmations || 1), licenseKey, paidAt]
      );
      await client.query(
        `INSERT INTO payments.processed_transactions
          (network, tx_hash, log_index, invoice_id, from_address, to_address, amount_raw, amount_micro, confirmed, outcome, created_at, updated_at)
         VALUES ($1, $2, 0, $3, $4, $5, $6, $7, 1, 'matched', $8, $8)
         ON CONFLICT DO NOTHING`,
        [inv.network, txHash, inv.id, senderAddress || null, inv.recipient_address, String(paidAmountRaw || ''), String(inv.expected_amount_micro), paidAt]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    if (buyerEmail) {
      sendLicenseEmail(config, {
        to: buyerEmail,
        licenseKey,
        invoiceId: inv.id,
        amountLabel: `${inv.expected_amount_formatted} USDT`,
        method: `USDT (${inv.network})`,
      }).catch(() => {});
    }
    sendTelegramMessage(
      config,
      config.telegramAdminChatId,
      `New InstaGrab PRO USDT Sale!\nInvoice: ${inv.id}\nNetwork: ${inv.network}\nAmount: ${inv.expected_amount_formatted} USDT\nTx: ${txHash}\nKey: ${licenseKey}`
    ).catch(() => {});
    const upd = await pool.query('SELECT * FROM payments.invoices WHERE id=$1', [inv.id]);
    return upd.rows[0];
  }

  async function verifyTxOnChain(inv, rawTxHash) {
    const net = USDT_NETWORKS[inv.network];
    if (!net) return { verified: false, reason: 'Unsupported network.' };
    const txHash = String(rawTxHash || '').trim();
    const expectedMicro = BigInt(String(inv.expected_amount_micro));
    const scale = 10n ** BigInt(Math.max(0, net.decimals - 6));
    const expectedRaw = expectedMicro * scale;
    const recipient = String(inv.recipient_address || '').trim();

    if (inv.network === 'TRC20') {
      const headers = { Accept: 'application/json' };
      if (config.tronApiKey) headers['TRON-PRO-API-KEY'] = config.tronApiKey;
      const r = await fetch(`${net.apiUrl}/v1/accounts/${encodeURIComponent(recipient)}/transactions/trc20?limit=50&contract_address=${net.contractAddress}`, { headers, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { verified: false, reason: 'TronGrid temporarily unavailable.' };
      const data = await r.json();
      const tx = (data?.data || []).find((t) => String(t.transaction_id || '').toLowerCase() === txHash.toLowerCase());
      if (!tx) return { verified: false, reason: 'Transaction not found for this wallet yet. Wait 10–20s and retry.' };
      if (String(tx.to || '') !== recipient) return { verified: false, reason: 'Recipient address does not match.' };
      if (BigInt(String(tx.value || '0')) !== expectedRaw) return { verified: false, reason: `Amount mismatch. Expected exact ${inv.expected_amount_formatted} USDT.` };
      return { verified: true, txHash: tx.transaction_id, senderAddress: tx.from, paidAmountRaw: tx.value, confirmations: net.requiredConfirmations };
    }

    if (inv.network === 'BEP20' || inv.network === 'ERC20') {
      const rpcPost = async (method, params) => {
        const res = await fetch(net.rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: AbortSignal.timeout(8000),
        });
        const j = await res.json();
        return j?.result;
      };
      const receipt = await rpcPost('eth_getTransactionReceipt', [txHash]);
      if (!receipt) return { verified: false, reason: 'Transaction receipt not confirmed yet. Wait a few seconds and retry.' };
      if (receipt.status !== '0x1') return { verified: false, reason: 'Transaction failed on-chain.' };
      const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
      const toLower = recipient.toLowerCase().replace(/^0x/, '');
      const log = (receipt.logs || []).find((l) =>
        String(l.address || '').toLowerCase() === net.contractAddress.toLowerCase() &&
        Array.isArray(l.topics) &&
        String(l.topics[0] || '').toLowerCase() === transferTopic &&
        String(l.topics[2] || '').toLowerCase().endsWith(toLower)
      );
      if (!log) return { verified: false, reason: 'No matching USDT transfer to this wallet found in transaction.' };
      const paidRaw = BigInt(log.data || '0x0');
      if (paidRaw !== expectedRaw) return { verified: false, reason: `Amount mismatch. Expected exact ${inv.expected_amount_formatted} USDT.` };
      const fromAddr = '0x' + String(log.topics[1] || '').slice(-40);
      return { verified: true, txHash: receipt.transactionHash || txHash, senderAddress: fromAddr, paidAmountRaw: paidRaw.toString(), confirmations: net.requiredConfirmations };
    }

    if (inv.network === 'APTOS') {
      const r = await fetch(`${net.apiUrl}/transactions/by_hash/${encodeURIComponent(txHash)}`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { verified: false, reason: 'Aptos transaction not found yet.' };
      const tx = await r.json();
      if (!tx || tx.success === false) return { verified: false, reason: 'Transaction failed or not committed.' };
      const payloadStr = JSON.stringify(tx.payload || {}).toLowerCase();
      if (!payloadStr.includes(recipient.toLowerCase().replace(/^0x/, '').replace(/^0+/, ''))) {
        return { verified: false, reason: 'Recipient address does not match.' };
      }
      const args = tx.payload?.arguments || [];
      const rawArg = args.length >= 3 ? String(args[2]) : '';
      if (rawArg && BigInt(rawArg) !== expectedRaw) {
        return { verified: false, reason: `Amount mismatch. Expected exact ${inv.expected_amount_formatted} USDT.` };
      }
      return { verified: true, txHash: tx.hash || txHash, senderAddress: tx.sender || null, paidAmountRaw: expectedRaw.toString(), confirmations: 1 };
    }

    return { verified: false, reason: 'Unsupported network.' };
  }

  const runTronScan = () =>
    scanPendingTronInvoices({ pool, config, mintLicenseInDb, sendLicenseEmail, sendTelegramMessage }).catch((e) => ({
      scanned: 0,
      matched: 0,
      error: e.message,
    }));

  // Background TRC20 auto-scanner every 20 seconds (no-op when no pending TRC20 invoices)
  if (pool && config.tronWallet && config.nodeEnv !== 'test') {
    const t = setInterval(() => { runTronScan(); }, 20_000);
    if (typeof t.unref === 'function') t.unref();
  }

  app.get(['/pay', '/pay/usdt', '/buy', '/buy/:slug'], (_req, res) =>
    res.sendFile(path.join(publicDir, 'usdt-ui', 'buy.html'))
  );

  let fxCache = null;
  async function convertFiatToUsdt(rawAmount, rawCurrency = 'USDT') {
    const amount = Number(rawAmount || 0);
    const currency = String(rawCurrency || 'USDT').trim().toUpperCase();
    if (currency === 'USDT') {
      return { currency: 'USDT', fiatAmount: null, baseUsdt: amount, baseUsdtAmount: amount.toFixed(2), rate: 1, source: 'direct', fetchedAt: new Date().toISOString() };
    }
    if (!fxCache || Date.now() - fxCache.ms > 120_000) {
      try {
        const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=usd,inr,eur,gbp,aed,cad,aud,sgd,jpy', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
        if (r.ok) {
          const d = await r.json();
          if (d?.tether?.usd) {
            const rates = {};
            for (const [k, v] of Object.entries(d.tether)) if (typeof v === 'number' && v > 0) rates[k.toUpperCase()] = v;
            fxCache = { rates, source: 'coingecko', fetchedAt: new Date().toISOString(), ms: Date.now() };
          }
        }
      } catch {}
    }
    if (!fxCache || Date.now() - fxCache.ms > 120_000) {
      try {
        const r = await fetch('https://open.er-api.com/v6/latest/USD', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
        if (r.ok) {
          const d = await r.json();
          if (d?.rates?.INR) {
            fxCache = { rates: d.rates, source: 'open.er-api.com', fetchedAt: new Date().toISOString(), ms: Date.now() };
          }
        }
      } catch {}
    }
    const rate = fxCache?.rates?.[currency];
    if (rate && rate > 0) {
      const baseUsdt = Math.max(0.01, Math.round((amount / rate) * 100) / 100);
      return { currency, fiatAmount: String(rawAmount), baseUsdt, baseUsdtAmount: baseUsdt.toFixed(2), rate: Math.round(rate * 100) / 100, source: fxCache.source, fetchedAt: fxCache.fetchedAt };
    }
    // Safe fallback: never treat INR as 1:1 USDT
    const fallbackUsdt = currency === 'INR' ? Number(config.productPriceUsdt || 6) : amount;
    const estRate = currency === 'INR' && fallbackUsdt > 0 ? Math.round((amount / fallbackUsdt) * 100) / 100 : 1;
    return { currency, fiatAmount: String(rawAmount), baseUsdt: fallbackUsdt, baseUsdtAmount: fallbackUsdt.toFixed(2), rate: estRate, source: 'fallback', fetchedAt: new Date().toISOString() };
  }

  app.get('/buy/:slug/info', async (req, res) => {
    const link = await resolveUsdtLink(req.params.slug);
    if (!link) return res.status(404).json({ message: 'Payment link not found.' });
    const allowed = JSON.parse(link.allowed_networks_json || '["APTOS","BEP20","TRC20","ERC20"]');
    const networks = getActiveUsdtNetworks(allowed);
    const conv = await convertFiatToUsdt(link.amount, link.currency || 'USDT');
    res.set('Cache-Control', 'no-store');
    return res.json({
      link: {
        slug: link.slug,
        title: link.title,
        description: link.description || null,
        amount: link.amount,
        currency: link.currency || 'USDT',
        active: Boolean(link.active),
        returnUrl: link.return_url || null,
        networks,
        estimatedUsdt: conv.baseUsdtAmount,
        exchangeRate: conv.rate,
        rateSource: conv.source,
        deliveryType: link.delivery_type || 'keys',
        availableKeys: null,
        autoGenerateKeys: true,
        outOfStock: false,
      },
    });
  });

  app.post('/buy/:slug/checkout', async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const link = await resolveUsdtLink(req.params.slug);
    if (!link) return res.status(404).json({ message: 'Payment link not found.' });
    if (!link.active) return res.status(409).json({ message: 'This payment link is currently paused.' });
    const netCode = String(req.body?.network || 'TRC20').toUpperCase();
    const net = USDT_NETWORKS[netCode];
    const recipient = net?.wallet();
    if (!net || !recipient) return res.status(503).json({ message: `${netCode} wallet is not configured on the server.` });

    const conv = await convertFiatToUsdt(link.amount || config.productPriceUsdt || 6, link.currency || 'USDT');
    const baseMicro = BigInt(Math.round(conv.baseUsdt * 1_000_000));
    const offsetUnits = crypto.randomInt(100, 999) * 100; // 0.0100..0.0999 unique tag
    const expectedMicro = baseMicro + BigInt(offsetUnits);
    const formatted = formatMicro(expectedMicro, 4);
    const id = `INV${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const buyerEmail = String(req.body?.email || '').trim().toLowerCase() || null;
    const now = new Date();
    const exp = new Date(now.getTime() + 30 * 60 * 1000);
    const metaJson = JSON.stringify({ paymentLinkSlug: link.slug, productTitle: link.title, buyerEmail });

    await pool.query(
      `INSERT INTO payments.invoices
        (id, network, recipient_address, base_amount_micro, expected_amount_micro, amount_offset,
         expected_amount_formatted, status, metadata_json, return_url, required_confirmations,
         fiat_currency, fiat_amount, exchange_rate, rate_source, rate_locked_at,
         delivery_type, delivery_label, delivery_instructions, expires_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$20)`,
      [
        id,
        netCode,
        recipient,
        baseMicro.toString(),
        expectedMicro.toString(),
        offsetUnits,
        formatted,
        metaJson,
        link.return_url || null,
        net.requiredConfirmations,
        conv.fiatAmount ? conv.currency : null,
        conv.fiatAmount,
        conv.fiatAmount ? String(conv.rate) : null,
        conv.fiatAmount ? conv.source : null,
        conv.fiatAmount ? conv.fetchedAt : null,
        link.delivery_type || 'keys',
        link.delivery_label || 'InstaGrab PRO License Key',
        link.delivery_content || 'Activate this key inside the InstaGrab browser extension or Android app (PRO tab). Valid on up to 2 devices.',
        exp.toISOString(),
        now.toISOString(),
      ]
    );
    return res.status(201).json({
      invoiceId: id,
      checkoutUrl: `/pay/${id}`,
    });
  });

  app.get('/api/usdt/info', (_req, res) => {
    res.json({
      enabled: Boolean(config.tronWallet || config.bscWallet || config.aptosWallet),
      priceUsdt: config.productPriceUsdt,
      networks: {
        TRC20: Boolean(config.tronWallet),
        BEP20: Boolean(config.bscWallet),
        ERC20: Boolean(config.ethWallet || config.bscWallet),
        APTOS: Boolean(config.aptosWallet),
      },
    });
  });

  app.get('/pay/:id/status', async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const id = String(req.params.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    let r = await pool.query('SELECT * FROM payments.invoices WHERE id = $1', [id]);
    if (r.rowCount === 0) return res.status(404).json({ message: 'Invoice not found.' });
    let inv = r.rows[0];
    if (inv.status === 'pending' && inv.network === 'TRC20') {
      await runTronScan();
      r = await pool.query('SELECT * FROM payments.invoices WHERE id = $1', [id]);
      inv = r.rows[0];
    }
    res.set('Cache-Control', 'no-store');
    return res.json({ invoice: serializePublicUsdtInvoice(inv) });
  });

  app.get('/pay/:id/qr', async (req, res) => {
    if (!pool) return res.status(503).send('Database not configured');
    const id = String(req.params.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    const r = await pool.query('SELECT recipient_address FROM payments.invoices WHERE id = $1', [id]);
    if (r.rowCount === 0) return res.status(404).send('Invoice not found');
    const svg = await QRCode.toString(r.rows[0].recipient_address, {
      type: 'svg',
      margin: 2,
      width: 240,
      color: { dark: '#0b0e14', light: '#ffffff' },
    });
    res.set('Content-Type', 'image/svg+xml');
    res.set('Cache-Control', 'no-store');
    return res.send(svg);
  });

  app.post('/pay/:id/verify', async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const id = String(req.params.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    const txHash = String(req.body?.txHash || '').trim();
    if (txHash.length < 10) return res.status(400).json({ message: 'Enter a valid transaction hash.' });
    const r = await pool.query('SELECT * FROM payments.invoices WHERE id = $1', [id]);
    if (r.rowCount === 0) return res.status(404).json({ message: 'Invoice not found.' });
    const inv = r.rows[0];
    if (inv.status === 'paid') {
      return res.json({ verified: true, invoice: serializePublicUsdtInvoice(inv) });
    }
    const already = await pool.query(
      'SELECT invoice_id FROM payments.processed_transactions WHERE network=$1 AND LOWER(tx_hash)=LOWER($2) LIMIT 1',
      [inv.network, txHash]
    );
    if (already.rowCount > 0 && already.rows[0].invoice_id !== inv.id) {
      return res.status(409).json({ message: 'This transaction hash was already used for another invoice.' });
    }
    const check = await verifyTxOnChain(inv, txHash).catch((e) => ({ verified: false, reason: e.message }));
    if (!check.verified) {
      return res.json({ verified: false, reason: check.reason, invoice: serializePublicUsdtInvoice(inv) });
    }
    const updated = await settlePaidUsdtInvoice(inv, check);
    return res.json({ verified: true, invoice: serializePublicUsdtInvoice(updated) });
  });

  app.get('/pay/:id', (_req, res) => res.sendFile(path.join(publicDir, 'usdt-ui', 'pay.html')));

  // ===== 6B. EXACT ORIGINAL USDT PAY ADMIN / MERCHANT STUDIO (/checkout, /usdt-admin) =====
  app.get(['/checkout', '/usdt-admin'], (_req, res) => res.sendFile(path.join(publicDir, 'usdt-ui', 'checkout.html')));

  app.post('/checkout/auth', (req, res) => {
    const submitted = String(req.body?.apiKey || req.body?.password || '').trim();
    const okKey = config.adminApiKey && safeEqual(submitted, config.adminApiKey);
    const okPw = config.adminPanelPassword && safeEqual(submitted, config.adminPanelPassword);
    if (!okKey && !okPw) {
      return res.status(401).json({ message: 'Invalid API key or admin password.' });
    }
    const tok = signToken(config.sessionSecret, { admin: true, exp: Date.now() + 12 * 3600000 });
    res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=${encodeURIComponent(tok)}; Path=/; Max-Age=43200; HttpOnly; SameSite=Lax${config.isProduction ? '; Secure' : ''}`);
    return res.json({ authenticated: true });
  });

  app.post('/checkout/logout', (_req, res) => {
    res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
    return res.json({ authenticated: false });
  });

  app.get('/checkout/api/networks', requireAdmin, (_req, res) => {
    const networks = getActiveUsdtNetworks().map((n) => ({
      ...n,
      network: n.code,
      enabled: true,
    }));
    res.json({ networks });
  });

  app.get('/checkout/api/rates', requireAdmin, async (_req, res) => {
    const sample = await convertFiatToUsdt(100, 'INR');
    const rates = { USDT: 1, ...(fxCache?.rates || { INR: sample.rate }) };
    res.json({ base: 'USDT', source: fxCache?.source || 'fallback', markupPercent: 0, rates });
  });

  app.get('/checkout/api/invoices', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const limit = Math.min(100, Math.max(1, Number(req.query?.limit || 20)));
    const r = await pool.query('SELECT * FROM payments.invoices ORDER BY created_at DESC LIMIT $1', [limit]);
    return res.json({ invoices: r.rows.map(serializePublicUsdtInvoice) });
  });

  app.post('/checkout/api/invoices', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const netCode = String(req.body?.network || 'TRC20').toUpperCase();
    const net = USDT_NETWORKS[netCode];
    const recipient = net?.wallet();
    if (!net || !recipient) return res.status(400).json({ message: `${netCode} wallet not configured.` });
    const currency = String(req.body?.currency || 'USDT').toUpperCase();
    const amount = Number(req.body?.amount || 0);
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ message: 'Enter a valid positive amount.' });
    const conv = await convertFiatToUsdt(amount, currency);
    const baseMicro = BigInt(Math.round(conv.baseUsdt * 1_000_000));
    const offsetUnits = crypto.randomInt(100, 999) * 100;
    const expectedMicro = baseMicro + BigInt(offsetUnits);
    const formatted = formatMicro(expectedMicro, 4);
    const id = `INV${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const now = new Date();
    const exp = new Date(now.getTime() + 30 * 60 * 1000);
    const metaJson = JSON.stringify({ orderId: req.body?.orderId || null, source: 'merchant-studio' });
    await pool.query(
      `INSERT INTO payments.invoices
        (id, network, recipient_address, base_amount_micro, expected_amount_micro, amount_offset,
         expected_amount_formatted, status, metadata_json, return_url, required_confirmations,
         fiat_currency, fiat_amount, exchange_rate, rate_source, rate_locked_at,
         expires_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$17)`,
      [
        id, netCode, recipient, baseMicro.toString(), expectedMicro.toString(), offsetUnits, formatted,
        metaJson, req.body?.returnUrl || null, net.requiredConfirmations,
        conv.fiatAmount ? conv.currency : null, conv.fiatAmount,
        conv.fiatAmount ? String(conv.rate) : null, conv.fiatAmount ? conv.source : null, conv.fiatAmount ? conv.fetchedAt : null,
        exp.toISOString(), now.toISOString(),
      ]
    );
    const rowRes = await pool.query('SELECT * FROM payments.invoices WHERE id=$1', [id]);
    return res.status(201).json({ invoice: serializePublicUsdtInvoice(rowRes.rows[0]) });
  });

  app.get('/checkout/api/invoices/:id/qr', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).send('Database not configured');
    const id = String(req.params.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    const r = await pool.query('SELECT recipient_address FROM payments.invoices WHERE id=$1', [id]);
    if (r.rowCount === 0) return res.status(404).send('Not found');
    const svg = await QRCode.toString(r.rows[0].recipient_address, { type: 'svg', margin: 2, width: 220, color: { dark: '#0b0e14', light: '#ffffff' } });
    res.set('Content-Type', 'image/svg+xml');
    return res.send(svg);
  });

  app.post('/checkout/api/invoices/:id/verify', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const id = String(req.params.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    const txHash = String(req.body?.txHash || '').trim();
    const r = await pool.query('SELECT * FROM payments.invoices WHERE id=$1', [id]);
    if (r.rowCount === 0) return res.status(404).json({ message: 'Invoice not found.' });
    const inv = r.rows[0];
    if (inv.status === 'paid') return res.json({ verified: true, invoice: serializePublicUsdtInvoice(inv) });
    const check = await verifyTxOnChain(inv, txHash).catch((e) => ({ verified: false, reason: e.message }));
    if (!check.verified) return res.json({ verified: false, reason: check.reason, invoice: serializePublicUsdtInvoice(inv) });
    const updated = await settlePaidUsdtInvoice(inv, check);
    return res.json({ verified: true, invoice: serializePublicUsdtInvoice(updated) });
  });

  app.post('/checkout/api/invoices/:id/cancel', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const id = String(req.params.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    await pool.query("UPDATE payments.invoices SET status='cancelled', updated_at=$2 WHERE id=$1 AND status='pending'", [id, new Date().toISOString()]);
    const r = await pool.query('SELECT * FROM payments.invoices WHERE id=$1', [id]);
    if (r.rowCount === 0) return res.status(404).json({ message: 'Invoice not found.' });
    return res.json({ invoice: serializePublicUsdtInvoice(r.rows[0]) });
  });

  app.get('/checkout/api/transfers/unmatched', requireAdmin, async (req, res) => {
    if (!pool) return res.json({ transfers: [] });
    const limit = Math.min(50, Math.max(1, Number(req.query?.limit || 20)));
    const r = await pool.query("SELECT * FROM payments.processed_transactions WHERE outcome='unmatched' ORDER BY created_at DESC LIMIT $1", [limit]).catch(() => ({ rows: [] }));
    return res.json({ transfers: r.rows });
  });

  app.get('/checkout/api/links', requireAdmin, async (_req, res) => {
    if (!pool) return res.json({ links: [] });
    const r = await pool.query('SELECT * FROM payments.payment_links ORDER BY created_at DESC').catch(() => ({ rows: [] }));
    const links = r.rows.map((l) => ({
      id: l.id, slug: l.slug, title: l.title, description: l.description,
      amount: l.amount, currency: l.currency, active: Boolean(l.active),
      returnUrl: l.return_url, deliveryType: l.delivery_type || 'none',
      deliveryLabel: l.delivery_label || null,
      buyUrl: `${config.publicBaseUrl}/buy/${l.slug}`,
      networks: JSON.parse(l.allowed_networks_json || '[]'),
    }));
    return res.json({ links });
  });

  app.post('/checkout/api/links', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const b = req.body || {};
    const slug = String(b.slug || '').trim().toLowerCase().replace(/[^a-z0-9-_]/g, '');
    const title = String(b.title || '').trim();
    const amount = String(Number(b.amount || 0).toFixed(2));
    const currency = String(b.currency || 'USDT').toUpperCase();
    if (!slug || !title || Number(amount) <= 0) return res.status(400).json({ message: 'Title, slug, and positive amount are required.' });
    const id = `LNK${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO payments.payment_links (id, slug, title, description, amount, currency, allowed_networks_json, return_url, delivery_type, delivery_label, delivery_content, active, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1,$12,$12)`,
      [id, slug, title, b.description || null, amount, currency, JSON.stringify(b.networks || ['APTOS', 'BEP20', 'TRC20', 'ERC20']), b.returnUrl || null, b.deliveryType || 'none', b.deliveryLabel || null, b.deliveryContent || null, now]
    );
    return res.status(201).json({ link: { id, slug, title, amount, currency, active: true, buyUrl: `${config.publicBaseUrl}/buy/${slug}` } });
  });

  app.patch('/checkout/api/links/:slug', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const slug = String(req.params.slug || '').toLowerCase();
    const active = req.body?.active ? 1 : 0;
    await pool.query('UPDATE payments.payment_links SET active=$2, updated_at=$3 WHERE slug=$1', [slug, active, new Date().toISOString()]);
    return res.json({ ok: true });
  });

  app.delete('/checkout/api/links/:slug', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    await pool.query('DELETE FROM payments.payment_links WHERE slug=$1', [String(req.params.slug || '').toLowerCase()]);
    return res.json({ ok: true });
  });

  app.get('/checkout/api/links/:slug/keys', requireAdmin, async (req, res) => {
    if (!pool) return res.json({ keys: [], available: 0, total: 0 });
    const l = await pool.query('SELECT id FROM payments.payment_links WHERE slug=$1 LIMIT 1', [String(req.params.slug || '').toLowerCase()]);
    if (l.rowCount === 0) return res.status(404).json({ message: 'Link not found.' });
    const r = await pool.query('SELECT id, key_value, status, invoice_id, created_at FROM payments.license_keys WHERE payment_link_id=$1 ORDER BY created_at DESC LIMIT 200', [l.rows[0].id]).catch(() => ({ rows: [] }));
    const avail = r.rows.filter((k) => k.status === 'available').length;
    return res.json({ keys: r.rows, available: avail, total: r.rows.length });
  });

  app.post('/checkout/api/links/:slug/keys', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const l = await pool.query('SELECT id FROM payments.payment_links WHERE slug=$1 LIMIT 1', [String(req.params.slug || '').toLowerCase()]);
    if (l.rowCount === 0) return res.status(404).json({ message: 'Link not found.' });
    const rawKeys = Array.isArray(req.body?.keys) ? req.body.keys : String(req.body?.keys || '').split(/\r?\n/);
    const clean = rawKeys.map((k) => String(k || '').trim()).filter(Boolean);
    const now = new Date().toISOString();
    let added = 0;
    for (const k of clean) {
      const ins = await pool.query("INSERT INTO payments.license_keys (id, payment_link_id, key_value, status, created_at) VALUES ($1,$2,$3,'available',$4) ON CONFLICT DO NOTHING", [crypto.randomUUID(), l.rows[0].id, k, now]).catch(() => ({ rowCount: 0 }));
      added += ins.rowCount || 0;
    }
    return res.status(201).json({ added });
  });

  app.post('/admin/api/usdt/scan', requireAdmin, async (_req, res) => {
    return res.json(await runTronScan());
  });

  // ===== 7. TELEGRAM BOT WEBHOOK (/webhooks/telegram) =====
  app.post('/webhooks/telegram', async (req, res) => {
    if (config.telegramWebhookSecret) {
      const got = req.get('x-telegram-bot-api-secret-token') || '';
      if (!safeEqual(got, config.telegramWebhookSecret)) return res.status(401).json({ ok: false });
    }
    const msg = req.body?.message;
    const chatId = msg?.chat?.id;
    const text = String(msg?.text || '').trim();
    if (chatId && /^\/myid(@\w+)?$/i.test(text)) {
      await sendTelegramMessage(config, chatId, `Your Telegram Chat ID is: ${chatId}`);
    } else if (chatId && /^\/start\s+(IG[A-Z0-9]{4,12})$/i.test(text)) {
      const refCode = text.match(/^\/start\s+(IG[A-Z0-9]{4,12})$/i)[1].toUpperCase();
      if (pool) {
        const linked = await pool.query(
          'UPDATE rewards.partners SET telegram_chat_id=$2 WHERE ref_code=$1 RETURNING email',
          [refCode, String(chatId)]
        ).catch(() => ({ rowCount: 0, rows: [] }));
        if (linked.rowCount > 0) {
          await sendTelegramMessage(
            config,
            chatId,
            `Linked to InstaGrab Partner account (${linked.rows[0].email})! Go back to the portal and click "Send 6-Digit OTP".`
          );
        }
      }
    } else if (chatId && (/^\/buy/i.test(text) || /^\/start$/i.test(text))) {
      await sendTelegramMessage(config, chatId, `InstaGrab PRO — Lifetime License (₹${config.priceInr}, 2 devices)\nChoose a payment option:`, {
        inline_keyboard: [
          [{ text: `Pay ₹${config.priceInr} via UPI`, web_app: { url: `${config.publicBaseUrl}/zapupi/pay` } }],
          [{ text: 'Pay with USDT', web_app: { url: `${config.publicBaseUrl}/pay/usdt` } }],
          [{ text: 'Download Android APK (v1.3.0)', url: `${config.publicBaseUrl}/download/android` }],
        ],
      });
    }
    return res.json({ ok: true });
  });

  // ===== 8. EXACT ADMIN COMMAND CENTER (/admin) & REAL SUPABASE APIS =====
  app.get('/admin', (_req, res) => res.sendFile(path.join(publicDir, 'admin-ui', 'index.html')));
  app.get('/admin/api/session', (req, res) => {
    res.json({ authenticated: isAdminAuthed(req), passwordConfigured: Boolean(config.adminPanelPassword) });
  });

  app.post('/admin/auth/login', (req, res) => {
    if (!config.adminPanelPassword) return res.status(503).json({ message: 'ADMIN_PANEL_PASSWORD not set.' });
    if (!safeEqual(String(req.body?.password || ''), config.adminPanelPassword)) {
      return res.status(401).json({ message: 'Wrong password.' });
    }
    const tok = signToken(config.sessionSecret, { admin: true, exp: Date.now() + 12 * 3600000 });
    res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=${encodeURIComponent(tok)}; Path=/; Max-Age=43200; HttpOnly; SameSite=Lax${config.isProduction ? '; Secure' : ''}`);
    return res.json({ authenticated: true });
  });

  app.post('/admin/auth/logout', (_req, res) => {
    res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
    return res.json({ authenticated: false });
  });

  app.get('/admin/api/overview', requireAdmin, async (_req, res) => {
    if (!pool) return res.status(503).json({ error: 'DATABASE_NOT_CONFIGURED' });
    const [lic, act, mob, rInv, uInv, part] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS cnt FROM instagrab.licenses').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM instagrab.license_activations').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM mobile.devices').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM receipts.invoices').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM payments.invoices').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM rewards.partners').catch(() => ({ rows: [{ cnt: 0 }] })),
    ]);
    return res.json({
      generatedAt: new Date().toISOString(),
      instagrab: { ok: true, data: { totalLicenses: lic.rows[0].cnt, activeDevices: act.rows[0].cnt } },
      mobile: { ok: true, data: { stats: { totalDevices: mob.rows[0].cnt } } },
      receipts: { ok: true, data: { stats: { totalInvoices: rInv.rows[0].cnt, paidReceipts: rInv.rows[0].cnt, totalUsdtRevenue: '0' } } },
      usdt: { ok: true, data: { total: uInv.rows[0].cnt } },
      rewards: { ok: true, data: { stats: { totalPartners: part.rows[0].cnt } } },
    });
  });

  app.get('/admin/api/services/health', requireAdmin, async (_req, res) => {
    let dbOk = false;
    const t0 = Date.now();
    if (pool) { try { await pool.query('SELECT 1'); dbOk = true; } catch {} }
    const dbMs = Date.now() - t0;
    return res.json({
      checkedAt: new Date().toISOString(),
      services: [
        { id: 'db', name: 'Supabase Postgres', ok: dbOk, status: dbOk ? 200 : 500, latencyMs: dbMs, keyConfigured: Boolean(pool) },
        { id: 'zapupi', name: 'ZapUPI Gateway', ok: Boolean(config.zapupiApiKey), status: config.zapupiApiKey ? 200 : 503, latencyMs: 0, keyConfigured: Boolean(config.zapupiApiKey) },
        { id: 'resend', name: 'Resend Email', ok: Boolean(config.resendApiKey), status: config.resendApiKey ? 200 : 503, latencyMs: 0, keyConfigured: Boolean(config.resendApiKey) },
        { id: 'telegram', name: 'Telegram Bot (@' + config.telegramBotUsername + ')', ok: Boolean(config.telegramBotToken), status: config.telegramBotToken ? 200 : 503, latencyMs: 0, keyConfigured: Boolean(config.telegramBotToken) },
        { id: 'usdt', name: 'USDT Scanner (TRC20)', ok: Boolean(config.tronWallet), status: config.tronWallet ? 200 : 503, latencyMs: 0, keyConfigured: Boolean(config.tronWallet) },
      ],
    });
  });

  app.get('/admin/api/mobile/config', requireAdmin, async (_req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const r = await pool.query('SELECT * FROM mobile.app_config WHERE id = 1');
    const c = r.rows[0] || {};
    return res.json({
      config: {
        latestVersion: c.latest_version || '1.3.0',
        minVersion: c.min_version || '1.0.0',
        apkUrl: c.apk_url || `${config.publicBaseUrl}/download/android`,
        releaseNotes: c.release_notes || '',
        priceLabel: c.price_label || `₹${config.priceInr}`,
        maintenanceMode: Boolean(c.maintenance_mode),
      },
    });
  });

  app.patch('/admin/api/mobile/config', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const b = req.body || {};
    await pool.query(
      `UPDATE mobile.app_config
       SET latest_version=COALESCE($1, latest_version),
           min_version=COALESCE($2, min_version),
           apk_url=COALESCE($3, apk_url),
           release_notes=COALESCE($4, release_notes),
           price_label=COALESCE($5, price_label),
           maintenance_mode=COALESCE($6, maintenance_mode),
           updated_at=$7
       WHERE id=1`,
      [b.latestVersion || null, b.minVersion || null, b.apkUrl || null, b.releaseNotes ?? null, b.priceLabel || null, b.maintenanceMode === undefined ? null : (b.maintenanceMode ? 1 : 0), new Date().toISOString()]
    );
    return res.json({ ok: true });
  });

  app.get('/admin/api/licenses', requireAdmin, async (_req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const r = await pool.query(
      `SELECT l.license_key AS key, l.buyer_email AS "buyerEmail", l.max_devices AS "maxDevices", l.revoked,
              (SELECT COUNT(*)::int FROM instagrab.license_activations a WHERE a.license_key = l.license_key) AS "deviceCount"
       FROM instagrab.licenses l ORDER BY l.created_at DESC LIMIT 100`
    );
    return res.json({ licenses: r.rows.map((x) => ({ ...x, revoked: Boolean(x.revoked) })) });
  });

  app.post('/admin/api/licenses/issue', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const invId = String(req.body?.invoiceId || `ADM_${Date.now()}`);
    const key = await mintLicenseInDb({ invoiceId: invId, source: 'admin', buyerEmail: req.body?.email || null, network: 'ADMIN', amountLabel: 'manual' });
    return res.status(201).json({ ok: true, key, license: { key, invoiceId: invId } });
  });

  app.post('/admin/api/licenses/:key/revoke', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const revoked = req.body?.revoked ? 1 : 0;
    await pool.query('UPDATE instagrab.licenses SET revoked=$2, updated_at=$3 WHERE license_key=$1', [req.params.key, revoked, new Date().toISOString()]);
    return res.json({ ok: true });
  });

  app.post('/admin/api/licenses/:key/reset-devices', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    await pool.query('DELETE FROM instagrab.license_activations WHERE license_key=$1', [req.params.key]);
    return res.json({ ok: true });
  });

  app.get('/admin/api/rewards/partners', requireAdmin, async (_req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const r = await pool.query('SELECT id, name, email, ref_code AS "refCode", cash_balance_inr AS "cashBalanceInr", promo_credits_inr AS "promoCreditsInr", sales_count AS "salesCount" FROM rewards.partners ORDER BY created_at DESC LIMIT 100');
    return res.json({ partners: r.rows });
  });

  app.get('/admin/api/rewards/payouts', requireAdmin, async (_req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const r = await pool.query('SELECT id, partner_email AS "partnerEmail", ref_code AS "refCode", amount_inr AS "amountInr", method, destination, status FROM rewards.payouts ORDER BY created_at DESC LIMIT 100');
    return res.json({ payouts: r.rows });
  });

  app.post('/admin/api/rewards/payouts/:id/status', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const status = String(req.body?.status || '').toLowerCase();
    if (status !== 'paid' && status !== 'rejected') return res.status(400).json({ message: 'Invalid status.' });
    const poRes = await pool.query('SELECT * FROM rewards.payouts WHERE id=$1', [req.params.id]);
    if (poRes.rowCount === 0) return res.status(404).json({ message: 'Not found.' });
    const po = poRes.rows[0];
    if (po.status !== 'pending') return res.status(409).json({ message: `Already ${po.status}.` });
    await pool.query('UPDATE rewards.payouts SET status=$2, updated_at=$3 WHERE id=$1', [po.id, status, new Date().toISOString()]);
    if (status === 'paid') await pool.query('UPDATE rewards.partners SET total_withdrawn_inr=total_withdrawn_inr+$2 WHERE id=$1', [po.partner_id, po.amount_inr]);
    if (status === 'rejected') await pool.query('UPDATE rewards.partners SET cash_balance_inr=cash_balance_inr+$2 WHERE id=$1', [po.partner_id, po.amount_inr]);
    return res.json({ ok: true });
  });

  app.post('/admin/api/rewards/credits/grant', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const prepaid = Math.max(0, Number(req.body?.prepaidInr || 0));
    const credits = Math.round(prepaid * 2 * 100) / 100;
    await pool.query('UPDATE rewards.partners SET promo_credits_inr=promo_credits_inr+$2 WHERE id=$1', [req.body?.partnerId, credits]);
    return res.json({ ok: true, creditsAdded: credits });
  });

  // ===== 9. EXACT PARTNER & REWARDS PORTAL (/rewards) =====
  const PARTNER_COOKIE = 'ig_unified_partner';
  function hashPw(pw) {
    const salt = crypto.randomBytes(16).toString('hex');
    return `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
  }
  function checkPw(pw, stored) {
    if (!pw || !stored || !stored.includes(':')) return false;
    const [salt, exp] = stored.split(':');
    return safeEqual(crypto.scryptSync(pw, salt, 64).toString('hex'), exp);
  }
  function getPartnerUid(req) {
    const v = verifyToken(config.sessionSecret, parseCookies(req)[PARTNER_COOKIE]);
    return v && v.pid ? v.pid : null;
  }

  async function issueAndSendPartnerVerification(partner) {
    const token = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    await pool.query(
      'UPDATE rewards.partners SET verification_token=$2, verification_expires_at=$3 WHERE id=$1',
      [partner.id, token, expiresAt]
    );
    const verifyUrl = `${config.publicBaseUrl}/rewards/api/auth/verify-email?token=${encodeURIComponent(token)}`;
    return sendPartnerVerificationEmail(config, {
      to: partner.email,
      name: partner.name,
      verifyUrl,
      idempotencyKey: `partner-verify-${partner.id}-${Date.now()}`,
    });
  }

  app.get('/rewards', (_req, res) => res.sendFile(path.join(publicDir, 'rewards-ui', 'index.html')));

  app.post('/rewards/api/auth/register', async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const pw = String(req.body?.password || '');
    if (name.length < 2) return res.status(400).json({ message: 'Enter your name.' });
    if (!email.includes('@')) return res.status(400).json({ message: 'Enter a valid email.' });
    if (pw.length < 6) return res.status(400).json({ message: 'Password must be at least 6 characters.' });
    const ex = await pool.query('SELECT id FROM rewards.partners WHERE email=$1', [email]);
    if (ex.rowCount > 0) return res.status(409).json({ message: 'Email already registered.' });
    const id = crypto.randomUUID();
    const refCode = 'IG' + crypto.randomBytes(3).toString('hex').toUpperCase();
    await pool.query('INSERT INTO rewards.partners (id,name,email,password_hash,ref_code,created_at) VALUES ($1,$2,$3,$4,$5,$6)', [id, name.slice(0, 80), email, hashPw(pw), refCode, new Date().toISOString()]);
    const tok = signToken(config.sessionSecret, { pid: id, exp: Date.now() + 7 * 86400000 });
    res.setHeader('Set-Cookie', `${PARTNER_COOKIE}=${encodeURIComponent(tok)}; Path=/; Max-Age=604800; HttpOnly; SameSite=Lax${config.isProduction ? '; Secure' : ''}`);
    const emailVerification = await issueAndSendPartnerVerification({ id, name: name.slice(0, 80), email }).catch((e) => ({ sent: false, error: e.message }));
    return res.status(201).json({ ok: true, refCode, emailVerification });
  });

  app.get('/rewards/api/auth/verify-email', async (req, res) => {
    const token = String(req.query?.token || '').trim();
    let ok = false;
    if (pool && token) {
      const r = await pool.query('SELECT id, verification_expires_at FROM rewards.partners WHERE verification_token=$1', [token]);
      if (r.rowCount > 0) {
        const row = r.rows[0];
        if (!row.verification_expires_at || new Date(row.verification_expires_at).getTime() >= Date.now()) {
          await pool.query(
            'UPDATE rewards.partners SET email_verified=TRUE, verification_token=NULL, verification_expires_at=NULL, verified_at=$2 WHERE id=$1',
            [row.id, new Date().toISOString()]
          );
          ok = true;
        }
      }
    }
    const heading = ok ? 'Email Verified' : 'Verification Link Invalid';
    const message = ok
      ? 'Your InstaGrab Partner email is confirmed. You can now request real commission payouts.'
      : 'This link is invalid or expired. Sign in to resend a new verification email.';
    return res.status(ok ? 200 : 400).type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${heading} — InstaGrab Partners</title>
<link rel="stylesheet" href="/static/rewards-ui/rewards.css"></head>
<body><div class="auth-wrap"><div class="auth-card">
<h1>${heading}</h1>
<p class="muted note-top">${message}</p>
<a href="/rewards" class="btn-secondary-link">Open Partner Dashboard</a>
</div></div></body></html>`);
  });

  app.post('/rewards/api/partner/resend-verification', async (req, res) => {
    const pid = getPartnerUid(req);
    if (!pid || !pool) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const r = await pool.query('SELECT id, name, email, email_verified FROM rewards.partners WHERE id=$1', [pid]);
    if (r.rowCount === 0) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const p = r.rows[0];
    if (p.email_verified) {
      return res.json({ sent: false, message: 'Email is already verified.' });
    }
    const emailRes = await issueAndSendPartnerVerification(p).catch((e) => ({ sent: false, error: e.message }));
    if (!emailRes.sent) {
      return res.status(503).json({ error: 'EMAIL_SEND_FAILED', message: emailRes.error || 'Email service not configured yet.' });
    }
    return res.json({ sent: true, message: 'Verification email sent! Check your inbox.' });
  });

  app.post('/rewards/api/partner/telegram/send-otp', async (req, res) => {
    const pid = getPartnerUid(req);
    if (!pid || !pool) return res.status(401).json({ error: 'UNAUTHORIZED' });
    if (!config.telegramBotToken) {
      return res.status(503).json({
        error: 'TELEGRAM_NOT_CONFIGURED',
        message: 'Telegram Bot is not configured on the server yet.',
      });
    }
    const r = await pool.query('SELECT * FROM rewards.partners WHERE id=$1', [pid]);
    if (r.rowCount === 0) return res.status(401).json({ error: 'UNAUTHORIZED' });
    let chatId = r.rows[0].telegram_chat_id || '';
    const providedChatId = String(req.body?.chatId || '').trim();
    if (providedChatId) {
      if (!/^-?\d{5,20}$/.test(providedChatId)) {
        return res.status(400).json({ error: 'INVALID_CHAT_ID', message: 'Enter a valid numeric Telegram Chat ID.' });
      }
      await pool.query(
        `UPDATE rewards.partners
         SET telegram_verified = CASE WHEN telegram_chat_id IS DISTINCT FROM $2 THEN FALSE ELSE telegram_verified END,
             telegram_chat_id = $2
         WHERE id = $1`,
        [pid, providedChatId]
      );
      chatId = providedChatId;
    }
    if (!chatId) {
      return res.status(400).json({
        error: 'MISSING_CHAT_ID',
        message: 'Link the Telegram bot or enter your numeric Chat ID first.',
      });
    }
    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    await pool.query(
      'UPDATE rewards.partners SET telegram_otp_hash=$2, telegram_otp_expires_at=$3, telegram_otp_attempts=0 WHERE id=$1',
      [pid, hashOtp(otp, config.sessionSecret), expiresAt]
    );
    const sent = await sendTelegramMessage(
      config,
      chatId,
      `InstaGrab Partners verification code: ${otp}\n\nThis code expires in 10 minutes. Never share it with anyone.`
    );
    if (!sent) {
      return res.status(502).json({
        error: 'TELEGRAM_SEND_FAILED',
        message: 'Could not send Telegram OTP. Make sure you pressed Start on the bot first.',
      });
    }
    return res.json({ sent: true, message: '6-digit OTP sent to your Telegram!' });
  });

  app.post('/rewards/api/partner/telegram/verify-otp', async (req, res) => {
    const pid = getPartnerUid(req);
    if (!pid || !pool) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const otp = String(req.body?.otp || '').trim();
    if (!/^\d{6}$/.test(otp)) {
      return res.status(400).json({ error: 'INVALID_OTP', message: 'Enter the 6-digit code from Telegram.' });
    }
    const r = await pool.query('SELECT * FROM rewards.partners WHERE id=$1', [pid]);
    if (r.rowCount === 0 || !r.rows[0].telegram_otp_hash) {
      return res.status(400).json({ error: 'NO_OTP_REQUESTED', message: 'Request a new OTP first.' });
    }
    const p = r.rows[0];
    if (p.telegram_otp_expires_at && new Date(p.telegram_otp_expires_at).getTime() < Date.now()) {
      await pool.query('UPDATE rewards.partners SET telegram_otp_hash=NULL, telegram_otp_expires_at=NULL WHERE id=$1', [pid]);
      return res.status(400).json({ error: 'OTP_EXPIRED', message: 'OTP expired. Please request a new code.' });
    }
    const attempts = Number(p.telegram_otp_attempts || 0);
    if (attempts >= 5) {
      await pool.query('UPDATE rewards.partners SET telegram_otp_hash=NULL WHERE id=$1', [pid]);
      return res.status(400).json({ error: 'TOO_MANY_ATTEMPTS', message: 'Too many wrong attempts. Request a new OTP.' });
    }
    if (!safeEqual(hashOtp(otp, config.sessionSecret), p.telegram_otp_hash)) {
      const nextAttempts = attempts + 1;
      await pool.query('UPDATE rewards.partners SET telegram_otp_attempts=$2 WHERE id=$1', [pid, nextAttempts]);
      return res.status(400).json({ error: 'INVALID_OTP', message: `Wrong code. ${Math.max(0, 5 - nextAttempts)} attempts left.` });
    }
    await pool.query(
      'UPDATE rewards.partners SET telegram_verified=TRUE, telegram_otp_hash=NULL, telegram_otp_expires_at=NULL, telegram_otp_attempts=0 WHERE id=$1',
      [pid]
    );
    return res.json({ verified: true, message: 'Telegram verified!' });
  });

  app.post('/rewards/api/auth/login', async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const email = String(req.body?.email || '').trim().toLowerCase();
    const pw = String(req.body?.password || '');
    const r = await pool.query('SELECT * FROM rewards.partners WHERE email=$1', [email]);
    if (r.rowCount === 0 || !checkPw(pw, r.rows[0].password_hash)) return res.status(401).json({ message: 'Invalid email or password.' });
    const tok = signToken(config.sessionSecret, { pid: r.rows[0].id, exp: Date.now() + 7 * 86400000 });
    res.setHeader('Set-Cookie', `${PARTNER_COOKIE}=${encodeURIComponent(tok)}; Path=/; Max-Age=604800; HttpOnly; SameSite=Lax${config.isProduction ? '; Secure' : ''}`);
    return res.json({ ok: true });
  });

  app.post('/rewards/api/auth/logout', (_req, res) => {
    res.setHeader('Set-Cookie', `${PARTNER_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
    return res.json({ ok: true });
  });

  app.get('/rewards/api/partner/me', async (req, res) => {
    const pid = getPartnerUid(req);
    if (!pid || !pool) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const r = await pool.query('SELECT * FROM rewards.partners WHERE id=$1', [pid]);
    if (r.rowCount === 0) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const p = r.rows[0];
    const [comms, pos] = await Promise.all([
      pool.query('SELECT order_id AS "orderId", sale_amount_inr AS "saleAmountInr", commission_inr AS "commissionInr" FROM rewards.commissions WHERE partner_id=$1 ORDER BY created_at DESC LIMIT 50', [pid]),
      pool.query('SELECT amount_inr AS "amountInr", method, destination, status FROM rewards.payouts WHERE partner_id=$1 ORDER BY created_at DESC LIMIT 50', [pid]),
    ]);
    return res.json({
      partner: {
        id: p.id, name: p.name, email: p.email, emailVerified: Boolean(p.email_verified),
        telegramVerified: Boolean(p.telegram_verified), telegramChatId: p.telegram_chat_id || null,
        refCode: p.ref_code, cashBalanceInr: Number(p.cash_balance_inr || 0),
        promoCreditsInr: Number(p.promo_credits_inr || 0), salesCount: Number(p.sales_count || 0),
        clicks: Number(p.clicks || 0), totalWithdrawnInr: Number(p.total_withdrawn_inr || 0),
      },
      referralLink: `${config.publicBaseUrl}/?ref=${p.ref_code}`,
      telegram: { configured: Boolean(config.telegramBotToken), deepLink: `https://t.me/${config.telegramBotUsername}?start=${p.ref_code}` },
      history: { commissions: comms.rows, payouts: pos.rows },
    });
  });

  app.post('/rewards/api/partner/payouts', async (req, res) => {
    const pid = getPartnerUid(req);
    if (!pid || !pool) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const r = await pool.query('SELECT * FROM rewards.partners WHERE id=$1', [pid]);
    if (r.rowCount === 0) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const p = r.rows[0];
    if (!p.email_verified) {
      return res.status(403).json({
        error: 'EMAIL_NOT_VERIFIED',
        message: 'Please verify your email address first before requesting a payout.',
      });
    }
    const amt = Math.round(Number(req.body?.amountInr || 0) * 100) / 100;
    const method = String(req.body?.method || 'upi').toLowerCase();
    const dest = String(req.body?.destination || '').trim();
    if (amt < 100) return res.status(400).json({ message: 'Minimum payout is ₹100.' });
    if (amt > Number(p.cash_balance_inr)) return res.status(400).json({ message: 'Insufficient withdrawable cash commission balance.' });
    if (dest.length < 5) return res.status(400).json({ message: 'Enter a valid UPI ID or USDT address.' });
    const now = new Date().toISOString();
    await pool.query('UPDATE rewards.partners SET cash_balance_inr=cash_balance_inr-$2 WHERE id=$1', [pid, amt]);
    await pool.query('INSERT INTO rewards.payouts (id,partner_id,partner_email,ref_code,amount_inr,method,destination,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,\'pending\',$8,$8)', [crypto.randomUUID(), pid, p.email, p.ref_code, amt, method, dest.slice(0, 120), now]);
    sendTelegramMessage(config, config.telegramAdminChatId, `New Payout Request!\nPartner: ${p.email}\nAmount: ₹${amt}\nMethod: ${method.toUpperCase()}\nTo: ${dest}`).catch(() => {});
    return res.status(201).json({ ok: true });
  });

  // ===== 10. RECEIPTS LOOKUP & AFFILIATE REDIRECT =====
  app.get('/affiliate', (_req, res) => res.redirect('/rewards'));
  app.get('/receipts', async (_req, res) => {
    let rows = [];
    if (pool) {
      const r = await pool.query('SELECT id, network, expected_amount_formatted, status, paid_at FROM payments.invoices ORDER BY created_at DESC LIMIT 20').catch(() => ({ rows: [] }));
      rows = r.rows;
    }
    const items = rows.length
      ? rows.map((x) => `<div class="wallet-card"><div class="wallet-label">${escapeHtml(x.id)} &bull; ${escapeHtml(x.network)} &bull; ${escapeHtml(x.status.toUpperCase())}</div><code class="wallet-addr">${escapeHtml(x.expected_amount_formatted)} USDT</code></div>`).join('')
      : '<p class="sub">No receipts yet.</p>';
    res.type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Receipts — InstaGrab</title><link rel="stylesheet" href="/static/zapupi.css"></head>
<body><main class="shell"><section class="card"><div class="brand"><span class="dot"></span>InstaGrab Receipts</div>
<h1>Recent Invoices &amp; Receipts</h1>${items}
<a class="back-link" href="/portal">Lookup License Key</a><a class="back-link" href="/">Back to Home</a></section></main></body></html>`);
  });

  app.use((_req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  return app;
}

module.exports = { createApp };
