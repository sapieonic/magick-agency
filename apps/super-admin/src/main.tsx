import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { DEFAULT_PALETTE_ID, applyPalette } from '@magick-agency/web-ui/theme';
import { applyTheme, initialTheme } from './theme';
import '@magick-agency/web-ui/global.css';

// B29: every colour token comes from the palette; super-admin has no brand pack, so the default.
applyPalette(DEFAULT_PALETTE_ID);
// AS14: light unless the operator chose dark; set before the first paint, the login page included.
applyTheme(initialTheme());

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
