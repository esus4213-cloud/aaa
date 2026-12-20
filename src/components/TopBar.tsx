import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArchiveRestore,
  BookOpen,
  ChevronDown,
  Compass,
  Cpu,
  Film,
  Layers,
  Menu,
  Monitor,
  Moon,
  Music,
  Plus,
  Settings,
  Sparkles,
  Sun,
  Users,
  X,
} from 'lucide-react';
import { useTheme, type ThemePreference } from '../lib/theme';
import { EponaCelticEmblem } from './EponaCelticEmblem';
import { PWAInstallButton } from './PWAInstallControl';

export type AppTab =
  | 'library'
  | 'import'
  | 'production'
  | 'videos'
  | 'providers'
  | 'direction'
  | 'soundtrack'
  | 'characters'
  | 'lovecraft'
  | 'diagnostics'
  | 'recovery'
  | 'settings';

interface TopBarProps {
  activeTab: AppTab;
  onSelectTab: (tab: AppTab) => void;
  onNewAudiobook: () => void;
}

const PRIMARY_DESKTOP_TABS: Array<{ id: AppTab; label: string }> = [
  { id: 'library', label: 'Biblioteca' },
  { id: 'import', label: 'Criar Audiolivro' },
  { id: 'production', label: 'Produção' },
  { id: 'videos', label: 'Vídeos' },
  { id: 'providers', label: 'Vozes e Motor' },
];

const SECONDARY_ITEMS: Array<{
  id: AppTab;
  label: string;
  desc: string;
  icon: typeof Compass;
}> = [
  {
    id: 'direction',
    label: 'Direção Narrativa',
    desc: 'Estilos literários, cenas, pausas e dicionário de pronúncia',
    icon: Compass,
  },
  {
    id: 'soundtrack',
    label: 'Trilhas Sonoras',
    desc: 'Ambientação instrumental, ducking vocal e Música Druídica',
    icon: Music,
  },
  {
    id: 'characters',
    label: 'Elenco & Dublagem',
    desc: 'Vozes dedicadas por personagem e papéis dramáticos',
    icon: Users,
  },
  {
    id: 'lovecraft',
    label: 'Horror Cósmico',
    desc: 'Perfis atmosféricos e modulação acústica especializada',
    icon: Sparkles,
  },
  {
    id: 'recovery',
    label: 'Recuperar Produção',
    desc: 'Reconstruir audiolivros a partir de pastas e fragmentos existentes',
    icon: ArchiveRestore,
  },
  {
    id: 'diagnostics',
    label: 'Diagnóstico & Histórico',
    desc: 'Saúde do motor Piper, filas, armazenamento e recuperação',
    icon: Activity,
  },
  {
    id: 'settings',
    label: 'Configurações',
    desc: 'Aparência Clara, Escura ou Sistema e preferências',
    icon: Settings,
  },
];

const MOBILE_PRIMARY_TABS: Array<{
  id: AppTab;
  label: string;
  icon: typeof BookOpen;
}> = [
  { id: 'library', label: 'Biblioteca', icon: BookOpen },
  { id: 'import', label: 'Criar', icon: Plus },
  { id: 'production', label: 'Produção', icon: Layers },
  { id: 'videos', label: 'Vídeos', icon: Film },
];

const THEME_LABELS: Record<ThemePreference, string> = {
  light: 'Tema: Claro (clique para alternar)',
  dark: 'Tema: Escuro (clique para alternar)',
  system: 'Tema: Sistema (clique para alternar)',
};

const THEME_SHORT: Record<ThemePreference, string> = {
  light: 'Claro',
  dark: 'Escuro',
  system: 'Sistema',
};

export function TopBar({ activeTab, onSelectTab, onNewAudiobook }: TopBarProps) {
  const { preference, cyclePreference } = useTheme();
  const [studiosOpen, setStudiosOpen] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement | null>(null);

  const isSecondaryActive = SECONDARY_ITEMS.some((item) => item.id === activeTab);
  const activeSecondary = SECONDARY_ITEMS.find((item) => item.id === activeTab);
  const isMobileSecondaryActive = isSecondaryActive || activeTab === 'providers';

  useEffect(() => {
    if (!studiosOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setStudiosOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setStudiosOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [studiosOpen]);

  useEffect(() => {
    if (!mobileMoreOpen) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMoreOpen(false);
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [mobileMoreOpen]);

  const handleNavigate = (tab: AppTab) => {
    setStudiosOpen(false);
    setMobileMoreOpen(false);
    onSelectTab(tab);
  };

  return (
    <>
      <header className="sticky top-0 z-30 bg-white/95 dark:bg-[#0e121a]/95 backdrop-blur-md border-b border-slate-200 dark:border-slate-800/90 transition-colors">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-14 md:h-16 flex items-center justify-between gap-4">
          {/* Left: Brand Wordmark */}
          <button
            type="button"
            onClick={() => handleNavigate('library')}
            className="inline-flex items-center gap-2.5 font-editorial text-lg sm:text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap shrink-0 text-left rounded-md"
          >
            <EponaCelticEmblem className="w-6 h-6 text-teal-800 dark:text-amber-400 shrink-0" />
            <span>Voz de Epona</span>
          </button>

          {/* Center: Clean Primary Navigation + Studios Dropdown */}
          <nav
            aria-label="Navegação principal"
            className="hidden md:flex items-center gap-5 lg:gap-6 text-xs lg:text-sm font-medium"
          >
            {PRIMARY_DESKTOP_TABS.map((item) => {
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleNavigate(item.id)}
                  className={`py-5 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                    isActive
                      ? 'border-teal-700 dark:border-amber-400 text-slate-900 dark:text-amber-50 font-semibold'
                      : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:border-slate-300 dark:hover:border-slate-700'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}

            <div className="relative" ref={dropdownRef}>
              <button
                type="button"
                aria-expanded={studiosOpen}
                aria-haspopup="menu"
                onClick={() => setStudiosOpen((prev) => !prev)}
                className={`inline-flex items-center gap-1.5 py-5 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  isSecondaryActive
                    ? 'border-teal-700 dark:border-amber-400 text-slate-900 dark:text-amber-50 font-semibold'
                    : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:border-slate-300 dark:hover:border-slate-700'
                }`}
              >
                <span>{activeSecondary ? activeSecondary.label : 'Estúdios e Sistema'}</span>
                <ChevronDown
                  className={`w-3.5 h-3.5 transition-transform duration-150 ${
                    studiosOpen ? 'rotate-180' : ''
                  }`}
                  aria-hidden="true"
                />
              </button>

              {studiosOpen && (
                <div
                  role="menu"
                  aria-label="Estúdios avançados e sistema"
                  className="absolute right-0 mt-1 w-80 rounded-xl bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-700/90 shadow-xl p-2 z-50"
                >
                  {SECONDARY_ITEMS.map((item) => {
                    const Icon = item.icon;
                    const active = activeTab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitem"
                        onClick={() => handleNavigate(item.id)}
                        className={`w-full flex items-start gap-3 p-2.5 rounded-lg text-left transition-colors ${
                          active
                            ? 'bg-teal-50 dark:bg-amber-500/15 text-teal-900 dark:text-amber-200'
                            : 'text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#19202e]'
                        }`}
                      >
                        <div
                          className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${
                            active
                              ? 'bg-teal-700 text-white dark:bg-amber-500 dark:text-slate-950'
                              : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          <Icon className="w-4 h-4" aria-hidden="true" />
                        </div>
                        <div className="min-w-0">
                          <div className="text-xs font-semibold">{item.label}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug mt-0.5">
                            {item.desc}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </nav>

          {/* Right: PWA Install + Theme Switcher & Primary CTA */}
          <div className="flex items-center gap-2.5 shrink-0">
            <PWAInstallButton />
            <button
              type="button"
              onClick={cyclePreference}
              title={THEME_LABELS[preference]}
              aria-label={THEME_LABELS[preference]}
              data-testid="quick-theme-toggle"
              className="inline-flex items-center gap-1.5 px-2.5 py-2 text-xs font-medium text-slate-700 dark:text-amber-200 bg-slate-100 dark:bg-slate-800/90 hover:bg-slate-200 dark:hover:bg-slate-800 border border-slate-200 dark:border-amber-500/30 rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[38px]"
            >
              {preference === 'dark' ? (
                <Moon className="w-4 h-4 text-amber-400" aria-hidden="true" />
              ) : preference === 'light' ? (
                <Sun className="w-4 h-4 text-amber-600" aria-hidden="true" />
              ) : (
                <Monitor className="w-4 h-4 text-teal-700 dark:text-amber-300" aria-hidden="true" />
              )}
              <span className="hidden sm:inline">{THEME_SHORT[preference]}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setStudiosOpen(false);
                setMobileMoreOpen(false);
                onNewAudiobook();
              }}
              className="px-3.5 sm:px-4 py-2 text-xs sm:text-sm font-semibold text-white bg-teal-700 hover:bg-teal-800 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400 rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[38px] md:min-h-[40px]"
            >
              Novo Audiolivro
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Bottom Tab Bar (5 ergonomically spaced items, >=44px tap targets) */}
      <nav
        aria-label="Navegação móvel"
        className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-white/95 dark:bg-[#0e121a]/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 grid grid-cols-5 h-15"
      >
        {MOBILE_PRIMARY_TABS.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => handleNavigate(item.id)}
              className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium min-h-[48px] transition-colors ${
                isActive
                  ? 'text-teal-800 dark:text-amber-300 font-semibold bg-slate-50 dark:bg-slate-900/80 border-t-2 border-teal-700 dark:border-amber-400'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="truncate max-w-full px-1">{item.label}</span>
            </button>
          );
        })}

        <button
          type="button"
          aria-expanded={mobileMoreOpen}
          aria-label="Abrir estúdios e sistema"
          onClick={() => setMobileMoreOpen((prev) => !prev)}
          className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium min-h-[48px] transition-colors ${
            mobileMoreOpen || isMobileSecondaryActive
              ? 'text-teal-800 dark:text-amber-300 font-semibold bg-slate-50 dark:bg-slate-900/80 border-t-2 border-teal-700 dark:border-amber-400'
              : 'text-slate-600 dark:text-slate-400'
          }`}
        >
          <Menu className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>Estúdios</span>
        </button>
      </nav>

      {/* Mobile Studios & System Sheet */}
      {mobileMoreOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Menu de estúdios e sistema"
          className="md:hidden fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-xs flex items-end"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileMoreOpen(false);
          }}
        >
          <div className="w-full bg-white dark:bg-[#12161f] border-t border-slate-200 dark:border-slate-700 rounded-t-2xl p-4 pb-6 space-y-3 max-h-[80vh] overflow-y-auto shadow-2xl">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <EponaCelticEmblem className="w-5 h-5 text-teal-800 dark:text-amber-400" />
                <span className="font-editorial text-base font-semibold text-slate-900 dark:text-slate-50">
                  Estúdios &amp; Sistema
                </span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMoreOpen(false)}
                aria-label="Fechar menu"
                className="p-2 rounded-lg text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 min-h-[44px] min-w-[44px] flex items-center justify-center"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-1.5">
              {[
                {
                  id: 'providers' as AppTab,
                  label: 'Vozes e Motor',
                  desc: 'Piper TTS Local, Gemini TTS e calibração acústica',
                  icon: Cpu,
                },
                ...SECONDARY_ITEMS,
              ].map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleNavigate(item.id)}
                    className={`w-full flex items-center gap-3 p-3 rounded-xl text-left transition-colors min-h-[52px] ${
                      active
                        ? 'bg-teal-50 dark:bg-amber-500/15 text-teal-900 dark:text-amber-200 border border-teal-200 dark:border-amber-500/30'
                        : 'bg-slate-50/70 dark:bg-[#0e1219] text-slate-800 dark:text-slate-200 border border-slate-200/80 dark:border-slate-800'
                    }`}
                  >
                    <Icon
                      className={`w-5 h-5 shrink-0 ${
                        active ? 'text-teal-700 dark:text-amber-400' : 'text-slate-500 dark:text-slate-400'
                      }`}
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold">{item.label}</p>
                      <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {item.desc}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
