(() => {
  const priceText = document.getElementById('priceText');
  const emailInput = document.getElementById('emailInput');
  const mobileInput = document.getElementById('mobileInput');
  const payBtn = document.getElementById('payBtn');
  const msgBox = document.getElementById('msgBox');

  function showMsg(text, type = 'error') {
    msgBox.textContent = text;
    msgBox.className = `msg ${type}`;
  }

  fetch('/zapupi/info', { cache: 'no-store' })
    .then((r) => r.json())
    .then((d) => {
      if (d.priceInr) priceText.textContent = `₹${d.priceInr}`;
      if (!d.enabled) {
        payBtn.disabled = true;
        showMsg('UPI checkout is temporarily unavailable. Please use USDT checkout below.', 'error');
      }
    })
    .catch(() => {});

  payBtn.addEventListener('click', async () => {
    msgBox.className = 'msg hidden';
    payBtn.disabled = true;
    payBtn.textContent = 'Starting secure UPI checkout…';
    try {
      let refCode = '';
      try {
        const qp = new URLSearchParams(window.location.search).get('ref') || '';
        refCode = (qp || localStorage.getItem('ig_ref_code') || '').trim().toUpperCase();
      } catch {}
      const res = await fetch('/zapupi/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: emailInput.value.trim() || undefined,
          mobile: mobileInput.value.trim() || undefined,
          refCode: /^IG[A-Z0-9]{4,12}$/.test(refCode) ? refCode : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.paymentUrl) {
        throw new Error(data.message || 'Could not start UPI payment.');
      }
      window.location.href = data.paymentUrl;
    } catch (err) {
      showMsg(err.message || 'Could not start UPI payment.', 'error');
      payBtn.disabled = false;
      payBtn.textContent = 'Continue to UPI Payment';
    }
  });
})();
