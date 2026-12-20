import { useEffect, useState } from 'react';
import { Volume2, Zap } from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import { PageHeader, StatusBanner, UI_BTN_PRIMARY, UI_CARD, UI_INPUT } from './ui';
import type { JobRecord, LovecraftConfig } from '../types';

interface LovecraftianStudioViewProps {
  jobs: JobRecord[];
}

const COSMIC_SUBMODES = [
  'Horror cósmico',
  'Entidade ancestral',
  'Relato proibido',
  'Terror psicológico',
  'Investigação macabra',
  'Desespero',
  'Mistério contemplativo',
  'Revelação aterrorizante',
] as const;

const PRESETS = [
  {
    id: 'arkham',
    name: 'Arquétipo Arkham / Miskatonic',
    description:
      'Tom acadêmico tenso, pausas dramáticas e atmosfera de investigação acadêmica sombria.',
    recommendedVoice: 'Kore (Sério / Neutro)',
    reverb: 30,
    pitch: 0,
    subMode: 'Investigação macabra',
    pacingStyle: 'articulado e pausado',
  },
  {
    id: 'dunwich',
    name: 'Ecos de Dunwich',
    description:
      'Atmosfera rústica e opressiva, com graves reforçados e tensão rural inquietante.',
    recommendedVoice: 'Fenrir (Profundo / Misterioso)',
    reverb: 60,
    pitch: -3,
    subMode: 'Entidade ancestral',
    pacingStyle: 'grave e cadenciado',
  },
  {
    id: 'cthulhu',
    name: 'Chamado de Cthulhu',
    description:
      'Ressonância abissal cósmica, ideal para passagens de revelação de horrores inenarráveis.',
    recommendedVoice: 'Puck (Ressonante)',
    reverb: 85,
    pitch: -5,
    subMode: 'Horror cósmico',
    pacingStyle: 'solene e abissal',
  },
  {
    id: 'innsmouth',
    name: 'Sombra sobre Innsmouth',
    description:
      'Cadência hipnótica e úmida de segredos antigos e confissões noturnas.',
    recommendedVoice: 'Aoede (Hipnótica)',
    reverb: 50,
    pitch: -1,
    subMode: 'Relato proibido',
    pacingStyle: 'sussurrado e hipnótico',
  },
];

export function LovecraftianStudioView({ jobs }: LovecraftianStudioViewProps) {
  const activeJob = jobs[0] ?? null;
  const [selectedJobId, setSelectedJobId] = useState<string>(activeJob?.id || '');
  const [activePreset, setActivePreset] = useState<string>('arkham');
  const [subMode, setSubMode] = useState<string>('Horror cósmico');
  const [pacingStyle, setPacingStyle] = useState<string>('solene e pausado');
  const [ambientReverb, setAmbientReverb] = useState<number>(45);
  const [eldritchPitch, setEldritchPitch] = useState<number>(-2);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedJobId && activeJob?.id) {
      setSelectedJobId(activeJob.id);
    }
  }, [activeJob?.id, selectedJobId]);

  const currentJob = jobs.find((j) => j.id === selectedJobId) ?? activeJob;

  useEffect(() => {
    if (currentJob?.lovecraftConfig) {
      const cfg = currentJob.lovecraftConfig;
      if (cfg.preset) setActivePreset(cfg.preset);
      if (cfg.subMode) setSubMode(cfg.subMode);
      if (typeof cfg.ambientReverb === 'number') setAmbientReverb(cfg.ambientReverb);
      if (typeof cfg.eldritchPitch === 'number') setEldritchPitch(cfg.eldritchPitch);
      if (cfg.pacingStyle) setPacingStyle(cfg.pacingStyle);
    }
  }, [currentJob?.id]);

  const handleSelectPreset = (p: (typeof PRESETS)[0]) => {
    setActivePreset(p.id);
    setSubMode(p.subMode);
    setAmbientReverb(p.reverb);
    setEldritchPitch(p.pitch);
    setPacingStyle(p.pacingStyle);
  };

  const handleApply = async () => {
    if (!currentJob) return;
    setSaving(true);
    setSaved(false);
    setErrorMsg(null);
    const res = await safeApiFetch<{ ok: boolean; lovecraftConfig: LovecraftConfig }>(
      `/api/jobs/${currentJob.id}/lovecraft`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset: activePreset,
          subMode,
          ambientReverb,
          eldritchPitch,
          pacingStyle,
        }),
      }
    );
    setSaving(false);
    if (!res.ok) {
      setErrorMsg(res.errorText || 'Falha ao salvar perfil atmosférico Lovecraftiano.');
      return;
    }
    setSaved(true);
    setTimeout(() => setSaved(false), 3500);
  };

  return (
    <div className="space-y-6 sm:space-y-8">
      <PageHeader
        eyebrow="Estúdio Especializado · Texto 100% Fiel"
        title="Narração Cósmica e Horror Ancestral"
        description="Ajuste os parâmetros vocais e atmosféricos para obras importadas de terror cósmico, preservando integralmente cada palavra original sem adicionar ou alterar texto."
        actions={
          jobs.length > 0 ? (
            <div className="w-full sm:w-72">
              <label htmlFor="lovecraft-job" className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Audiolivro alvo
              </label>
              <select
                id="lovecraft-job"
                value={selectedJobId}
                onChange={(e) => setSelectedJobId(e.target.value)}
                className={UI_INPUT}
              >
                {jobs.map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.bookTitle || 'Audiolivro'}
                  </option>
                ))}
              </select>
            </div>
          ) : undefined
        }
      />

      {jobs.length === 0 && (
        <div className={`${UI_CARD} p-6 text-sm text-slate-600 dark:text-slate-400`}>
          Nenhum audiolivro em fila ainda. Você pode explorar os perfis abaixo e, assim que importar um
          livro na aba <strong>Criar Audiolivro</strong>, aplicar estas configurações diretamente à produção.
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
        {/* Presets & 8 Cosmic Horror Sub-modes */}
        <div className="lg:col-span-7 space-y-6">
          <div className="space-y-3">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Submodos de Terror Cósmico (8 estilos)
            </h2>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {COSMIC_SUBMODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setSubMode(mode)}
                  className={`px-3 py-2 text-xs font-medium rounded-lg border text-left transition-colors whitespace-nowrap truncate ${
                    subMode === mode
                      ? 'bg-teal-700 text-white border-teal-700 dark:bg-amber-500 dark:text-slate-950 dark:border-amber-500'
                      : 'bg-white dark:bg-[#12161f] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-slate-400'
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-3">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Perfis Atmosféricos Recomendados
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {PRESETS.map((p) => {
                const isSelected = activePreset === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => handleSelectPreset(p)}
                    className={`text-left p-5 rounded-xl border transition-all flex flex-col justify-between gap-4 ${
                      isSelected
                        ? 'bg-amber-500/10 border-amber-500/50 dark:bg-amber-500/15 text-slate-900 dark:text-amber-100'
                        : 'bg-white dark:bg-[#12161f] border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 text-slate-800 dark:text-slate-300'
                    }`}
                  >
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold">{p.name}</span>
                        {isSelected && <Zap className="w-4 h-4 text-amber-500 shrink-0" />}
                      </div>
                      <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                        {p.description}
                      </p>
                    </div>
                    <p className="text-[11px] font-mono text-amber-700 dark:text-amber-400">
                      {p.recommendedVoice} · {p.subMode}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Acoustic Controls Panel */}
        <div className={`lg:col-span-5 ${UI_CARD} p-5 sm:p-6 space-y-6 h-fit`}>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-2">
            <Volume2 className="w-4 h-4 text-teal-700 dark:text-amber-500" aria-hidden="true" />
            <span>Parâmetros Acústicos e Direção Vocal</span>
          </h2>

          <div className="space-y-5">
            <div>
              <label
                htmlFor="lovecraft-pacing"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              >
                Cadência e Respiração Dramática
              </label>
              <select
                id="lovecraft-pacing"
                value={pacingStyle}
                onChange={(e) => setPacingStyle(e.target.value)}
                className={UI_INPUT}
              >
                <option value="solene e pausado">Solene e pausado (padrão clássico)</option>
                <option value="grave e cadenciado">Grave e cadenciado</option>
                <option value="sussurrado e hipnótico">Sussurrado e hipnótico</option>
                <option value="tenso e crescente">Tenso com urgência crescente</option>
              </select>
            </div>

            <div>
              <div className="flex justify-between text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                <span>Ressonância / Reverb Abissal</span>
                <span className="font-mono tabular-nums text-teal-700 dark:text-amber-400">
                  {ambientReverb}%
                </span>
              </div>
              <input
                type="range"
                min="0"
                max="100"
                value={ambientReverb}
                onChange={(e) => setAmbientReverb(Number(e.target.value))}
                className="w-full accent-teal-700 dark:accent-amber-500 cursor-pointer"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Controla profundidade acústica sutil para grandes salões e relatos sombrios.
              </p>
            </div>

            <div>
              <div className="flex justify-between text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                <span>Modulação de Timbre (Pitch Shift)</span>
                <span className="font-mono tabular-nums text-teal-700 dark:text-amber-400">
                  {eldritchPitch} semitons
                </span>
              </div>
              <input
                type="range"
                min="-12"
                max="0"
                value={eldritchPitch}
                onChange={(e) => setEldritchPitch(Number(e.target.value))}
                className="w-full accent-teal-700 dark:accent-amber-500 cursor-pointer"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Ajusta os graves para conferir solenidade e peso à narração literária.
              </p>
            </div>

            {errorMsg && <StatusBanner variant="error" message={errorMsg} />}

            {saved && (
              <StatusBanner
                variant="success"
                message={`Perfil "${subMode}" salvo para o audiolivro selecionado.`}
              />
            )}

            <button
              type="button"
              onClick={handleApply}
              disabled={!currentJob || saving}
              className={`w-full ${UI_BTN_PRIMARY}`}
            >
              {saving ? 'Salvando configuração...' : 'Aplicar ao Audiolivro Ativo'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
