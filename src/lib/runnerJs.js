// Loads the Run Payments Runner.js tokenization library once and resolves with
// the global `Runner` constructor. Runner.js renders card fields inside an
// iframe it owns, so the PAN never reaches our server or the edge function —
// only the resulting account_token + expiry do.
//
// Docs: https://docs.runpayments.io/docs/guides/tokenization/runner-js
const RUNNER_SRC = 'https://javelin.runpayments.io/javascripts/1.5.5/runner.js'

let loader = null
export function loadRunner() {
  if (loader) return loader
  loader = new Promise((resolve, reject) => {
    if (typeof window !== 'undefined' && window.Runner) return resolve(window.Runner)
    // One automatic retry: script-tag loads occasionally fail on a flaky
    // connection, a racing content blocker, or a CDN hiccup — a single
    // fresh attempt (cache-busted) clears the large majority of those.
    // Only a second failure is a real "can't load" for the user.
    let attempt = 0
    const fail = (msg) => { loader = null; reject(new Error(msg)) } // leave no cached rejection: the next loadRunner() (modal reopen, remount) starts fresh
    const tryLoad = () => {
      attempt += 1
      const s = document.createElement('script')
      s.src = RUNNER_SRC + (attempt > 1 ? `?r=${Date.now()}` : '')
      s.async = true
      s.onload = () => (window.Runner ? resolve(window.Runner) : fail('Runner.js failed to initialize.'))
      s.onerror = () => {
        if (attempt === 1) setTimeout(tryLoad, 2000)
        else fail('Could not load the Run Payments card form. Check your connection and try again. (An ad blocker, VPN, or company network can also block it — try another network or disable the blocker for this site.)')
      }
      document.head.appendChild(s)
    }
    tryLoad()
  })
  return loader
}

// Tokenize with the CardPointe iframe quirk handled: Runner debounces its
// field state, so a tokenize() fired the instant our button is clicked (which
// blurs the iframe) can read the fields as empty. Wait for the debounce to
// settle, and retry once — only then is an empty result a real "incomplete".
//
// NOTE: the iframe fields are SINGLE-USE. After any tokenize() call (success,
// decline, or empty read) Runner masks and consumes what was typed, so every
// later tokenize returns {"account_token":"","expiry":"","bank_account":null,
// "risk_info":null,"card_info":{}} while the form still LOOKS filled. There
// is no reset() API — callers must remount the container element and re-init
// a fresh Runner before the next attempt (see resetCardForm in PayPage etc).
export async function tokenizeCard(runner, { settleMs = 800, retryMs = 1200 } = {}) {
  const once = () => new Promise((resolve) => runner.tokenize(resolve))
  await new Promise((r) => setTimeout(r, settleMs))
  let res = await once()
  if (!res || (!res.account_token && !res.token)) {
    await new Promise((r) => setTimeout(r, retryMs))
    res = await once()
  }
  return res
}

// The Runner/CardConnect tokenizer answers failures as a response object with
// an `error` field (e.g. "Card number not valid") — NOT an empty response.
// Callers used to treat both the same and showed a useless generic "couldn't
// read the card" message. Extract the real reason when there is one.
export function tokenizeError(res) {
  if (res && typeof res === 'object' && res.error) return String(res.error)
  return null
}

// ACH (bank account) payment method availability.
//
// ENABLED 2026-11-19: Run approved + enabled ACH on the production MID
// (496647545888). The ACH branch in initRunnerForm + the charge_invoice 'ach'
// path were built earlier and validated in the Oct/Nov UAT against
// BCX202416963973 (4/4 Solution Script cases Approved).
//
// BROKEN 2026-11-30 (morning): Runner.js renders card-vs-bank purely from the
// tokenization ACCOUNT'S GATEWAY PRODUCT (fetched per public key + MID) — the
// card MID resolves to "Card Connect" only, so the ACH tab rendered a CARD
// form. Verified via /api/v1/accounts/show_by_token (merchant_type_id 1).
//
// FIXED 2026-11-30 (evening): Run activated the ACH product on the separate
// ACH MID (BCX-prefixed) and issued ISV credentials. Verified live: ISV public
// key + ACH MID renders the bank form (routing/account/confirm), while any
// key + card MID still renders the card tokenizer. So: cards keep using
// run_public_key + run_mid; ACH uses payment.ach.publicKey + payment.ach.mid
// from portal pay_info (stored in app_settings, migration 0076), and
// charge_invoice mints an ISV-level token for the ACH MID.
export const ACH_ENABLED = true

// Init a Runner.js form for the requested method. 'card' renders the usual
// card number/expiry/CVV iframe fields; 'ach' renders bank-account fields
// (account/routing/confirm + account type + holder name) per Run's docs:
// https://docs.runpayments.io/docs/guides/tokenization/runner-js (ACH section).
export function initRunnerForm(Runner, { element, publicKey, mid, env, method }) {
  const r = new Runner()
  if (method === 'ach') {
    r.init({
      element,
      publicKey,
      mid,
      env,
      accountNumberLabel: 'Account number',
      routingNumberLabel: 'Routing number',
      repeatedAccountNumberLabel: 'Confirm account number',
      accountTypeLabel: 'Account type',
      customerNameLabel: 'Account holder name',
      entryClassCodeLabel: 'Entry class',
      errorType: 'field',
    })
  } else {
    r.init({ element, publicKey, mid, env, useExpiry: true, useCvv: true })
  }
  return r
}
