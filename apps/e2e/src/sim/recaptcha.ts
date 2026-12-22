/** What the fake Firebase accepts as "a person asked for this code". */
export const RECAPTCHA_TOKEN = 'e2e-recaptcha-token';

/**
 * Stands in for `https://www.google.com/recaptcha/api.js`, which the Firebase JS SDK loads before it
 * asks for an SMS code: an invisible widget that says yes at once. Playwright answers the browser's
 * request with it (`fixtures/test.ts`). No imports: Playwright loads this file.
 */
export const RECAPTCHA_SCRIPT = `(() => {
  const callbacks = [];
  window.grecaptcha = {
    ready: (run) => run(),
    render: (_element, options) => callbacks.push(options.callback) - 1,
    getResponse: () => '',
    execute: (id) => { setTimeout(() => callbacks[id]('${RECAPTCHA_TOKEN}')); },
    reset: () => {},
  };
  const onload = new URL(document.currentScript.src).searchParams.get('onload');
  if (onload) window[onload]();
})();`;
