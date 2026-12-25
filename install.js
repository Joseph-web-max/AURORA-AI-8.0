/* AURORA AI 8.0 — Progressive Web App installation */
(() => {
  const installButton = document.getElementById('installApp');
  const toast = document.getElementById('toast');
  if (!installButton) return;

  let deferredPrompt = null;
  let toastTimer;

  function showMessage(message) {
    if (!toast) { window.alert(message); return; }
    toast.textContent = message;
    toast.classList.add('show');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.remove('show'), 5200);
  }

  function isInstalled() {
    return window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true;
  }

  function updateButton() {
    if (isInstalled()) {
      installButton.hidden = true;
      return;
    }
    installButton.hidden = false;
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event;
    installButton.disabled = false;
    installButton.innerHTML = '↓ <span>Install app</span>';
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    installButton.hidden = true;
    showMessage('AURORA AI has been installed on your device.');
  });

  installButton.addEventListener('click', async () => {
    if (isInstalled()) {
      showMessage('AURORA AI is already installed.');
      updateButton();
      return;
    }
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      deferredPrompt = null;
      if (choice && choice.outcome === 'accepted') {
        showMessage('AURORA AI installation started.');
      }
      return;
    }
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
    if (isIOS) {
      showMessage('To install: tap Share in Safari, then choose Add to Home Screen.');
    } else {
      showMessage('Open your browser menu (⋮) and choose Install app or Add to Home screen.');
    }
  });

  updateButton();
  window.addEventListener('pageshow', updateButton);
  window.matchMedia('(display-mode: standalone)').addEventListener?.('change', updateButton);

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', { scope: './' })
        .catch(error => console.error('AURORA service worker registration failed:', error));
    });
  }
})();
