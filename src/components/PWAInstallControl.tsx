import { useCallback, useEffect, useState } from 'react';
import { Download, Share, Smartphone, WifiOff, X } from 'lucide-react';
import { UI_BTN_SECONDARY } from './ui';

interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{
    outcome: 'accepted' | 'dismissed';
    platform: string;
  }>;
  prompt(): Promise<void>;
}

export function useOnlineStatus(): boolean {
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  return isOnline;
}

export function usePWAInstall() {
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isStandalone, setIsStandalone] = useState<boolean>(false);
  const [isIOS, setIsIOS] = useState<boolean>(false);

  useEffect(() => {
    const checkStandalone = () => {
      const standalone =
        window.matchMedia?.('(display-mode: standalone)').matches ||
        (window.navigator as unknown as { standalone?: boolean }).standalone === true;
      setIsStandalone(Boolean(standalone));
    };

    checkStandalone();

    const ua = navigator.userAgent.toLowerCase();
    const isAppleTouch =
      /iphone|ipad|ipod/.test(ua) ||
      (/macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1);
    const isSafari = /safari\//.test(ua) && !/chrome|crios|fxios|edgios|android/.test(ua);
    setIsIOS(Boolean(isAppleTouch && isSafari));

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setInstallPrompt(null);
      setIsStandalone(true);
    };

    const mq = window.matchMedia?.('(display-mode: standalone)');
    const handleDisplayChange = () => checkStandalone();
    mq?.addEventListener?.('change', handleDisplayChange);

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    return () => {
      mq?.removeEventListener?.('change', handleDisplayChange);
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  const install = useCallback(async (): Promise<boolean> => {
    if (!installPrompt) return false;
    await installPrompt.prompt();
    const { outcome } = await installPrompt.userChoice;
    if (outcome === 'accepted') {
      setInstallPrompt(null);
      return true;
    }
    return false;
  }, [installPrompt]);

  return {
    canInstall: Boolean(installPrompt) && !isStandalone,
    isStandalone,
    isIOS: isIOS && !isStandalone,
    install,
  };
}

export function PWAInstallButton() {
  const { canInstall, isStandalone, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isStandalone) return null;
  if (!canInstall && !isIOS) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => {
          if (canInstall) {
            void install();
          } else if (isIOS) {
            setShowIOSGuide(true);
          }
        }}
        title={isIOS ? 'Como instalar no iPhone/iPad' : 'Instalar Voz de Epona como aplicativo'}
        data-testid="pwa-install-button"
        className="inline-flex items-center gap-1.5 px-2.5 py-2 text-xs font-medium text-teal-800 dark:text-amber-200 bg-teal-50 dark:bg-amber-500/15 hover:bg-teal-100 dark:hover:bg-amber-500/25 border border-teal-200 dark:border-amber-500/35 rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[38px]"
      >
        {isIOS ? (
          <Smartphone className="w-4 h-4 shrink-0" aria-hidden="true" />
        ) : (
          <Download className="w-4 h-4 shrink-0" aria-hidden="true" />
        )}
        <span className="hidden lg:inline">Instalar app</span>
      </button>

      {showIOSGuide && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="ios-pwa-install-title"
          className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowIOSGuide(false);
          }}
        >
          <div className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-700 rounded-2xl max-w-md w-full p-6 space-y-4 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <h2
                  id="ios-pwa-install-title"
                  className="font-editorial text-lg font-semibold text-slate-900 dark:text-slate-50"
                >
                  Instalar no iPhone / iPad (Safari)
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Use o Voz de Epona em tela cheia com cache local no dispositivo.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                aria-label="Fechar instruções"
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <ol className="space-y-3 text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-teal-700 dark:bg-amber-500 text-white dark:text-slate-950 font-semibold flex items-center justify-center shrink-0">
                  1
                </span>
                <span>
                  Toque no botão{' '}
                  <strong className="inline-flex items-center gap-1 text-slate-900 dark:text-slate-100">
                    Compartilhar <Share className="w-3.5 h-3.5" aria-hidden="true" />
                  </strong>{' '}
                  na barra do Safari.
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-teal-700 dark:bg-amber-500 text-white dark:text-slate-950 font-semibold flex items-center justify-center shrink-0">
                  2
                </span>
                <span>
                  Role a lista e toque em{' '}
                  <strong className="text-slate-900 dark:text-slate-100">
                    Adicionar à Tela de Início
                  </strong>
                  .
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-teal-700 dark:bg-amber-500 text-white dark:text-slate-950 font-semibold flex items-center justify-center shrink-0">
                  3
                </span>
                <span>
                  Confirme em <strong className="text-slate-900 dark:text-slate-100">Adicionar</strong>.
                  Seus projetos e segmentos salvos no OPFS/IndexedDB permanecem isolados neste aparelho.
                </span>
              </li>
            </ol>

            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className={UI_BTN_SECONDARY}
              >
                Entendi
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export function OfflineIndicator() {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;

  return (
    <div
      role="status"
      data-testid="pwa-offline-banner"
      className="bg-amber-50 dark:bg-amber-950/60 border-b border-amber-200 dark:border-amber-800/70 text-amber-950 dark:text-amber-100 px-4 py-2 text-xs flex items-center justify-center gap-2 text-center"
    >
      <WifiOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span>
        Sem conexão com a internet. Os audiolivros e fragmentos já salvos neste dispositivo continuam acessíveis localmente.
      </span>
    </div>
  );
}
