import { useEffect, useRef, useState } from 'react';

export type ThemePreference = 'system' | 'light' | 'paper' | 'dark';
export type ResolvedTheme = 'light' | 'paper' | 'dark';

export const THEME_STORAGE_KEY = 'am.theme';

export const THEME_OPTIONS: Array<{
  value: ThemePreference;
  label: string;
  swatchClass: string;
}> = [
  { value: 'system', label: '跟随系统', swatchClass: 'is-system' },
  { value: 'light', label: '浅色', swatchClass: 'is-light' },
  { value: 'paper', label: '暖纸护眼', swatchClass: 'is-paper' },
  { value: 'dark', label: '深色', swatchClass: 'is-dark' },
];

const THEME_META_COLOR: Record<ResolvedTheme, string> = {
  light: '#f7f6fb',
  paper: '#f1ece1',
  dark: '#0b0c0f',
};

export function isValidThemePref(v: unknown): v is ThemePreference {
  return v === 'system' || v === 'light' || v === 'paper' || v === 'dark';
}

export function loadThemePreference(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (isValidThemePref(raw)) return raw;
  } catch { /* ignore storage errors */ }
  return 'system';
}

export function resolveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === 'light' || pref === 'paper' || pref === 'dark') return pref;
  try {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function applyThemeToDocument(pref: ThemePreference): ResolvedTheme {
  const resolved = resolveTheme(pref);
  const root = document.documentElement;
  root.setAttribute('data-theme-pref', pref);
  root.setAttribute('data-theme', resolved);
  root.style.colorScheme = resolved === 'dark' ? 'dark' : 'light';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_META_COLOR[resolved]);
  return resolved;
}

export function useThemePreference() {
  const [pref, setPrefState] = useState<ThemePreference>(() => loadThemePreference());
  const [resolved, setResolved] = useState<ResolvedTheme>(() => applyThemeToDocument(loadThemePreference()));

  useEffect(() => {
    setResolved(applyThemeToDocument(pref));
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, pref);
    } catch { /* ignore storage errors */ }
  }, [pref]);

  useEffect(() => {
    if (pref !== 'system' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setResolved(applyThemeToDocument('system'));
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, [pref]);

  return { pref, resolved, setPref: setPrefState };
}

function ThemeTriggerGlyph({ pref, resolved }: { pref: ThemePreference; resolved: ResolvedTheme }) {
  if (pref === 'paper') {
    return (
      <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 5h6a3 3 0 0 1 3 3v12a3 3 0 0 0-3-2H4z" />
        <path d="M20 5h-6a3 3 0 0 0-3 3v12a3 3 0 0 1 3-2h6z" />
      </svg>
    );
  }
  if (pref === 'dark' || (pref === 'system' && resolved === 'dark')) {
    return (
      <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a7 7 0 0 0 11 11z" />
      </svg>
    );
  }
  if (pref === 'light') {
    return (
      <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2.2M12 19.8V22M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2 12h2.2M19.8 12H22M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6" />
      </svg>
    );
  }
  // system (light resolved): contrast half-circle matching CodexWeb
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function ThemeSwitcher() {
  const { pref, resolved, setPref } = useThemePreference();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const currentLabel = THEME_OPTIONS.find(o => o.value === pref)?.label || '跟随系统';
  const resolvedLabel = resolved === 'dark' ? '深色' : resolved === 'paper' ? '暖纸护眼' : '浅色';

  return (
    <div className="theme-switcher-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`button icon-button theme-trigger-btn${open ? ' is-open' : ''}`}
        data-testid="theme-switcher-btn"
        aria-label={`切换主题（当前：${currentLabel}）`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`阅读底色：${currentLabel}${pref === 'system' ? `（当前 ${resolvedLabel}）` : ''}`}
        onClick={() => setOpen(v => !v)}
      >
        <ThemeTriggerGlyph pref={pref} resolved={resolved} />
      </button>

      {open && (
        <div
          className="theme-popover"
          role="menu"
          aria-label="阅读底色"
          data-testid="theme-switcher-popover"
        >
          <div className="theme-popover-head">
            <span>阅读底色</span>
            {pref === 'system' && <small>当前：{resolvedLabel}</small>}
          </div>
          <div className="theme-option-grid">
            {THEME_OPTIONS.map(opt => {
              const active = pref === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={`theme-option-pill${active ? ' is-active' : ''}`}
                  data-testid={`theme-opt-${opt.value}`}
                  onClick={() => {
                    setPref(opt.value);
                    setOpen(false);
                  }}
                >
                  <span className={`theme-swatch ${opt.swatchClass}`} aria-hidden="true" />
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
