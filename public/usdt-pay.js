(() => {
  const form = document.getElementById('usdtForm');
  const netSelect = document.getElementById('networkSelect');
  const emailInput = document.getElementById('emailInput');
  const createBtn = document.getElementById('createBtn');
  const msgBox = document.getElementById('msgBox');
  const usdtPrice = document.getElementById('usdtPrice');

  function showErr(text) {
    msgBox.textContent = text;
    msgBox.className = 'msg error';
  }

  fetch('/api/usdt/info', { cache: 'no-store' })
    .then((r) => r.json())
    .then((d) => {
      if (d.priceUsdt) usdtPrice.textContent = `${d.priceUsdt} USDT`;
    })
    .catch(() => {});

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    msgBox.className = 'msg hidden';
    createBtn.disabled = true;
    createBtn.textContent = 'Generating unique invoice…';
    let refCode = '';
    try {
      refCode = (new URLSearchParams(location.search).get('ref') || localStorage.getItem('ig_ref_code') || '').trim().toUpperCase();
    } catch {}
    try {
      const res = await fetch('/api/usdt/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          network: netSelect.value,
          email: emailInput.value.trim() || undefined,
          refCode: refCode || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.invoice?.id) {
        throw new Error(data.message || data.error || 'Could not create USDT invoice.');
      }
      location.href = `/pay/${encodeURIComponent(data.invoice.id)}`;
    } catch (err) {
      showErr(err.message || 'Could not create invoice.');
      createBtn.disabled = false;
      createBtn.textContent = 'Generate Payment Invoice';
    }
  });
})();
