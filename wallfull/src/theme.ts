/**
 * Design tokens lifted from styles/tokens.css so the React Native build keeps
 * the same rhythm as the WebView app.
 */
export const colors = {
  bg: '#0B0B0D',
  surface: '#16161A',
  surface2: '#1F1F25',
  surface3: '#2A2A32',
  text: '#F5F5F7',
  text2: '#9A9AA3',
  text3: '#6A6A73',
  accent: '#FF0068',
  line: 'rgba(255,255,255,0.08)',
  cardTop: '#1C1C22',
  cardBottom: '#131317',
} as const;

export const space = { gutter: 17, xs: 4, sm: 8, md: 12, lg: 16 } as const;

export const radius = { sm: 10, md: 14, lg: 16, xl: 20 } as const;

export const timing = { fast: 180, base: 260, slow: 380 } as const;
