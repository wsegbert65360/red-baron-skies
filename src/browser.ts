/** In-app browser + WebGL checks for iPhone / Android embeds. */

export interface InAppBrowserInfo {
  inApp: boolean;
  /** Human label: Google, Facebook, Instagram, … */
  name: string | null;
  ios: boolean;
}

export interface WebGLProbe {
  ok: boolean;
  detail: string;
}

export function isIOSDevice(): boolean {
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

/**
 * Detect common in-app browsers that break WebGL and DeviceOrientation
 * (especially Google / GSA on iOS, which presents an SFSafariViewController).
 */
export function detectInAppBrowser(): InAppBrowserInfo {
  const ua = navigator.userAgent || '';
  const ios = isIOSDevice();

  const rules: Array<{ name: string; re: RegExp }> = [
    { name: 'Google', re: /GSA\/|GoogleApp|GoogleSearchApp/i },
    { name: 'Facebook', re: /FBAN|FBAV|FB_IAB|FBAN\//i },
    { name: 'Instagram', re: /Instagram/i },
    { name: 'Twitter', re: /\bTwitter\b|Tweetbot/i },
    { name: 'LinkedIn', re: /LinkedInApp/i },
    { name: 'Line', re: /\bLine\//i },
    { name: 'WeChat', re: /MicroMessenger/i },
    { name: 'Snapchat', re: /Snapchat/i },
    { name: 'TikTok', re: /TikTok|BytedanceWebview|musical_ly/i },
    { name: 'Discord', re: /Discord/i },
    { name: 'Pinterest', re: /Pinterest/i },
    { name: 'Android app', re: /;\s*wv\)/i },
  ];

  for (const rule of rules) {
    if (rule.re.test(ua)) {
      return { inApp: true, name: rule.name, ios };
    }
  }

  // Generic iOS WKWebView: AppleWebKit present, Safari token missing,
  // and not a known standalone browser (CriOS / FxiOS / EdgiOS).
  if (
    ios
    && /AppleWebKit/i.test(ua)
    && !/Safari\//i.test(ua)
    && !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(ua)
  ) {
    return { inApp: true, name: 'in-app browser', ios };
  }

  // SFSafariViewController (Google app sheet, Instagram, LinkedIn…):
  // it reports Safari/604.1 but real Mobile Safari always sends Version/.
  if (
    ios
    && /Safari\//i.test(ua)
    && !/Version\//i.test(ua)
    && !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo|GSA\//i.test(ua)
  ) {
    return { inApp: true, name: 'in-app browser', ios };
  }

  return { inApp: false, name: null, ios };
}

/** Cheap WebGL probe before constructing Three.js. */
export function probeWebGL(): WebGLProbe {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false });
    if (!gl || typeof (gl as WebGLRenderingContext).getParameter !== 'function') {
      return { ok: false, detail: 'WebGL 2 is unavailable in this browser' };
    }
    const dbg = (gl as WebGLRenderingContext).getExtension('WEBGL_debug_renderer_info');
    const renderer = dbg
      ? String((gl as WebGLRenderingContext).getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '')
      : '';
    const lose = (gl as WebGLRenderingContext).getExtension('WEBGL_lose_context');
    lose?.loseContext();
    return {
      ok: true,
      detail: renderer ? `WebGL OK (${renderer})` : 'WebGL OK',
    };
  } catch (err) {
    return { ok: false, detail: `WebGL probe failed: ${String(err)}` };
  }
}

export function pageUrl(): string {
  try {
    return window.location.href;
  } catch {
    return '';
  }
}

/** Copy the live URL — the only reliable way out of an in-app sheet. */
export async function copyPageUrl(): Promise<boolean> {
  const url = pageUrl();
  if (!url) return false;

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      return true;
    }
  } catch {
    // Clipboard API blocked in WebViews — fall through to execCommand.
  }

  try {
    const field = document.createElement('textarea');
    field.value = url;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.top = '0';
    field.style.left = '0';
    field.style.opacity = '0';
    document.body.appendChild(field);
    field.select();
    field.setSelectionRange(0, url.length);
    const ok = document.execCommand('copy');
    field.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * Hand the URL to real Safari. SFSafariViewController (Google app sheet)
 * honors the x-safari-https: scheme even though window.open stays in-app.
 */
export function openInSafari(): void {
  const url = pageUrl();
  if (!url) return;

  const scheme = url
    .replace(/^https:\/\//i, 'x-safari-https://')
    .replace(/^http:\/\//i, 'x-safari-http://');

  if (scheme !== url) {
    try {
      window.location.href = scheme;
      return;
    } catch {
      // Scheme unsupported — caller already copied the link.
    }
  }

  try {
    window.location.assign(url);
  } catch {
    // Nothing else we can do; the copyable link is on screen.
  }
}

/** Best-effort escape: copy first (so the link survives), then try Safari. */
export function tryOpenInSafari(): void {
  void copyPageUrl();
  openInSafari();
}

/**
 * Visible failure that needs no UI instance — safe to call from the boot
 * catch, so the overlay can never sit on “Warming…” forever.
 */
export function showBootFailure(detail: string): void {
  const loading = document.getElementById('loading');
  if (!loading) return;
  loading.classList.remove('hidden');
  loading.classList.add('fatal');
  loading.querySelector('.bar')?.classList.add('hidden');

  const text = document.getElementById('loading-text');
  if (!text) return;
  text.textContent = '';
  const head = document.createElement('strong');
  head.textContent = 'The sortie could not start';
  const body = document.createElement('span');
  body.className = 'fatal-detail';
  body.textContent = detail || 'Unknown error';
  text.append(head, document.createElement('br'), body);

  const inner = loading.querySelector('.loading-inner');
  if (!inner || inner.querySelector('.fatal-actions')) return;

  const actions = document.createElement('div');
  actions.className = 'fatal-actions';
  const url = pageUrl();
  if (url) {
    const link = document.createElement('code');
    link.className = 'fatal-url';
    link.textContent = url;
    actions.appendChild(link);
  }
  const row = document.createElement('div');
  row.className = 'fatal-buttons';

  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'btn compact';
  copy.textContent = 'Copy link';
  copy.addEventListener('click', () => {
    void copyPageUrl().then((ok) => {
      copy.textContent = ok ? 'Link copied' : 'Copy failed';
    });
  });

  const safari = document.createElement('button');
  safari.type = 'button';
  safari.className = 'btn';
  safari.textContent = 'Open in Safari';
  safari.addEventListener('click', () => {
    void copyPageUrl();
    openInSafari();
  });

  row.append(copy, safari);
  actions.appendChild(row);
  inner.appendChild(actions);
}
