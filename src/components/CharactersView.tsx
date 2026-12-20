import { useEffect, useState } from 'react';
import { Plus, Trash2, Users, Volume2 } from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import {
  ConfirmModal,
  PageHeader,
  PanelSkeleton,
  StatusBanner,
  UI_BTN_PRIMARY,
  UI_CARD,
  UI_INPUT,
  UI_WELL,
} from './ui';
import type { JobRecord, TtsProviderInfo } from '../types';

interface CharactersViewProps {
  jobs: JobRecord[];
  providers: TtsProviderInfo[];
}

interface CharacterItem {
  id: string;
  jobId: string;
  name: string;
  role: string;
  voiceId: string;
  voiceName: string;
  description: string;
}

export function CharactersView({ jobs, providers }: CharactersViewProps) {
  const activeJob = jobs[0] ?? null;
  const [selectedJobId, setSelectedJobId] = useState<string>(activeJob?.id || '');
  const [characters, setCharacters] = useState<CharacterItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteChar, setConfirmDeleteChar] = useState<CharacterItem | null>(null);

  const [nameInput, setNameInput] = useState('');
  const [roleInput, setRoleInput] = useState('Protagonista');
  const [descInput, setDescInput] = useState('');
  const [selectedProviderId, setSelectedProviderId] = useState(
    providers[0]?.id || 'piper-local-tts'
  );
  const currentProvider = providers.find((p) => p.id === selectedProviderId) ?? providers[0];
  const [selectedVoiceId, setSelectedVoiceId] = useState(currentProvider?.voices[0]?.id || 'Kore');

  const currentJob = jobs.find((j) => j.id === selectedJobId) ?? activeJob;

  useEffect(() => {
    if (activeJob && !selectedJobId) {
      setSelectedJobId(activeJob.id);
    }
  }, [activeJob, selectedJobId]);

  useEffect(() => {
    if (!currentProvider || currentProvider.voices.length === 0) return;
    if (!currentProvider.voices.some((v) => v.id === selectedVoiceId)) {
      setSelectedVoiceId(currentProvider.voices[0].id);
    }
  }, [currentProvider, selectedVoiceId]);

  const loadCharacters = async (jobId: string) => {
    if (!jobId) return;
    setLoading(true);
    const res = await safeApiFetch<{ characters: CharacterItem[] }>(
      `/api/jobs/${jobId}/characters`
    );
    if (res.ok && res.data) {
      setCharacters(res.data.characters || []);
    } else if (!res.ok) {
      setError(res.errorText || 'Falha ao carregar elenco.');
    }
    setLoading(false);
  };

  useEffect(() => {
    if (selectedJobId) {
      void loadCharacters(selectedJobId);
    }
  }, [selectedJobId]);

  const handleAddCharacter = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedJobId || !nameInput.trim()) return;
    setError(null);

    const voiceObj = currentProvider?.voices.find((v) => v.id === selectedVoiceId);

    const res = await safeApiFetch<{ characters: CharacterItem[] }>(
      `/api/jobs/${selectedJobId}/characters`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: nameInput.trim(),
          role: roleInput.trim(),
          voiceId: selectedVoiceId,
          voiceName: voiceObj?.name || selectedVoiceId,
          description: descInput.trim(),
        }),
      }
    );
    if (!res.ok || !res.data) {
      setError(res.errorText || 'Falha ao cadastrar personagem.');
      return;
    }
    setCharacters(res.data.characters || []);
    setNameInput('');
    setDescInput('');
  };

  const handleDelete = async (charId: string) => {
    if (!selectedJobId) return;
    setError(null);
    const res = await safeApiFetch<{ characters: CharacterItem[] }>(
      `/api/jobs/${selectedJobId}/characters/${charId}`,
      { method: 'DELETE' }
    );
    if (res.ok && res.data) {
      setCharacters(res.data.characters || []);
    } else if (!res.ok) {
      setError(res.errorText || 'Falha ao remover personagem.');
    }
  };

  const DEFAULT_CAST_PRESETS = [
    { name: 'Narrador', role: 'Voz Principal', desc: 'Tom neutro, claro, cadenciado e imersivo.' },
    { name: 'Investigador', role: 'Protagonista', desc: 'Timbre tenso, sério e racional.' },
    { name: 'Testemunha Perturbada', role: 'Secundário', desc: 'Voz trêmula e apreensiva.' },
    { name: 'Entidade Ancestral', role: 'Antagonista / Sobrenatural', desc: 'Presença profunda, misteriosa e marcante.' },
  ];

  const handleAddPreset = async (preset: (typeof DEFAULT_CAST_PRESETS)[0]) => {
    if (!selectedJobId) return;
    setError(null);
    const voice = currentProvider?.voices[0];
    const res = await safeApiFetch<{ characters: CharacterItem[] }>(
      `/api/jobs/${selectedJobId}/characters`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: preset.name,
          role: preset.role,
          voiceId: voice?.id || 'Kore',
          voiceName: voice?.name || 'Kore',
          description: preset.desc,
        }),
      }
    );
    if (res.ok && res.data) {
      setCharacters(res.data.characters || []);
    } else if (!res.ok) {
      setError(res.errorText || 'Falha ao adicionar personagem sugerido.');
    }
  };

  return (
    <div className="space-y-6 sm:space-y-8">
      <PageHeader
        eyebrow="Elenco & Dublagem"
        title="Estúdio de Personagens e Múltiplas Vozes"
        description="Cadastre o elenco do audiolivro e associe vozes individualizadas com consistência mantida em toda a obra. O elenco revisado na aba Direção Narrativa (DNA) é importado automaticamente ao iniciar a produção."
        actions={
          jobs.length > 0 ? (
            <div className="w-full sm:w-72">
              <label htmlFor="select-job-chars" className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Audiolivro selecionado
              </label>
              <select
                id="select-job-chars"
                value={selectedJobId}
                onChange={(e) => setSelectedJobId(e.target.value)}
                className={UI_INPUT}
              >
                {jobs.map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.bookTitle || 'Audiolivro'} ({j.voiceName})
                  </option>
                ))}
              </select>
            </div>
          ) : undefined
        }
      />

      {!currentJob ? (
        <div className={`${UI_CARD} p-8 text-center text-sm text-slate-500 dark:text-slate-400`}>
          Nenhum audiolivro disponível. Importe um livro primeiro para configurar o elenco.
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 sm:gap-8">
          {/* Character Registration Form */}
          <div className={`lg:col-span-5 ${UI_CARD} p-5 sm:p-6 space-y-5 h-fit`}>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-2">
              <Users className="w-4 h-4 text-teal-700 dark:text-amber-400" aria-hidden="true" />
              <span>Adicionar Personagem ao Elenco</span>
            </h2>

            <form onSubmit={handleAddCharacter} className="space-y-4">
              <div>
                <label htmlFor="char-name" className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Nome do Personagem
                </label>
                <input
                  id="char-name"
                  type="text"
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder="Ex: Professor Armitage"
                  required
                  className={UI_INPUT}
                />
              </div>

              <div>
                <label htmlFor="char-role" className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Papel na História
                </label>
                <input
                  id="char-role"
                  type="text"
                  value={roleInput}
                  onChange={(e) => setRoleInput(e.target.value)}
                  placeholder="Ex: Investigador / Narrador / Entidade"
                  className={UI_INPUT}
                />
              </div>

              <div>
                <label htmlFor="char-provider" className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Motor de Voz
                </label>
                <select
                  id="char-provider"
                  value={selectedProviderId}
                  onChange={(e) => {
                    setSelectedProviderId(e.target.value);
                    const p = providers.find((x) => x.id === e.target.value);
                    if (p && p.voices.length > 0) setSelectedVoiceId(p.voices[0].id);
                  }}
                  className={UI_INPUT}
                >
                  {providers.map((p) => (
                    <option key={p.id} value={p.id} disabled={!p.configured}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="char-voice" className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Voz Específica
                </label>
                <select
                  id="char-voice"
                  value={selectedVoiceId}
                  onChange={(e) => setSelectedVoiceId(e.target.value)}
                  className={UI_INPUT}
                >
                  {(currentProvider?.voices ?? []).map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name} {v.gender ? `(${v.gender})` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="char-desc" className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Notas de Interpretação
                </label>
                <textarea
                  id="char-desc"
                  rows={2}
                  value={descInput}
                  onChange={(e) => setDescInput(e.target.value)}
                  placeholder="Ex: Tom sério, cadenciado e pausado..."
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0e1219] px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-teal-700 dark:focus:border-amber-400 focus:outline-none focus:ring-2 focus:ring-teal-700/20 dark:focus:ring-amber-400/20"
                />
              </div>

              {error && <StatusBanner variant="error" message={error} />}

              <button type="submit" className={`w-full ${UI_BTN_PRIMARY}`}>
                <Plus className="w-4 h-4" aria-hidden="true" />
                <span>Salvar Personagem</span>
              </button>
            </form>

            <div className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-2">
              <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                Elencos Padrão (Sugestões)
              </p>
              <div className="flex flex-wrap gap-1.5">
                {DEFAULT_CAST_PRESETS.map((preset, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => handleAddPreset(preset)}
                    className="px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md transition-colors min-h-[34px]"
                  >
                    + {preset.name}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Character List */}
          <div className={`lg:col-span-7 ${UI_CARD} p-5 sm:p-6 space-y-5`}>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Elenco Configurado para &ldquo;{currentJob.bookTitle}&rdquo; ({characters.length})
            </h2>

            {loading ? (
              <PanelSkeleton rows={3} />
            ) : characters.length === 0 ? (
              <div className="text-center py-12 text-slate-500 dark:text-slate-400 space-y-2 border border-dashed border-slate-200 dark:border-slate-800 rounded-xl p-6">
                <Users className="w-8 h-8 mx-auto opacity-50" aria-hidden="true" />
                <p className="text-sm font-medium">Nenhum personagem cadastrado ainda.</p>
                <p className="text-xs">
                  Adicione personagens ao lado para individualizar as vozes e o estilo de interpretação.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {characters.map((char) => (
                  <div
                    key={char.id}
                    className={`${UI_WELL} p-4 flex items-start justify-between gap-4`}
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          {char.name}
                        </h3>
                        <span className="text-[11px] px-2 py-0.5 rounded bg-teal-100 dark:bg-amber-500/15 text-teal-800 dark:text-amber-300 font-medium">
                          {char.role}
                        </span>
                      </div>
                      <p className="text-xs text-slate-600 dark:text-slate-400 flex items-center gap-1.5">
                        <Volume2 className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
                        <span>Voz: {char.voiceName}</span>
                      </p>
                      {char.description && (
                        <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed italic">
                          &ldquo;{char.description}&rdquo;
                        </p>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => setConfirmDeleteChar(char)}
                      aria-label={`Excluir personagem ${char.name}`}
                      className="p-2 text-slate-400 hover:text-red-600 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors min-h-[38px] min-w-[38px] flex items-center justify-center shrink-0"
                    >
                      <Trash2 className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <ConfirmModal
        open={Boolean(confirmDeleteChar)}
        title="Remover personagem do elenco?"
        description={
          confirmDeleteChar
            ? `O personagem "${confirmDeleteChar.name}" será removido da configuração de elenco deste audiolivro.`
            : ''
        }
        confirmLabel="Remover personagem"
        danger
        onCancel={() => setConfirmDeleteChar(null)}
        onConfirm={() => {
          const target = confirmDeleteChar;
          setConfirmDeleteChar(null);
          if (target) void handleDelete(target.id);
        }}
      />
    </div>
  );
}
