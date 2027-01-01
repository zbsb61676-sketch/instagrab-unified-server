(function () {
  'use strict';

  function setHref(id, url) {
    const el = document.getElementById(id);
    if (!el || !url) return;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        el.href = parsed.href;
      }
    } catch {}
  }

  fetch('/ext/config')
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const cfg = data && data.config;
      if (!cfg) return;

      if (cfg.priceLabel) {
        document.querySelectorAll('[data-price]').forEach((el) => {
          el.textContent = cfg.priceLabel;
        });
      }

      if (cfg.latestVersion) {
        const pill = document.getElementById('version-pill');
        if (pill) pill.textContent = `Edge, Chrome, Brave & Opera • v${cfg.latestVersion}`;
      }

      if (cfg.buyUrl) {
        ['nav-buy-btn', 'hero-usdt-btn', 'card-usdt-btn', 'footer-buy-link'].forEach((id) => {
          setHref(id, cfg.buyUrl);
        });
      }

      if (cfg.upiUrl) {
        setHref('hero-upi-btn', cfg.upiUrl);
      }

      if (cfg.usdtEnabled === false) {
        const btn = document.getElementById('hero-usdt-btn');
        if (btn) btn.style.display = 'none';
      }

      if (cfg.upiEnabled === false) {
        const btn = document.getElementById('hero-upi-btn');
        if (btn) btn.style.display = 'none';
      }

      const promo = document.getElementById('promo-bar');
      if (promo && cfg.promoBanner) {
        promo.textContent = cfg.promoBanner;
        promo.hidden = false;
      } else if (promo && cfg.maintenanceMode && cfg.maintenanceMessage) {
        promo.textContent = cfg.maintenanceMessage;
        promo.hidden = false;
      }
    })
    .catch(() => {});

  // Live social proof counter (real active licenses count, zero PII)
  fetch('/ext/social-proof')
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const count = Number(data && data.activeLicenses);
      const pill = document.getElementById('social-proof-pill');
      if (pill && Number.isFinite(count) && count > 0) {
        pill.textContent = `${count} active PRO ${count === 1 ? 'license' : 'licenses'} issued`;
        pill.hidden = false;
      }
    })
    .catch(() => {});

  // Read-only License Key checker (does not consume a device seat)
  const verifyForm = document.getElementById('verify-key-form');
  const verifyInput = document.getElementById('verify-key-input');
  const verifyResult = document.getElementById('verify-key-result');
  const verifyBtn = document.getElementById('verify-key-btn');
  if (verifyForm && verifyInput && verifyResult) {
    verifyForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const key = verifyInput.value.trim().toUpperCase();
      if (!key) return;
      verifyResult.hidden = true;
      verifyResult.classList.remove('is-ok', 'is-err');
      if (verifyBtn) {
        verifyBtn.disabled = true;
        verifyBtn.textContent = 'Checking...';
      }
      fetch(`/licenses/check?key=${encodeURIComponent(key)}`)
        .then((r) => r.json().catch(() => ({ valid: false, message: 'Could not verify key.' })))
        .then((data) => {
          verifyResult.textContent = data.message || (data.valid ? 'Active PRO license.' : 'Invalid key.');
          verifyResult.classList.add(data.valid ? 'is-ok' : 'is-err');
          verifyResult.hidden = false;
        })
        .catch(() => {
          verifyResult.textContent = 'Network error. Please try again.';
          verifyResult.classList.add('is-err');
          verifyResult.hidden = false;
        })
        .finally(() => {
          if (verifyBtn) {
            verifyBtn.disabled = false;
            verifyBtn.textContent = 'Verify Key';
          }
        });
    });
  }

  // Capture ?ref=CODE referral link, persist locally, and report click via same-origin proxy
  try {
    const params = new URLSearchParams(window.location.search);
    const ref = (params.get('ref') || '').trim().toUpperCase();
    if (/^IG[A-Z0-9]{4,12}$/.test(ref)) {
      localStorage.setItem('ig_ref_code', ref);
      const clickKey = `ig_ref_clicked_${ref}`;
      if (!sessionStorage.getItem(clickKey)) {
        sessionStorage.setItem(clickKey, '1');
        fetch('/ext/ref-click', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refCode: ref }),
        }).catch(() => {});
      }
    }
  } catch {}

  // One-tap Share button (native share sheet on mobile, clipboard fallback on desktop)
  const shareBtn = document.getElementById('share-site-btn');
  if (shareBtn) {
    const shareUrl = 'https://instagrab.whatsaapapiservice.in/';
    const shareText = 'Save Instagram Reels, photos & captions cleanly with zero ads — 45 KB Android APK + browser extension:';
    shareBtn.addEventListener('click', async () => {
      if (navigator.share) {
        try {
          await navigator.share({ title: 'InstaGrab', text: shareText, url: shareUrl });
          return;
        } catch {}
      }
      try {
        await navigator.clipboard.writeText(`${shareText} ${shareUrl}`);
        const orig = shareBtn.textContent;
        shareBtn.textContent = 'Link copied!';
        setTimeout(() => { shareBtn.textContent = orig; }, 2000);
      } catch {}
    });
  }
})();
