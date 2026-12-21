// Shared helpers for the paper explainers.
const $ = s => document.querySelector(s);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function colors() {
  const s = getComputedStyle(document.body);
  const g = k => s.getPropertyValue(k).trim();
  const rgb = k => g(k).split(',').map(Number);
  return { text: g('--text'), muted: g('--muted'), grid: g('--grid'), accent: g('--accent'),
           accentSoft: g('--accent-soft'), accentLight: g('--accent-light'), accent2: g('--accent2'), bg: g('--bg'),
           pos: rgb('--pos'), neg: rgb('--neg'), zero: rgb('--zero') };
}

const themeListeners = [];
function onTheme(fn) { themeListeners.push(fn); }

(function theme() {
  // dark is the default; only a saved 'light' choice switches it off
  let dark = true;
  try { dark = localStorage.getItem('site-theme') !== 'light'; } catch (e) {}
  document.body.classList.toggle('dark', dark);
  document.addEventListener('DOMContentLoaded', () => {
    const btn = document.getElementById('themeBtn');
    if (btn) btn.addEventListener('click', () => {
      dark = !document.body.classList.contains('dark');
      document.body.classList.toggle('dark', dark);
      try { localStorage.setItem('site-theme', dark ? 'dark' : 'light'); } catch (e) {}
      themeListeners.forEach(f => f());
    });
  });
})();

// Fade sections in as they scroll into view, and a reading-progress bar.
(function reveal() {
  const els = document.querySelectorAll('.reveal');
  if (!('IntersectionObserver' in window)) { els.forEach(e => e.classList.add('in')); return; }
  const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }), { threshold: 0.08 });
  els.forEach(e => io.observe(e));
  const bar = document.getElementById('progress');
  if (bar) addEventListener('scroll', () => {
    const h = document.documentElement;
    bar.style.width = (h.scrollTop / Math.max(1, h.scrollHeight - h.clientHeight) * 100) + '%';
  }, { passive: true });
})();

// Run fn once, the first time el is well on screen.
function autoplayWhenVisible(el, fn) {
  if (!('IntersectionObserver' in window)) return;
  const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { io.disconnect(); fn(); } }), { threshold: 0.6 });
  io.observe(el);
}
