const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

test('unified server serves all real pages, APIs, and protects admin routes', async () => {
  const config = loadConfig({
    NODE_ENV: 'test',
    ADMIN_API_KEY: 'test-adm-key',
    ADMIN_PANEL_PASSWORD: 'test-panel-password',
    ZAPUPI_API_KEY: 'zap_test',
    TRON_WALLET_ADDRESS: 'TTestWallet',
  });
  const app = createApp(config, null);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    for (const p of ['/', '/health', '/status', '/status/data', '/portal', '/zapupi/pay', '/zapupi/info', '/pay/usdt', '/admin', '/rewards', '/receipts', '/affiliate', '/ext/config', '/mobile/app/config', '/robots.txt', '/sitemap.xml']) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `Expected 200 for ${p}, got ${r.status}`);
    }

    const landingHtml = await (await fetch(`${base}/`)).text();
    assert.ok(!landingHtml.includes('usdt-payment-verifier.onrender.com'), 'No stale Render USDT URL in landing.html');
    assert.ok(!landingHtml.includes('instagrab-rewards-server.onrender.com'), 'No stale Render Rewards URL in landing.html');

    const unauth = await fetch(`${base}/admin/api/overview`);
    assert.equal(unauth.status, 401);

    const badLogin = await fetch(`${base}/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    const login = await fetch(`${base}/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-panel-password' }),
    });
    assert.equal(login.status, 200);
    assert.match(login.headers.get('set-cookie') || '', /^ig_unified_admin=/);

    const licVerify = await fetch(`${base}/licenses/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'IGPRO-TEST-0000-0000' }),
    });
    assert.equal(licVerify.status, 503); // no pool in unit test

    const mobReg = await fetch(`${base}/mobile/app/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'mob-1' }),
    });
    assert.equal(mobReg.status, 200);
  } finally {
    server.close();
  }
});
