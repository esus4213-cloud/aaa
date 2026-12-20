import { registerSW } from 'virtual:pwa-register';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

try {
  registerSW({
    immediate: true,
    onOfflineReady() {
      // Offline app shell ready
    },
  });
} catch {
  // Ignore SW registration failure in restricted environments
}

createRoot(document.getElementById('root')!).render(<App />);
