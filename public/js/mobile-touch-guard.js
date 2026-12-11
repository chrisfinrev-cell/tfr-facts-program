// public/js/mobile-touch-guard.js
(function () {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const MIN_TOUCH_PX = 44;

  function isTouchContext() {
    const coarse =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;
    return coarse || window.innerWidth <= 1024;
  }

  function hardenTouchTargets(root = document) {
    if (!isTouchContext()) return;

    const targets = root.querySelectorAll(
      [
        'button',
        '[role="button"]',
        '[role="tab"]',
        'a.btn',
        'a[class*="button"]',
        'input[type="button"]',
        'input[type="submit"]',
        'input[type="reset"]',
        'label',
      ].join(', ')
    );

    targets.forEach((el) => {
      if (el.closest('[aria-hidden="true"]')) return;

      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return;

      el.style.touchAction = 'manipulation';

      const rect = el.getBoundingClientRect();
      if (rect.height > 0 && rect.height < MIN_TOUCH_PX) {
        el.style.minHeight = `${MIN_TOUCH_PX}px`;
      }
      if (
        (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') &&
        rect.width > 0 &&
        rect.width < MIN_TOUCH_PX
      ) {
        el.style.minWidth = `${MIN_TOUCH_PX}px`;
      }
    });

    // Keep floating widgets clear of bottom safe area and form submit buttons
    const floating = document.querySelectorAll(
      '[data-beta-feedback-widget], #beta-feedback-widget, .beta-feedback-floating, [data-floating-feedback]'
    );
    floating.forEach((el) => {
      el.style.zIndex = '40';
      el.style.bottom = 'calc(16px + env(safe-area-inset-bottom, 0px))';
      el.style.right = 'calc(16px + env(safe-area-inset-right, 0px))';
    });
  }

  function run() {
    hardenTouchTargets(document);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', run);
  } else {
    run();
  }

  window.addEventListener('resize', run, { passive: true });
  window.addEventListener('orientationchange', run, { passive: true });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', run, { passive: true });
  }

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType === 1) {
          hardenTouchTargets(node);
        }
      }
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
})();
