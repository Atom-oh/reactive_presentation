// Bundled after SlideFramework for both legacy blocks and HTML v1.
;(() => {
  if (!matchMedia('(pointer: coarse) and (hover: none)').matches) return;

  function mount() {
    const deck = document.querySelector('body > .slide-deck');
    if (!deck || !deck.querySelector('.slide')) return;

    // Older fluid themes use vh for type and reserve 220px for thumbnails.
    // Lay out at the design size first, then scale the whole canvas once.
    const style = document.createElement('style');
    style.textContent = `
      @media screen {
        html {
          font-size: 24px !important;
          -webkit-text-size-adjust: 100%;
          overflow: hidden;
        }
        body {
          position: fixed;
          inset: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px)
                 env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px);
          width: auto !important;
          height: auto !important;
          margin: 0 !important;
          padding: 0 !important;
          overflow: hidden;
          background: black !important;
        }
        body > .slide-deck {
          position: absolute !important;
          top: var(--mobile-center-y);
          left: var(--mobile-center-x);
          width: calc(1080px * var(--slide-ratio-w, 16) / var(--slide-ratio-h, 9)) !important;
          height: 1080px !important;
          max-width: none !important;
          max-height: none !important;
          margin: 0 !important;
          transform-origin: center !important;
          --deck-scale: var(--mobile-scale) !important;
          transform: translate(-50%, -50%) scale(var(--mobile-scale)) !important;
        }
        body > :is(.slide-sidebar, .export-toolbar, .presenter-notes),
        body > .slide-deck > :is(.progress-bar, .slide-counter, .slide-number, .nav-hint),
        .slide > aside.notes {
          display: none !important;
        }
      }`;
    document.head.append(style);

    const viewport = window.visualViewport;
    function fit() {
      // Leave pinch zoom to the browser.
      if (viewport && viewport.scale !== 1 && deck.style.getPropertyValue('--mobile-scale')) return;
      const safe = document.body.getBoundingClientRect();
      const width = Math.min(innerWidth, viewport?.width ?? innerWidth) - (innerWidth - safe.width);
      const height = Math.min(innerHeight, viewport?.height ?? innerHeight) - (innerHeight - safe.height);
      if (width <= 0 || height <= 0) return;
      const scale = Math.min(width / deck.offsetWidth, height / deck.offsetHeight);
      deck.style.setProperty('--mobile-center-x', width / 2 + 'px');
      deck.style.setProperty('--mobile-center-y', height / 2 + 'px');
      deck.style.setProperty('--mobile-scale', scale);
    }
    fit();
    new ResizeObserver(fit).observe(document.body);
    window.addEventListener('resize', fit);
    viewport?.addEventListener('resize', fit);

    // The framework already handles swipes on slides. Extend navigation to
    // the empty space above and below a letterboxed slide without double stepping.
    let start;
    document.addEventListener('touchstart', event => {
      const background = event.target === document.body || event.target === document.documentElement;
      start = background && event.touches.length === 1 ? event.touches[0] : null;
    }, { passive: true });
    document.addEventListener('touchcancel', () => { start = null; });
    document.addEventListener('touchend', event => {
      if (!start) return;
      const dx = event.changedTouches[0].clientX - start.clientX;
      const dy = event.changedTouches[0].clientY - start.clientY;
      start = null;
      if (Math.abs(dx) > Math.max(50, Math.abs(dy))) {
        const key = dx < 0 ? 'ArrowRight' : 'ArrowLeft';
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      }
    }, { passive: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
