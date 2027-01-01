(function () {
  const loginView = document.getElementById('login-view');
  const appView = document.getElementById('app-view');
  const loginForm = document.getElementById('login-form');
  const loginErr = document.getElementById('login-error');
  const toastEl = document.getElementById('toast');

  let activeTab = 'overview';

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { toastEl.hidden = true; }, 3500);
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v);
      }
    }
    if (children) {
      for (const c of children) if (c) node.appendChild(c);
    }
    return node;
  }

  async function apiFetch(rawUrl, opts = {}) {
    const url = rawUrl.startsWith('/api/auth/') ? rawUrl.replace('/api/auth/', '/admin/auth/') : rawUrl.startsWith('/api/') ? rawUrl.replace('/api/', '/admin/api/') : rawUrl;
    const res = await fetch(url, {
      ...opts,
      headers: {
        Accept: 'application/json',
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
    });
    if (res.status === 401 && url !== '/api/auth/login') {
      showLogin();
      throw new Error('Unauthorized');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    return data;
  }

  function showLogin() {
    appView.hidden = true;
    loginView.hidden = false;
  }

  function showApp() {
    loginView.hidden = true;
    appView.hidden = false;
    loadActiveTab();
  }

  function switchTab(name) {
    activeTab = name;
    document.querySelectorAll('.tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === name);
    });
    document.querySelectorAll('[data-panel]').forEach((p) => {
      p.hidden = p.dataset.panel !== name;
    });
    loadActiveTab();
  }

  async function loadActiveTab() {
    if (activeTab === 'overview') return loadOverview();
    if (activeTab === 'mobile') return loadMobileConfig();
    if (activeTab === 'licenses') return loadLicenses();
    if (activeTab === 'rewards') return loadRewards();
    if (activeTab === 'health') return loadHealth();
  }

  async function loadOverview() {
    const grid = document.getElementById('kpi-grid');
    const details = document.getElementById('overview-details');
    const upd = document.getElementById('overview-updated');
    try {
      const data = await apiFetch('/api/overview');
      upd.textContent = 'Updated ' + new Date(data.generatedAt).toLocaleTimeString();

      grid.textContent = '';
      const ig = data.instagrab?.data || {};
      const mob = data.mobile?.data || {};
      const rc = data.receipts?.data || {};
      const usdt = data.usdt?.data || {};

      const kpis = [
        ['Licenses Issued', ig.totalLicenses ?? ig.stats?.totalLicenses ?? '—', data.instagrab.ok ? 'instagrab-backend' : data.instagrab.error],
        ['Active Devices', ig.activeDevices ?? ig.stats?.activeDevices ?? '—', 'PC + Android seats'],
        ['Mobile App Devices', mob.stats?.totalDevices ?? mob.totalDevices ?? '—', data.mobile.ok ? 'instagrab-mobile-backend' : data.mobile.error],
        ['Receipts / Invoices', rc.stats?.totalInvoices ?? rc.stats?.paidReceipts ?? '—', data.receipts.ok ? `${rc.stats?.paidReceipts ?? 0} paid • ${rc.stats?.totalUsdtRevenue ?? '0'} USDT` : data.receipts.error],
        ['USDT Invoices', usdt.total ?? usdt.invoices?.length ?? '—', data.usdt.ok ? 'usdt-payment-verifier' : data.usdt.error],
      ];
      for (const [label, val, sub] of kpis) {
        grid.appendChild(el('div', { class: 'kpi' }, [
          el('div', { class: 'kpi-label', text: label }),
          el('div', { class: 'kpi-val', text: String(val) }),
          el('div', { class: 'muted', text: sub || '' }),
        ]));
      }

      details.textContent = '';
      const feeds = [
        ['InstaGrab Backend', data.instagrab],
        ['USDT Payment Verifier', data.usdt],
        ['Receipts & Data Server', data.receipts],
        ['Mobile Backend', data.mobile],
        ['Rewards & Affiliate Server', data.rewards],
      ];
      for (const [name, feed] of feeds) {
        details.appendChild(el('div', { class: 'list-row' }, [
          el('span', { text: name }),
          el('span', {
            class: 'badge ' + (feed.ok ? 'badge-ok' : 'badge-err'),
            text: feed.ok ? 'CONNECTED' : (feed.error || 'OFFLINE'),
          }),
        ]));
      }
    } catch (e) {
      if (e.message !== 'Unauthorized') showToast('Overview error: ' + e.message);
    }
  }

  async function loadMobileConfig() {
    try {
      const res = await apiFetch('/api/mobile/config');
      const cfg = res.config || {};
      document.getElementById('m-latest').value = cfg.latestVersion || '';
      document.getElementById('m-min').value = cfg.minVersion || '';
      document.getElementById('m-apk-url').value = cfg.apkUrl || '';
      document.getElementById('m-notes').value = cfg.releaseNotes || '';
      document.getElementById('m-price').value = cfg.priceLabel || '';
      document.getElementById('m-maint').checked = Boolean(cfg.maintenanceMode);
    } catch (e) {
      if (e.message !== 'Unauthorized') showToast('Could not load mobile config: ' + e.message);
    }
  }

  async function loadLicenses() {
    const tbody = document.getElementById('licenses-tbody');
    tbody.textContent = '';
    try {
      const data = await apiFetch('/api/licenses');
      const list = data.licenses || data.items || [];
      if (!list.length) {
        tbody.appendChild(el('tr', null, [
          el('td', { colspan: '5', class: 'muted', text: 'No licenses found.' }),
        ]));
        return;
      }
      for (const lic of list.slice(0, 50)) {
        const key = lic.key || '';
        const status = lic.revoked ? 'REVOKED' : 'ACTIVE';
        const actions = el('div', { class: 'row-actions' }, [
          el('button', {
            type: 'button',
            class: 'btn-small',
            text: 'Reset Seats',
            onclick: async () => {
              try {
                await apiFetch(`/api/licenses/${encodeURIComponent(key)}/reset-devices`, { method: 'POST' });
                showToast(`Reset seats for ${key}`);
                loadLicenses();
              } catch (e) { showToast(e.message); }
            },
          }),
          el('button', {
            type: 'button',
            class: 'btn-small ' + (lic.revoked ? '' : 'btn-danger'),
            text: lic.revoked ? 'Restore' : 'Revoke',
            onclick: async () => {
              try {
                await apiFetch(`/api/licenses/${encodeURIComponent(key)}/revoke`, {
                  method: 'POST',
                  body: JSON.stringify({ revoked: !lic.revoked }),
                });
                showToast(`${lic.revoked ? 'Restored' : 'Revoked'} ${key}`);
                loadLicenses();
              } catch (e) { showToast(e.message); }
            },
          }),
        ]);
        tbody.appendChild(el('tr', null, [
          el('td', { class: 'mono', text: key }),
          el('td', { text: lic.buyerEmail || lic.email || '—' }),
          el('td', { text: `${lic.deviceCount ?? 0}/${lic.maxDevices ?? 2}` }),
          el('td', null, [el('span', { class: 'badge ' + (lic.revoked ? 'badge-err' : 'badge-ok'), text: status })]),
          el('td', null, [actions]),
        ]));
      }
    } catch (e) {
      tbody.appendChild(el('tr', null, [
        el('td', { colspan: '5', class: 'muted', text: e.message }),
      ]));
    }
  }

  async function loadRewards() {
    const payoutBox = document.getElementById('payouts-admin-list');
    const tbody = document.getElementById('partners-tbody');
    payoutBox.textContent = '';
    tbody.textContent = '';
    try {
      const [poRes, paRes] = await Promise.all([
        apiFetch('/api/rewards/payouts'),
        apiFetch('/api/rewards/partners'),
      ]);
      const payouts = poRes.payouts || [];
      if (!payouts.length) {
        payoutBox.appendChild(el('p', { class: 'muted', text: 'No payout requests yet.' }));
      } else {
        for (const po of payouts) {
          const actions = po.status === 'pending'
            ? el('div', { class: 'row-actions' }, [
                el('button', {
                  type: 'button',
                  class: 'btn-small',
                  text: 'Mark Paid',
                  onclick: async () => {
                    try {
                      await apiFetch(`/api/rewards/payouts/${encodeURIComponent(po.id)}/status`, {
                        method: 'POST',
                        body: JSON.stringify({ status: 'paid' }),
                      });
                      showToast(`Marked ₹${po.amountInr} payout as paid.`);
                      loadRewards();
                    } catch (e) { showToast(e.message); }
                  },
                }),
                el('button', {
                  type: 'button',
                  class: 'btn-small btn-danger',
                  text: 'Reject (Refund)',
                  onclick: async () => {
                    try {
                      await apiFetch(`/api/rewards/payouts/${encodeURIComponent(po.id)}/status`, {
                        method: 'POST',
                        body: JSON.stringify({ status: 'rejected' }),
                      });
                      showToast(`Rejected & refunded ₹${po.amountInr}.`);
                      loadRewards();
                    } catch (e) { showToast(e.message); }
                  },
                }),
              ])
            : el('span', { class: 'badge ' + (po.status === 'paid' ? 'badge-ok' : 'badge-err'), text: po.status.toUpperCase() });
          payoutBox.appendChild(el('div', { class: 'list-row' }, [
            el('span', { text: `₹${po.amountInr} • ${po.partnerEmail} • ${po.method.toUpperCase()} (${po.destination})` }),
            actions,
          ]));
        }
      }

      const partners = paRes.partners || [];
      if (!partners.length) {
        tbody.appendChild(el('tr', null, [
          el('td', { colspan: '6', class: 'muted', text: 'No partners registered yet.' }),
        ]));
      } else {
        for (const p of partners) {
          tbody.appendChild(el('tr', null, [
            el('td', { text: `${p.name} (${p.email})` }),
            el('td', { class: 'mono', text: p.refCode }),
            el('td', { text: `₹${Number(p.cashBalanceInr || 0).toFixed(2)}` }),
            el('td', { text: `₹${Number(p.promoCreditsInr || 0).toFixed(2)}` }),
            el('td', { text: String(p.salesCount || 0) }),
            el('td', null, [
              el('button', {
                type: 'button',
                class: 'btn-small',
                text: 'Grant ₹100 → ₹200',
                onclick: async () => {
                  try {
                    await apiFetch('/api/rewards/credits/grant', {
                      method: 'POST',
                      body: JSON.stringify({ partnerId: p.id, prepaidInr: 100 }),
                    });
                    showToast(`Granted ₹200 non-withdrawable credits to ${p.email}`);
                    loadRewards();
                  } catch (e) { showToast(e.message); }
                },
              }),
            ]),
          ]));
        }
      }
    } catch (e) {
      payoutBox.appendChild(el('p', { class: 'muted', text: e.message }));
    }
  }

  async function loadHealth() {
    const grid = document.getElementById('health-grid');
    const upd = document.getElementById('health-updated');
    try {
      const data = await apiFetch('/api/services/health');
      upd.textContent = 'Checked ' + new Date(data.checkedAt).toLocaleTimeString();
      grid.textContent = '';
      for (const s of data.services) {
        grid.appendChild(el('div', { class: 'kpi' }, [
          el('div', { class: 'kpi-label', text: s.name }),
          el('div', { class: 'kpi-val', text: s.ok ? `${s.latencyMs} ms` : 'DOWN' }),
          el('span', { class: 'badge ' + (s.ok ? 'badge-ok' : 'badge-err'), text: s.ok ? `HTTP ${s.status}` : (s.error || `HTTP ${s.status}`) }),
          el('div', { class: 'muted', text: s.keyConfigured ? 'Admin key set' : 'No admin key set' }),
        ]));
      }
    } catch (e) {
      if (e.message !== 'Unauthorized') showToast('Health check error: ' + e.message);
    }
  }

  loginForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    loginErr.hidden = true;
    const password = document.getElementById('admin-password').value;
    try {
      await apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ password }),
      });
      document.getElementById('admin-password').value = '';
      showApp();
    } catch (e) {
      loginErr.textContent = e.message;
      loginErr.hidden = false;
    }
  });

  document.getElementById('logout-btn').addEventListener('click', async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    showLogin();
  });

  document.getElementById('refresh-btn').addEventListener('click', loadActiveTab);

  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('mobile-config-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await apiFetch('/api/mobile/config', {
        method: 'PATCH',
        body: JSON.stringify({
          latestVersion: document.getElementById('m-latest').value.trim(),
          minVersion: document.getElementById('m-min').value.trim(),
          apkUrl: document.getElementById('m-apk-url').value.trim(),
          releaseNotes: document.getElementById('m-notes').value.trim(),
          priceLabel: document.getElementById('m-price').value.trim(),
          maintenanceMode: document.getElementById('m-maint').checked,
        }),
      });
      showToast('Mobile release config published!');
    } catch (e) {
      showToast('Update failed: ' + e.message);
    }
  });

  document.getElementById('issue-license-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const res = await apiFetch('/api/licenses/issue', {
        method: 'POST',
        body: JSON.stringify({
          email: document.getElementById('issue-email').value.trim() || undefined,
          note: document.getElementById('issue-note').value.trim() || 'Issued from Admin Server',
        }),
      });
      document.getElementById('issue-email').value = '';
      document.getElementById('issue-note').value = '';
      showToast(`Issued key: ${res.license?.key || res.key || 'ok'}`);
      loadLicenses();
    } catch (e) {
      showToast('Issue failed: ' + e.message);
    }
  });

  // Boot
  apiFetch('/api/session')
    .then((s) => (s.authenticated ? showApp() : showLogin()))
    .catch(showLogin);
})();
