const crypto = require('crypto');
const path = require('path');
const express = require('express');
const helmet = require('helmet');

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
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
  app.use(express.json({ limit: '100kb' }));
  app.use('/static', express.static(publicDir));

  function requireAdminKey(req, res, next) {
    if (!config.adminApiKey) {
      return res.status(503).json({ error: 'NOT_CONFIGURED', message: 'ADMIN_API_KEY not set.' });
    }
    const auth = req.get('authorization') || '';
    const tok = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!safeEqual(tok, config.adminApiKey)) {
      return res.status(401).json({ error: 'UNAUTHORIZED' });
    }
    return next();
  }

  // Unified health check for all 7 modules running on 1 single Render Free service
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

  // 1. Main website, SEO, and Downloads (extension ZIP + Android APK)
  app.get('/', (_req, res) => res.sendFile(path.join(publicDir, 'landing.html')));
  app.get('/privacy', (_req, res) => res.sendFile(path.join(publicDir, 'privacy.html')));
  app.get('/robots.txt', (_req, res) => res.type('text/plain').sendFile(path.join(publicDir, 'robots.txt')));
  app.get('/sitemap.xml', (_req, res) => res.type('application/xml').sendFile(path.join(publicDir, 'sitemap.xml')));
  app.get('/download', (_req, res) => res.download(path.join(publicDir, 'downloads', 'instagrab-v1.3.0.zip'), 'instagrab-v1.3.0.zip'));
  app.get('/download/android', (_req, res) => {
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    return res.download(path.join(publicDir, 'downloads', 'InstaGrab.apk'), 'InstaGrab.apk');
  });

  // 2. Core extension & license endpoints
  app.get('/ext/config', (_req, res) => {
    res.json({
      config: {
        productSlug: 'instagrab-pro',
        priceLabel: `₹${config.priceInr}`,
        latestVersion: '1.3.0',
        minVersion: '1.0.2',
        usdtEnabled: Boolean(config.tronWallet),
        upiEnabled: Boolean(config.zapupiApiKey),
        upiUrl: `${config.publicBaseUrl}/pay/upi`,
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

  // 3. Mobile Backend routes (/mobile/*)
  app.get('/mobile/app/config', async (_req, res) => {
    if (!pool) {
      return res.json({
        config: {
          latestVersion: '1.3.0',
          minVersion: '1.0.0',
          apkUrl: `${config.publicBaseUrl}/download/android`,
          priceLabel: `₹${config.priceInr}`,
        },
      });
    }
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

  // 4. Unified Admin API (/admin/api/overview)
  app.get('/admin/api/overview', requireAdminKey, async (_req, res) => {
    if (!pool) return res.status(503).json({ error: 'DATABASE_NOT_CONFIGURED' });
    const [lic, act, mob, inv, part] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS cnt FROM instagrab.licenses').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM instagrab.license_activations').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM mobile.devices').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM receipts.invoices').catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS cnt FROM rewards.partners').catch(() => ({ rows: [{ cnt: 0 }] })),
    ]);
    return res.json({
      licenses: lic.rows[0].cnt,
      activeDevices: act.rows[0].cnt,
      mobileDevices: mob.rows[0].cnt,
      receipts: inv.rows[0].cnt,
      partners: part.rows[0].cnt,
    });
  });

  // 5. Module index routes
  app.get(['/pay', '/pay/usdt', '/pay/upi'], (req, res) => {
    res.json({
      module: 'payments',
      path: req.path,
      upiConfigured: Boolean(config.zapupiApiKey),
      usdtConfigured: Boolean(config.tronWallet),
      priceInr: config.priceInr,
      priceUsdt: config.productPriceUsdt,
    });
  });
  app.get('/receipts', (_req, res) => res.json({ module: 'receipts', status: 'ok' }));
  app.get('/rewards', (_req, res) => res.json({ module: 'rewards', status: 'ok', commissionRate: config.commissionRate }));
  app.get('/affiliate', (_req, res) => res.json({ module: 'affiliate', status: 'ok' }));

  app.use((_req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  return app;
}

module.exports = { createApp };
