// The Android shell (the Android shell repository): a WebView of this page, on the Solana Mobile
// dApp Store. What the page reads of it, as the shell defines it:
// - the marker it appends to the WebView's user agent (MainActivity.kt `appendUserAgentMarker`);
// - the name of its native wallet, the Wallet Standard wallet it injects at document start, which
//   carries each signature to the phone's wallet over Mobile Wallet Adapter
//   (android/app/src/main/assets/fade-wallet-bridge.js `NAME`).
// Both are matched together: a wallet by that name outside the shell is listed as any other.

/** The shell's user agent marker. */
export const SHELL_UA_MARKER = 'Solana Mobile Web Shell';
/** The shell's native wallet, as it registers. */
export const NATIVE_WALLET_NAME = 'Fade Swap on this phone';

/** Whether the page runs in the Android shell, from its user agent. */
export const inShell = (userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): boolean =>
  userAgent.includes(SHELL_UA_MARKER);
