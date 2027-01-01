(function () {
  const authView = document.getElementById('auth-view');
  const appView = document.getElementById('app-view');
  const authForm = document.getElementById('auth-form');
  const authErr = document.getElementById('auth-error');
  const authSubmit = document.getElementById('auth-submit');
  const nameGroup = document.getElementById('name-group');
  const toastEl = document.getElementById('toast');

  let authMode = 'login';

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
        else node.setAttribute(k, v);
      }
    }
    if (children) for (const c of children) if (c) node.appendChild(c);
    return node;
  }

  async function api(rawUrl, opts = {}) {
    const url = rawUrl.startsWith('/api/') ? rawUrl.replace('/api/', '/rewards/api/') : rawUrl;
    const res = await fetch(url, {
      ...opts,
      headers: {
        Accept: 'application/json',
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    return data;
  }

  function showAuth() {
    appView.hidden = true;
    authView.hidden = false;
  }

  function renderList(containerId, items, emptyText, renderRow) {
    const box = document.getElementById(containerId);
    box.textContent = '';
    if (!items || !items.length) {
      box.appendChild(el('p', { class: 'muted', text: emptyText }));
      return;
    }
    for (const item of items) box.appendChild(renderRow(item));
  }

  async function loadDashboard() {
    try {
      const data = await api('/api/partner/me');
      const p = data.partner;
      authView.hidden = true;
      appView.hidden = false;

      document.getElementById('partner-email-label').textContent = p.email;
      document.getElementById('verified-badge').hidden = !p.emailVerified;
      document.getElementById('verify-banner').hidden = Boolean(p.emailVerified);
      document.getElementById('kpi-cash').textContent = `₹${Number(p.cashBalanceInr || 0).toFixed(2)}`;
      document.getElementById('kpi-credits').textContent = `₹${Number(p.promoCreditsInr || 0).toFixed(2)}`;
      document.getElementById('kpi-sales').textContent = String(p.salesCount || 0);
      document.getElementById('kpi-clicks').textContent = `${p.clicks || 0} link clicks`;
      document.getElementById('kpi-withdrawn').textContent = `₹${Number(p.totalWithdrawnInr || 0).toFixed(2)}`;
      document.getElementById('ref-link').value = data.referralLink;

      const tgBadge = document.getElementById('tg-verified-badge');
      const tgText = document.getElementById('tg-status-text');
      const tgLink = document.getElementById('tg-deeplink-btn');
      const tgChatInput = document.getElementById('tg-chat-id');
      const tgControls = document.getElementById('tg-controls');
      const tgVerifyRow = document.getElementById('tg-verify-row');
      tgBadge.hidden = !p.telegramVerified;
      tgControls.hidden = Boolean(p.telegramVerified);
      tgVerifyRow.hidden = Boolean(p.telegramVerified);
      if (p.telegramChatId) tgChatInput.value = p.telegramChatId;
      if (p.telegramVerified) {
        tgText.textContent = 'Telegram 2FA is active for your account.';
        tgLink.hidden = true;
      } else if (data.telegram && data.telegram.configured) {
        tgText.textContent = p.telegramChatId
          ? `Telegram linked (ID ${p.telegramChatId}). Request your 6-digit OTP below.`
          : 'Press Start in our Telegram bot or enter your numeric Chat ID to receive OTP codes.';
        if (data.telegram.deepLink) {
          tgLink.href = data.telegram.deepLink;
          tgLink.hidden = false;
        } else {
          tgLink.hidden = true;
        }
      } else {
        tgText.textContent = 'Telegram OTP bot is not configured yet (add TELEGRAM_BOT_TOKEN on Render).';
        tgLink.hidden = true;
      }

      renderList(
        'payouts-list',
        data.history.payouts,
        'No payout requests yet.',
        (po) => {
          const badgeClass = po.status === 'paid' ? 'badge-ok' : po.status === 'rejected' ? 'badge-err' : 'badge-pending';
          return el('div', { class: 'list-row' }, [
            el('span', { text: `₹${po.amountInr} via ${po.method.toUpperCase()} (${po.destination})` }),
            el('span', { class: `badge ${badgeClass}`, text: po.status.toUpperCase() }),
          ]);
        }
      );

      renderList(
        'commissions-list',
        data.history.commissions,
        'No verified referral sales yet. Share your link to start earning 20% commission.',
        (c) => el('div', { class: 'list-row' }, [
          el('span', { text: `Order ${c.orderId} • Sale ₹${c.saleAmountInr}` }),
          el('span', { class: 'badge badge-ok', text: `+₹${c.commissionInr}` }),
        ])
      );
    } catch {
      showAuth();
    }
  }

  document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      authMode = btn.dataset.authTab;
      document.querySelectorAll('[data-auth-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      nameGroup.hidden = authMode !== 'register';
      authSubmit.textContent = authMode === 'register' ? 'Create Partner Account' : 'Sign in';
      authErr.hidden = true;
    });
  });

  authForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    authErr.hidden = true;
    try {
      const payload = {
        email: document.getElementById('p-email').value.trim(),
        password: document.getElementById('p-password').value,
      };
      if (authMode === 'register') payload.name = document.getElementById('p-name').value.trim();
      await api(authMode === 'register' ? '/api/auth/register' : '/api/auth/login', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      loadDashboard();
    } catch (e) {
      authErr.textContent = e.message;
      authErr.hidden = false;
    }
  });

  document.getElementById('logout-btn').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    showAuth();
  });

  document.getElementById('resend-verify-btn').addEventListener('click', async () => {
    const btn = document.getElementById('resend-verify-btn');
    btn.disabled = true;
    btn.textContent = 'Sending...';
    try {
      const res = await api('/api/partner/resend-verification', { method: 'POST' });
      showToast(res.message || 'Verification email sent!');
    } catch (e) {
      showToast(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Send Verification Email';
    }
  });

  document.getElementById('tg-send-otp-btn').addEventListener('click', async () => {
    const btn = document.getElementById('tg-send-otp-btn');
    btn.disabled = true;
    btn.textContent = 'Sending...';
    try {
      const chatId = document.getElementById('tg-chat-id').value.trim();
      const res = await api('/api/partner/telegram/send-otp', {
        method: 'POST',
        body: JSON.stringify(chatId ? { chatId } : {}),
      });
      showToast(res.message || 'OTP sent to Telegram!');
    } catch (e) {
      showToast(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Send 6-Digit OTP';
    }
  });

  document.getElementById('tg-verify-otp-btn').addEventListener('click', async () => {
    const otp = document.getElementById('tg-otp-input').value.trim();
    try {
      const res = await api('/api/partner/telegram/verify-otp', {
        method: 'POST',
        body: JSON.stringify({ otp }),
      });
      document.getElementById('tg-otp-input').value = '';
      showToast(res.message || 'Telegram verified!');
      loadDashboard();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('copy-ref-btn').addEventListener('click', async () => {
    const val = document.getElementById('ref-link').value;
    try {
      await navigator.clipboard.writeText(val);
      showToast('Referral link copied!');
    } catch {}
  });

  document.getElementById('payout-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api('/api/partner/payouts', {
        method: 'POST',
        body: JSON.stringify({
          amountInr: Number(document.getElementById('po-amount').value),
          method: document.getElementById('po-method').value,
          destination: document.getElementById('po-dest').value.trim(),
        }),
      });
      document.getElementById('po-amount').value = '';
      document.getElementById('po-dest').value = '';
      showToast('Payout request submitted for admin review!');
      loadDashboard();
    } catch (e) {
      showToast(e.message);
    }
  });

  loadDashboard();
})();
