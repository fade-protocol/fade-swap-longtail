// Read by playwright.config.ts and the guard's own test (guard.e2e.ts), so the browser's resolver
// lockdown and its check never drift apart.

/** Chrome's --host-resolver-rules: no host name resolves but localhost, where both servers listen. */
export const RESOLVER_RULE = 'MAP * ~NOTFOUND, EXCLUDE localhost';
