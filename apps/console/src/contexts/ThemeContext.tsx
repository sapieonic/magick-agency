import { createContext, useContext, useState, useLayoutEffect, useCallback } from 'react';
import type { ReactNode } from 'react';
import { DEFAULT_THEME, THEME_CHOICE_KEY } from './themeChoice';

type Theme = 'light' | 'dark';

interface ThemeContextValue {
  theme: Theme;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

/**
 * AS14: the console opens in light unless the user chose dark. Light is the look the agent
 * station is drawn for (a brightly lit call floor, bands read from a distance); dark stays on offer.
 * The key and the default are in `themeChoice.ts`, which `index.html`'s inline theme script reads
 * too, so the first frame and the app agree.
 */
export { THEME_CHOICE_KEY };

function readChoice(): Theme | null {
  try {
    const stored = localStorage.getItem(THEME_CHOICE_KEY);
    return stored === 'light' || stored === 'dark' ? stored : null;
  } catch {
    return null;
  }
}

export function initialTheme(): Theme {
  return readChoice() ?? DEFAULT_THEME;
}

/**
 * Puts `theme` on the document (`<html data-theme>`). The palette's `:root` block is the dark
 * theme. `index.html`'s inline script has already put the stored theme there before the first
 * frame; `main.tsx` calls this with {@link initialTheme} before the first render (the same answer),
 * and the provider again before each paint.
 */
export function applyTheme(theme: Theme): void {
  document.documentElement.setAttribute('data-theme', theme);
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<Theme>(initialTheme);

  // Before the browser paints, never after: a passive effect would show one frame in the old theme.
  useLayoutEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next: Theme = prev === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem(THEME_CHOICE_KEY, next);
      } catch {
        /* blocked site data: the choice lasts for this page only */
      }
      return next;
    });
  }, []);

  return (
    <ThemeContext.Provider value={{ theme, toggleTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider');
  return ctx;
}

/** The theme where a page may render without the provider (the station's tests): null then. */
export function useOptionalTheme(): ThemeContextValue | null {
  return useContext(ThemeContext) ?? null;
}
