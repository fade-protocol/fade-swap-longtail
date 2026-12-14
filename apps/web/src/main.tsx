import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  createDefaultAuthorizationCache,
  createDefaultChainSelector,
  createDefaultWalletNotFoundHandler,
  registerMwa,
} from '@solana-mobile/wallet-standard-mobile';
import { App } from './App';
import { WalletCheck } from './devnet/WalletCheck';
import './styles.css';

registerMwa({
  appIdentity: { name: 'Fade Swap', uri: window.location.origin, icon: '/icon-192.png' },
  authorizationCache: createDefaultAuthorizationCache(),
  chains: import.meta.env.VITE_FADE_NETWORK === 'devnet' ? ['solana:devnet'] : ['solana:mainnet'],
  chainSelector: createDefaultChainSelector(),
  onWalletNotFound: createDefaultWalletNotFoundHandler(),
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {import.meta.env.VITE_FADE_NETWORK === 'devnet' && window.location.pathname === '/wallet-check' ? (
      <main className="app">
        <WalletCheck />
      </main>
    ) : (
      <App />
    )}
  </StrictMode>,
);
