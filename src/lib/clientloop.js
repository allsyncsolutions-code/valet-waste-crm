// ClientLoop — second payment processor (dual pricing, cards, ACH, financing).
// This phase is onboarding only: the merchant application is a hosted wizard
// embedded as the <apply-session> web component. We never touch application
// data ourselves — we mount their component, theme it, and persist the
// session/status events their events bubble up. Charging through ClientLoop
// is a separate, later phase.
//
// Credentials (provisioned by ClientLoop for AllSync Solutions, Nov 2026):
export const CLIENTLOOP_CONFIG_PROD = '3M4QZSCKJpTAQ7PpiUEyCt88mxN'
export const CLIENTLOOP_CONFIG_STAGE = '3M4T4femqFX8BxDpSSZLN8wG93z'

// Load https://js.clientloop.com/apply.iife.js once, cached as a promise; on
// failure reset the cache so a retry can reload.
let scriptPromise = null
export function loadClientloopApply() {
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script')
      s.type = 'module'
      s.src = 'https://js.clientloop.com/apply.iife.js'
      s.onload = () => resolve()
      s.onerror = () => {
        scriptPromise = null
        reject(new Error('Could not load the ClientLoop application form — check the connection and try again.'))
      }
      document.head.appendChild(s)
    })
  }
  return scriptPromise
}

// Env override: set localStorage 'vw:clientloop:env' to 'stage' (or pass
// ?clientloop_env=stage once, which stores it) to run the wizard against
// ClientLoop's sandbox with the stage configuration id.
export function clientloopEnv() {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('clientloop_env')
    if (fromUrl === 'stage' || fromUrl === 'production') {
      localStorage.setItem('vw:clientloop:env', fromUrl)
      return fromUrl
    }
    return localStorage.getItem('vw:clientloop:env') === 'stage' ? 'stage' : 'production'
  } catch {
    return 'production'
  }
}

// Brand theme for the wizard — a COMPLETE daisyUI token set (no `theme`
// attribute, so these replace the whole theme). Primary/secondary are the
// CRM's greens/blues; content colors chosen for luminance.
export const CLIENTLOOP_THEME = JSON.stringify({
  'color-scheme': 'light',
  '--color-primary': '#1f7a4d',
  '--color-primary-content': '#ffffff',
  '--color-secondary': '#155e9c',
  '--color-secondary-content': '#ffffff',
  '--color-accent': '#c08a2e',
  '--color-accent-content': '#ffffff',
  '--color-neutral': '#1a2420',
  '--color-neutral-content': '#ffffff',
  '--color-base-100': '#ffffff',
  '--color-base-200': '#f7f9f7',
  '--color-base-300': '#e6eae6',
  '--color-base-content': '#1a2420',
  '--color-info': '#155e9c',
  '--color-info-content': '#ffffff',
  '--color-success': '#1f7a4d',
  '--color-success-content': '#ffffff',
  '--color-warning': '#c08a2e',
  '--color-warning-content': '#1a2420',
  '--color-error': '#c0492f',
  '--color-error-content': '#ffffff',
  '--radius-box': '0.75rem',
  '--radius-field': '0.5rem',
})

// Square brand mark for the wizard header — inline SVG per the docs' preference.
export const CLIENTLOOP_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1f7a4d"/><path d="M20 25h24l-2.6 19a5 5 0 0 1-5 4.4H27.6a5 5 0 0 1-5-4.4L20 25z" fill="#ffffff"/><path d="M26 25l1.8-7h8.4l1.8 7" stroke="#ffffff" stroke-width="3.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>'

// Pre-fill the applicant email while the wizard is mounted: park ?applicant=
// on the page URL (the hosted form reads it), and strip it when the panel
// closes so it doesn't leak into copied links.
export function setApplicantParam(email) {
  const url = new URL(window.location.href)
  if (email) url.searchParams.set('applicant', email)
  else url.searchParams.delete('applicant')
  window.history.replaceState(null, '', url)
}
