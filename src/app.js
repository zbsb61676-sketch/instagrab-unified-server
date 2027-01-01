const crypto = require('crypto');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const {
  safeEqual,
  generateLicenseKey,
  maskKey,
  signToken,
  verifyToken,
  parseCookies,
  escapeHtml,
  sendTelegramMessage,
  sendLicenseEmail,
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
      const r = await fetch('https://zapupi.com/api/order-status', {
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
    res.json({
      service: 'instagrab-unified-server',
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      database: pool ? 'postgres' : 'not_configured',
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
      const apiRes = await fetch('https://zapupi.com/api/create-order', {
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

  // ===== 6. REAL AUTO-VERIFIED USDT CHECKOUT (/pay/usdt, /api/usdt/*, /pay/:id) =====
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

  app.get(['/pay', '/pay/usdt', '/buy/instagrab-pro'], (_req, res) =>
    res.sendFile(path.join(publicDir, 'usdt-pay.html'))
  );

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

  app.post('/api/usdt/invoices', async (req, res) => {
    if (!pool) return res.status(503).json({ message: 'Database not configured.' });
    const net = String(req.body?.network || 'TRC20').toUpperCase();
    const wallets = {
      TRC20: config.tronWallet,
      BEP20: config.bscWallet,
      ERC20: config.ethWallet || config.bscWallet,
      APTOS: config.aptosWallet,
    };
    const recipient = wallets[net];
    if (!recipient) {
      return res.status(503).json({ message: `${net} wallet is not configured on the server.` });
    }
    const baseMicro = BigInt(Math.round(Number(config.productPriceUsdt || 6) * 1_000_000));
    // Unique micro-amount offset (0.0100 to 0.0999 USDT) to match concurrent buyers accurately
    const offsetUnits = (crypto.randomInt(100, 999)) * 100; // 10,000..99,900 micro
    const expectedMicro = baseMicro + BigInt(offsetUnits);
    const formatted = (Number(expectedMicro) / 1_000_000).toFixed(4);
    const id = `INV${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const buyerEmail = String(req.body?.email || '').trim().toLowerCase() || null;
    const refCode = String(req.body?.refCode || '').trim().toUpperCase() || null;
    const now = new Date();
    const exp = new Date(now.getTime() + 30 * 60 * 1000);
    const metaJson = JSON.stringify({ productTitle: 'InstaGrab PRO (Lifetime)', buyerEmail, refCode });

    await pool.query(
      `INSERT INTO payments.invoices
        (id, network, recipient_address, base_amount_micro, expected_amount_micro, amount_offset,
         expected_amount_formatted, status, metadata_json, required_confirmations, fiat_currency, fiat_amount,
         delivery_type, delivery_label, expires_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,1,'INR',$9,'keys','InstaGrab PRO License',$10,$11,$11)`,
      [
        id,
        net,
        recipient,
        baseMicro.toString(),
        expectedMicro.toString(),
        offsetUnits,
        formatted,
        metaJson,
        String(config.priceInr),
        exp.toISOString(),
        now.toISOString(),
      ]
    );
    return res.status(201).json({
      invoice: { id, network: net, walletAddress: recipient, expectedAmount: formatted, status: 'pending', expiresAt: exp.toISOString() },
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
    return res.json({
      invoice: {
        id: inv.id,
        network: inv.network,
        walletAddress: inv.recipient_address,
        expectedAmount: inv.expected_amount_formatted,
        status: inv.status,
        txHash: inv.tx_hash || null,
        licenseKey: inv.status === 'paid' ? inv.delivery_content || null : null,
        expiresAt: inv.expires_at,
      },
    });
  });

  app.get('/pay/:id', (_req, res) => res.sendFile(path.join(publicDir, 'usdt-invoice.html')));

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

  // ===== 8. ADMIN PORTAL (/admin) & PROTECTED API (/admin/api/*) =====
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
    const [lic, act, mob, inv, part] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS cnt FROM instagrab.licenses').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM instagrab.license_activations').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM mobile.devices').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM receipts.invoices').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM rewards.partners').catch(() => ({ rows: [{ cnt: 0 }] })),
    ]);
    return res.json({ licenses: lic.rows[0].cnt, activeDevices: act.rows[0].cnt, mobileDevices: mob.rows[0].cnt, receipts: inv.rows[0].cnt, partners: part.rows[0].cnt });
  });

  app.post('/admin/api/licenses/issue', requireAdmin, async (req, res) => {
    if (!pool) return res.status(503).json({ error: 'DATABASE_NOT_CONFIGURED' });
    const invId = String(req.body?.invoiceId || `ADM_${Date.now()}`);
    const key = await mintLicenseInDb({
      invoiceId: invId,
      source: 'admin',
      buyerEmail: req.body?.email || null,
      network: 'ADMIN',
      amountLabel: 'manual',
    });
    return res.status(201).json({ ok: true, key, invoiceId: invId });
  });

  app.get('/admin', (_req, res) => {
    res.type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>InstaGrab Admin — Unified Server</title><link rel="stylesheet" href="/static/landing.css"></head>
<body><main class="container doc"><h1>InstaGrab Unified Server Admin</h1>
<p class="updated">Single Render Free service &bull; All modules connected to Supabase Postgres.</p>
<div class="callout"><a href="/health">/health</a> &bull; <a href="/status">/status</a> &bull; <a href="/portal">/portal</a> &bull; <a href="/zapupi/pay">/zapupi/pay</a> &bull; <a href="/pay/usdt">/pay/usdt</a></div>
<p>Protected API endpoints require <code>Authorization: Bearer ADMIN_API_KEY</code> or session login via <code>POST /admin/auth/login</code>.</p>
</main></body></html>`);
  });

  app.get(['/receipts', '/rewards', '/affiliate'], (req, res) => {
    res.type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>InstaGrab — ${escapeHtml(req.path.slice(1))}</title><link rel="stylesheet" href="/static/landing.css"></head>
<body><main class="container doc"><h1>InstaGrab ${escapeHtml(req.path.slice(1).toUpperCase())}</h1>
<p class="updated">Running inside instagrab-unified-server (Supabase Postgres connected).</p>
<p><a href="/">Back to Home</a> &bull; <a href="/portal">Manage License</a> &bull; <a href="/status">System Status</a></p>
</main></body></html>`);
  });

  app.use((_req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  return app;
}

module.exports = { createApp };
