(() => {
  const params = new URLSearchParams(window.location.search || '');
  const orderId = (params.get('order_id') || '').trim();
  const orderIdText = document.getElementById('orderIdText');
  const pendingView = document.getElementById('pendingView');
  const paidView = document.getElementById('paidView');
  const failedView = document.getElementById('failedView');
  const deliveryCode = document.getElementById('deliveryCode');
  const copyKeyBtn = document.getElementById('copyKeyBtn');
  const receiptWrap = document.getElementById('receiptWrap');
  const receiptLink = document.getElementById('receiptLink');

  orderIdText.textContent = orderId || 'Missing';

  function show(view) {
    pendingView.classList.add('hidden');
    paidView.classList.add('hidden');
    failedView.classList.add('hidden');
    view.classList.remove('hidden');
  }

  copyKeyBtn.addEventListener('click', async () => {
    const key = (deliveryCode.textContent || '').trim();
    if (!key) return;
    try {
      await navigator.clipboard.writeText(key);
      copyKeyBtn.textContent = 'Copied';
      setTimeout(() => (copyKeyBtn.textContent = 'Copy'), 1500);
    } catch {}
  });

  if (!orderId) {
    show(failedView);
    return;
  }

  let attempts = 0;
  let timer = null;

  async function poll() {
    attempts += 1;
    try {
      const res = await fetch(`/zapupi/status/${encodeURIComponent(orderId)}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 404 || res.status === 400) {
          clearInterval(timer);
          show(failedView);
        }
        return;
      }
      if (data.status === 'paid' && data.licenseKey) {
        clearInterval(timer);
        deliveryCode.textContent = data.licenseKey;
        if (data.receiptUrl && receiptWrap && receiptLink) {
          receiptLink.href = data.receiptUrl;
          receiptWrap.classList.remove('hidden');
        }
        show(paidView);
        return;
      }
      if (data.status === 'failed') {
        clearInterval(timer);
        show(failedView);
        return;
      }
      if (attempts >= 30) {
        clearInterval(timer);
        show(failedView);
      }
    } catch {
      // Transient network hiccup; keep polling
    }
  }

  poll();
  timer = setInterval(poll, 3000);
})();
