// Tapping the tab you are on goes back to the top.
document.querySelector('.tabbar').addEventListener('click', (e) => {
  const link = e.target.closest('a');
  if (!link || link.pathname !== location.pathname || e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
});

// sw.js saves a fresh copy of every page while one of these is open, so the tabs open at once.
{
  const sw = navigator.serviceWorker;
  const warm = () => {
    if (!document.hidden && !navigator.connection?.saveData) sw.ready.then((reg) => reg.active.postMessage('warm'));
  };
  sw?.register('/sw.js').then(() => {
    if (document.readyState === 'complete') warm(); else addEventListener('load', warm);
    addEventListener('pageshow', (e) => { if (e.persisted) warm(); });
    document.addEventListener('visibilitychange', warm);
  }).catch(() => {});
}
