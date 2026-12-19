import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { initAnalytics } from './analytics/posthog';
import { applyPalette } from '@magick-agency/web-ui/theme';
import { applyBrandColors, applyBrandLayout, brandPaletteId } from './brand';
import { applyTheme, initialTheme } from './contexts/ThemeContext';
import '@magick-agency/web-ui/global.css';

// The palette first (B29: every colour token), then the whitelabel brand's overrides over it and
// its layout, all before first paint.
applyPalette(brandPaletteId());
applyBrandColors();
applyBrandLayout();
// AS14: light unless the user chose dark, on the document before the first paint (the palette's `:root`
// is the dark theme, so waiting for the provider would flash dark on every load).
applyTheme(initialTheme());

// Initialize product analytics once at bootstrap. No-op when no key is set.
initAnalytics();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
