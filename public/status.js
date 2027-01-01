(() => {
  const overallText = document.getElementById('overallText');
  const overallBadge = document.getElementById('overallBadge');
  const serviceList = document.getElementById('serviceList');
  const checkedAt = document.getElementById('checkedAt');
  const refreshBtn = document.getElementById('refreshBtn');

  function labelFor(status) {
    if (status === 'operational') return { text: 'Operational', cls: 'badge badge-ok' };
    if (status === 'down') return { text: 'Offline', cls: 'badge badge-fail' };
    return { text: 'Degraded', cls: 'badge badge-fail' };
  }

  function render(data) {
    overallBadge.classList.remove('hidden');
    if (data.overall === 'operational') {
      overallBadge.className = 'badge badge-ok';
      overallBadge.textContent = 'All systems operational';
      overallText.textContent = 'Every payment rail, database service, and email worker is running normally.';
    } else if (data.overall === 'partial_outage') {
      overallBadge.className = 'badge badge-fail';
      overallBadge.textContent = 'Partial outage';
      overallText.textContent = 'One or more services are unreachable or waking up.';
    } else {
      overallBadge.className = 'badge badge-fail';
      overallBadge.textContent = 'Degraded';
      overallText.textContent = 'Some optional services are not currently configured.';
    }

    serviceList.replaceChildren();
    for (const s of data.services || []) {
      const row = document.createElement('div');
      row.className = 'device-row';

      const info = document.createElement('div');
      const name = document.createElement('div');
      name.className = 'device-name';
      name.textContent = s.name;
      const detail = document.createElement('div');
      detail.className = 'device-meta';
      if (Array.isArray(s.networks) && s.networks.length) {
        const netSummary = s.networks.map((n) => `${n.network}: ${n.healthy ? 'OK' : 'ERR'}`).join(' · ');
        detail.textContent = `${s.detail} · ${netSummary}`;
      } else {
        detail.textContent = s.detail;
      }
      info.append(name, detail);

      const b = document.createElement('span');
      const meta = labelFor(s.status);
      b.className = meta.cls;
      b.style.marginBottom = '0';
      b.textContent = meta.text;

      row.append(info, b);
      serviceList.appendChild(row);
    }

    checkedAt.textContent = `Updated ${new Date(data.checkedAt).toLocaleTimeString()}`;
  }

  async function load() {
    refreshBtn.disabled = true;
    try {
      const res = await fetch('/status/data', { cache: 'no-store' });
      const data = await res.json();
      if (res.ok) render(data);
    } catch {
      overallBadge.className = 'badge badge-fail';
      overallBadge.classList.remove('hidden');
      overallBadge.textContent = 'Unavailable';
    } finally {
      refreshBtn.disabled = false;
    }
  }

  refreshBtn.addEventListener('click', load);
  load();
  setInterval(load, 30_000);
})();
