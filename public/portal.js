(() => {
  const tabKey = document.getElementById('tabKey');
  const tabOrder = document.getElementById('tabOrder');
  const keyFields = document.getElementById('keyFields');
  const orderFields = document.getElementById('orderFields');
  const lookupForm = document.getElementById('lookupForm');
  const lookupBtn = document.getElementById('lookupBtn');
  const licenseKeyInput = document.getElementById('licenseKeyInput');
  const invoiceIdInput = document.getElementById('invoiceIdInput');
  const emailInput = document.getElementById('emailInput');
  const msgBox = document.getElementById('msgBox');
  const resultView = document.getElementById('resultView');
  const statusBadge = document.getElementById('statusBadge');
  const planText = document.getElementById('planText');
  const foundKey = document.getElementById('foundKey');
  const copyKeyBtn = document.getElementById('copyKeyBtn');
  const metaInvoice = document.getElementById('metaInvoice');
  const metaPayment = document.getElementById('metaPayment');
  const metaDate = document.getElementById('metaDate');
  const metaSeats = document.getElementById('metaSeats');
  const deviceList = document.getElementById('deviceList');

  let mode = 'key';
  let lastAuth = null;

  function showMsg(text, type = 'error') {
    if (!text) {
      msgBox.className = 'msg hidden';
      msgBox.textContent = '';
      return;
    }
    msgBox.textContent = text;
    msgBox.className = `msg ${type}`;
  }

  function setMode(next) {
    mode = next;
    tabKey.classList.toggle('active', next === 'key');
    tabOrder.classList.toggle('active', next === 'order');
    keyFields.classList.toggle('hidden', next !== 'key');
    orderFields.classList.toggle('hidden', next !== 'order');
    showMsg('');
  }

  function renderDevices(devices, activeDevices, maxDevices) {
    metaSeats.textContent = `${activeDevices} / ${maxDevices}`;
    deviceList.replaceChildren();

    if (!devices || devices.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'device-empty';
      empty.textContent = 'No browsers activated yet. All seats are available.';
      deviceList.appendChild(empty);
      return;
    }

    for (const d of devices) {
      const row = document.createElement('div');
      row.className = 'device-row';

      const info = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'device-name';
      title.textContent = d.deviceLabel || 'Browser device';
      const sub = document.createElement('div');
      sub.className = 'device-meta';
      const seen = d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleDateString() : '—';
      sub.textContent = `${d.deviceIdMasked}${d.extensionVersion ? ` · v${d.extensionVersion}` : ''} · Last seen ${seen}`;
      info.append(title, sub);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'release-btn';
      btn.textContent = 'Release';
      btn.addEventListener('click', () => releaseDevice(d.deviceId, btn));

      row.append(info, btn);
      deviceList.appendChild(row);
    }
  }

  async function releaseDevice(deviceId, btn) {
    if (!lastAuth) return;
    btn.disabled = true;
    btn.textContent = '…';
    showMsg('');
    try {
      const res = await fetch('/portal/release-device', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...lastAuth, deviceId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || 'Could not release device.');
      renderDevices(data.devices, data.activeDevices, data.maxDevices);
      showMsg(data.message || 'Device seat released.', 'ok');
    } catch (err) {
      showMsg(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Release';
    }
  }

  tabKey.addEventListener('click', () => setMode('key'));
  tabOrder.addEventListener('click', () => setMode('order'));

  copyKeyBtn.addEventListener('click', async () => {
    const key = (foundKey.textContent || '').trim();
    if (!key) return;
    try {
      await navigator.clipboard.writeText(key);
      copyKeyBtn.textContent = 'Copied';
      setTimeout(() => (copyKeyBtn.textContent = 'Copy'), 1500);
    } catch {}
  });

  lookupForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    showMsg('');
    resultView.classList.add('hidden');

    const payload =
      mode === 'key'
        ? { mode: 'key', licenseKey: licenseKeyInput.value.trim() }
        : {
            mode: 'order',
            invoiceId: invoiceIdInput.value.trim(),
            email: emailInput.value.trim(),
          };

    lookupBtn.disabled = true;
    lookupBtn.textContent = 'Checking…';
    try {
      const res = await fetch('/portal/lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || 'No matching license found.');

      const lic = data.license;
      lastAuth = payload;
      statusBadge.className = lic.revoked ? 'badge badge-fail' : 'badge badge-ok';
      statusBadge.textContent = lic.revoked ? 'Revoked' : 'Active';
      planText.textContent = `${String(lic.plan || 'lifetime').toUpperCase()} · ${String(lic.source || 'paid').toUpperCase()}`;
      foundKey.textContent = lic.licenseKey;
      metaInvoice.textContent = lic.invoiceId || 'Manual';
      metaPayment.textContent =
        [lic.paymentNetwork, lic.paymentAmount || lic.paymentFiat].filter(Boolean).join(' · ') || '—';
      metaDate.textContent = lic.createdAt ? new Date(lic.createdAt).toLocaleDateString() : '—';
      renderDevices(lic.devices, lic.activeDevices, lic.maxDevices);
      resultView.classList.remove('hidden');
      if (lic.revoked && lic.revokedReason) {
        showMsg(`Revoked: ${lic.revokedReason}`, 'error');
      }
    } catch (err) {
      showMsg(err.message, 'error');
    } finally {
      lookupBtn.disabled = false;
      lookupBtn.textContent = 'Look up license';
    }
  });
})();
