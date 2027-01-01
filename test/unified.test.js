const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

test('unified server serves website, downloads, health, and protects admin overview', async () => {
  const config = loadConfig({ NODE_ENV: 'test', ADMIN_API_KEY: 'test-adm-key' });
  const app = createApp(config, null);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const h = await fetch(`${base}/health`);
    assert.equal(h.status, 200);
    const hj = await h.json();
    assert.equal(hj.service, 'instagrab-unified-server');
    assert.equal(hj.modules.core, true);

    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);

    const cfg = await fetch(`${base}/ext/config`);
    assert.equal(cfg.status, 200);

    const mob = await fetch(`${base}/mobile/app/config`);
    assert.equal(mob.status, 200);
    assert.equal((await mob.json()).config.latestVersion, '1.3.0');

    const unauth = await fetch(`${base}/admin/api/overview`);
    assert.equal(unauth.status, 401);
  } finally {
    server.close();
  }
});
