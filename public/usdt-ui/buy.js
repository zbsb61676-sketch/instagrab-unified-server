(() => {
  const parts = window.location.pathname.split('/').filter(Boolean);
  const rawSlug = parts[parts.length - 1] || '';
  const slug = !rawSlug || rawSlug === 'pay' || rawSlug === 'usdt' || rawSlug === 'buy' ? 'instagrab-pro' : rawSlug;

  const els = {
    backLink: document.getElementById('backLink'),
    subLabel: document.getElementById('subLabel'),
    heroAmount: document.getElementById('heroAmount'),
    heroUnit: document.getElementById('heroUnit'),
    summaryDesc: document.getElementById('summaryDesc'),
    itemTitle: document.getElementById('itemTitle'),
    itemMeta: document.getElementById('itemMeta'),
    itemPrice: document.getElementById('itemPrice'),
    rateBadge: document.getElementById('rateBadge'),
    rateNote: document.getElementById('rateNote'),
    slugTag: document.getElementById('slugTag'),
    listedPriceRow: document.getElementById('listedPriceRow'),
    estTotalRow: document.getElementById('estTotalRow'),

    pausedBanner: document.getElementById('pausedBanner'),
    formView: document.getElementById('formView'),
    networkCards: document.getElementById('networkCards'),
    emailInput: document.getElementById('emailInput'),
    continueBtn: document.getElementById('continueBtn'),
    continueLabel: document.getElementById('continueLabel'),
    errorMsg: document.getElementById('errorMsg'),
  };

  let linkData = null;
  let selectedNetwork = null;

  function showError(msg) {
    if (!msg) {
      els.errorMsg.classList.add('hidden');
      els.errorMsg.textContent = '';
      return;
    }
    els.errorMsg.textContent = msg;
    els.errorMsg.classList.remove('hidden');
  }

  function safeHttpUrl(raw) {
    if (!raw) return null;
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
    } catch {
      return null;
    }
  }

  function renderNetworks(networks) {
    els.networkCards.replaceChildren();
    if (!networks.length) {
      els.continueBtn.disabled = true;
      showError('No networks are currently enabled for this link.');
      return;
    }

    if (!selectedNetwork || !networks.some((n) => n.code === selectedNetwork)) {
      selectedNetwork = networks[0].code;
    }

    for (const net of networks) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `net-option ${net.code === selectedNetwork ? 'active' : ''}`;
      btn.addEventListener('click', () => {
        selectedNetwork = net.code;
        renderNetworks(networks);
      });

      const left = document.createElement('div');
      left.className = 'net-left';
      const radio = document.createElement('span');
      radio.className = 'radio-dot';

      const info = document.createElement('div');
      const name = document.createElement('div');
      name.className = 'net-name';
      name.textContent = `${net.label} (${net.subtitle})`;
      const meta = document.createElement('div');
      meta.className = 'net-meta';
      meta.textContent = net.note;
      info.append(name, meta);

      left.append(radio, info);

      const badge = document.createElement('span');
      badge.className = 'save-badge';
      badge.textContent = net.badge;

      btn.append(left, badge);
      els.networkCards.appendChild(btn);
    }
  }

  async function loadLink() {
    try {
      const res = await fetch(`/buy/${encodeURIComponent(slug)}/info`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || 'Payment link not found');

      linkData = data.link;
      document.title = `${linkData.title} — USDT Pay`;
      els.subLabel.textContent = linkData.title;
      els.itemTitle.textContent = linkData.title;
      els.slugTag.textContent = `/${linkData.slug}`;
      els.summaryDesc.textContent =
        linkData.description ||
        'Select your preferred USDT blockchain network to lock in the exact amount and pay automatically.';

      const listed = `${linkData.amount} ${linkData.currency}`;
      els.itemPrice.textContent = listed;
      els.listedPriceRow.textContent = listed;

      if (linkData.currency === 'USDT') {
        els.heroAmount.textContent = Number(linkData.amount).toFixed(2);
        els.heroUnit.innerHTML = 'USDT<br />one-time';
        els.estTotalRow.textContent = `${Number(linkData.amount).toFixed(2)} USDT`;
        els.rateNote.textContent = '1:1 direct USDT';
      } else if (linkData.estimatedUsdt && linkData.exchangeRate) {
        els.heroAmount.textContent = linkData.estimatedUsdt;
        els.heroUnit.innerHTML = `USDT<br />from ${listed}`;
        els.estTotalRow.textContent = `≈ ${linkData.estimatedUsdt} USDT`;
        els.rateBadge.textContent = `1 USDT = ${linkData.exchangeRate} ${linkData.currency}`;
        els.rateNote.textContent = 'Rate locks next step';
      } else {
        els.heroAmount.textContent = linkData.amount;
        els.heroUnit.innerHTML = `${linkData.currency}<br />auto-USDT`;
        els.estTotalRow.textContent = listed;
      }

      const back = safeHttpUrl(linkData.returnUrl);
      if (back) {
        els.backLink.href = back;
        els.backLink.classList.remove('hidden');
      }

      if (linkData.outOfStock) {
        els.formView.classList.add('hidden');
        els.pausedBanner.classList.remove('hidden');
        els.pausedBanner.querySelector('h2').textContent = 'Out of stock';
        els.pausedBanner.querySelector('p').textContent =
          'All license keys for this product have been sold. Please check back soon or contact the seller.';
        return;
      }

      if (!linkData.active) {
        els.formView.classList.add('hidden');
        els.pausedBanner.classList.remove('hidden');
        return;
      }

      if (linkData.deliveryType === 'keys' && linkData.availableKeys != null) {
        els.rateBadge.textContent = `Instant key · ${linkData.availableKeys} left`;
      } else if (linkData.deliveryType === 'content') {
        els.rateBadge.textContent = 'Instant delivery';
      }

      els.formView.classList.remove('hidden');
      els.pausedBanner.classList.add('hidden');
      renderNetworks(linkData.networks || []);
    } catch (err) {
      els.subLabel.textContent = err.message;
      els.continueBtn.disabled = true;
      showError(err.message);
    } finally {
      const loader = document.getElementById('igLoadingScreen');
      if (loader) loader.classList.add('is-hidden');
    }
  }

  els.continueBtn.addEventListener('click', async () => {
    showError('');
    if (!linkData || !selectedNetwork) return;

    const email = els.emailInput.value.trim();
    els.continueBtn.disabled = true;
    els.continueLabel.textContent = 'Locking rate…';
    const loader = document.getElementById('igLoadingScreen');
    const loaderSub = document.getElementById('igLoaderSub');
    if (loaderSub) loaderSub.textContent = 'Locking live USDT rate…';
    if (loader) loader.classList.remove('is-hidden');
    try {
      const res = await fetch(`/buy/${encodeURIComponent(slug)}/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ network: selectedNetwork, email: email || undefined }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || 'Could not start checkout');
      window.location.href = data.checkoutUrl;
    } catch (err) {
      if (loader) loader.classList.add('is-hidden');
      showError(err.message);
      els.continueBtn.disabled = false;
      els.continueLabel.textContent = 'Continue to payment';
    }
  });

  loadLink();
})();
