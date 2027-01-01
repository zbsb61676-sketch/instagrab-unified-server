(() => {
  const parts = location.pathname.split('/').filter(Boolean);
  const invoiceId = parts[1] || '';

  const invHeading = document.getElementById('invHeading');
  const invSub = document.getElementById('invSub');
  const exactAmount = document.getElementById('exactAmount');
  const netLabel = document.getElementById('netLabel');
  const walletAddr = document.getElementById('walletAddr');
  const statusText = document.getElementById('statusText');
  const timerText = document.getElementById('timerText');
  const keyCard = document.getElementById('keyCard');
  const licenseKey = document.getElementById('licenseKey');
  const copyKeyBtn = document.getElementById('copyKeyBtn');
  const msgBox = document.getElementById('msgBox');

  let expiresMs = 0;
  let stopped = false;

  function tickTimer() {
    if (!expiresMs || stopped) return;
    const left = Math.max(0, Math.floor((expiresMs - Date.now()) / 1000));
    const m = String(Math.floor(left / 60)).padStart(2, '0');
    const s = String(left % 60).padStart(2, '0');
    timerText.textContent = left > 0 ? `${m}:${s}` : 'Expired';
  }

  copyKeyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(licenseKey.textContent.trim());
      copyKeyBtn.textContent = 'Copied!';
      setTimeout(() => { copyKeyBtn.textContent = 'Copy License Key'; }, 2000);
    } catch {}
  });

  async function poll() {
    if (stopped || !invoiceId) return;
    try {
      const r = await fetch(`/pay/${encodeURIComponent(invoiceId)}/status`, { cache: 'no-store' });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.invoice) {
        msgBox.textContent = data.message || 'Invoice not found.';
        msgBox.className = 'msg error';
        stopped = true;
        return;
      }
      const inv = data.invoice;
      exactAmount.textContent = `${inv.expectedAmount} USDT`;
      netLabel.textContent = `${inv.network} Wallet Address`;
      walletAddr.textContent = inv.walletAddress;
      expiresMs = new Date(inv.expiresAt).getTime();
      statusText.textContent = `Status: ${String(inv.status || 'pending').toUpperCase()}`;

      if (inv.status === 'paid' && inv.licenseKey) {
        stopped = true;
        invHeading.textContent = 'Payment Verified!';
        invSub.textContent = 'Your InstaGrab PRO lifetime license key is ready below.';
        timerText.textContent = 'PAID';
        licenseKey.textContent = inv.licenseKey;
        keyCard.classList.remove('hidden');
        return;
      }
      if (inv.status === 'expired') {
        stopped = true;
        invHeading.textContent = 'Invoice Expired';
        invSub.textContent = 'Please generate a new USDT invoice to pay.';
        return;
      }
    } catch {}
    setTimeout(poll, 5000);
  }

  setInterval(tickTimer, 1000);
  poll();
})();
