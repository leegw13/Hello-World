// Display preferences, served with the shared UI assets.
(() => {
  const viewer = document.getElementById('viewer');
  const size = document.getElementById('captionSize');
  const mode = document.getElementById('captionMode');
  if (!viewer || !size || !mode) return;
  try {
    const saved = JSON.parse(localStorage.getItem('helloworld-caption-view') || '{}');
    if (['18', '24', '32'].includes(saved.size)) size.value = saved.size;
    if (['history', 'latest'].includes(saved.mode)) mode.value = saved.mode;
  } catch { /* Preferences are optional when storage is unavailable. */ }
  const apply = () => {
    viewer.style.setProperty('--caption-size', `${size.value}px`);
    viewer.dataset.view = mode.value;
    const following = document.getElementById('followCaptions');
    following.closest('label').hidden = mode.value === 'latest';
    try { localStorage.setItem('helloworld-caption-view', JSON.stringify({ size: size.value, mode: mode.value })); } catch {}
  };
  size.addEventListener('change', apply);
  mode.addEventListener('change', apply);
  apply();
})();
