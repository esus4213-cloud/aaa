import fs from 'node:fs';
import path from 'node:path';
import type {
  SoundtrackCategoryId,
  SoundtrackCategorySpec,
  SoundtrackTrackSpec,
} from '../types.ts';

export const DEFAULT_UNIVERSAL_TRACK_ID = 'universal_horizonte_sereno';
export const DRUIDIC_CATEGORY_ID: SoundtrackCategoryId = 'musica_druidica';
export const DRUIDIC_TRACK_ID = 'musica_druidica_referencia';
export const DRUIDIC_REFERENCE_URL = 'https://www.youtube.com/watch?v=tk-74lmkacs';

export const SOUNDTRACK_CATEGORIES: SoundtrackCategorySpec[] = [
  {
    id: 'universal',
    code: 'A',
    name: 'Universal (Padrão Recomendado)',
    description:
      'Trilhas neutras, elegantes e acolhedoras que funcionam em longas sessões de leitura para qualquer gênero.',
    recommendedGenres: ['Geral', 'Ensaios', 'Ficção Literária', 'Não Ficção', 'Clássicos'],
    defaultTrackId: 'universal_horizonte_sereno',
    moodColor: 'emerald',
  },
  {
    id: 'fantasia',
    code: 'B',
    name: 'Fantasia',
    description:
      'Harpa celta, cordas suaves e cintilações de celesta para mundos mágicos e reinos antigos.',
    recommendedGenres: ['Fantasia', 'Folclore', 'Fábula', 'Fantasia Urbana'],
    defaultTrackId: 'fantasia_bosque_antigo',
    moodColor: 'teal',
  },
  {
    id: 'fantasia_epica',
    code: 'C',
    name: 'Fantasia Épica',
    description:
      'Grandes cordas orquestrais, metais nobres e movimento heroico para sagas e batalhas lendárias.',
    recommendedGenres: ['Alta Fantasia', 'Crônicas', 'Épico', 'Mitologia'],
    defaultTrackId: 'fantasia_epica_coroa_ferro',
    moodColor: 'amber',
  },
  {
    id: 'aventura',
    code: 'D',
    name: 'Aventura e Jornada',
    description:
      'Pulso acústico leve, cordas em movimento e sensação de estrada aberta e descoberta.',
    recommendedGenres: ['Aventura', 'Viagens', 'Exploração', 'Ficção Juvenil'],
    defaultTrackId: 'aventura_horizontes_abertos',
    moodColor: 'sky',
  },
  {
    id: 'romance',
    code: 'E',
    name: 'Romance e Afeto',
    description:
      'Piano íntimo, violoncelo caloroso e harmonias delicadas sem exageros sentimentais.',
    recommendedGenres: ['Romance', 'Epistolar', 'Drama Romântico'],
    defaultTrackId: 'romance_cartas_tarde',
    moodColor: 'rose',
  },
  {
    id: 'drama',
    code: 'F',
    name: 'Drama e Emoção',
    description:
      'Cordas expressivas e piano melancólico para conflitos humanos, perdas e superação.',
    recommendedGenres: ['Drama', 'Realismo', 'Memórias', 'Tragédia'],
    defaultTrackId: 'drama_ecos_outono',
    moodColor: 'indigo',
  },
  {
    id: 'terror_psicologico',
    code: 'G',
    name: 'Terror Psicológico',
    description:
      'Atmosfera claustrofóbica, notas isoladas e tensão sutil sem sustos artificiais.',
    recommendedGenres: ['Terror Psicológico', 'Gótico', 'Thriller Sombrio'],
    defaultTrackId: 'terror_psicologico_corredor_frio',
    moodColor: 'slate',
  },
  {
    id: 'horror_cosmico',
    code: 'H',
    name: 'Horror Cósmico',
    description:
      'Drones abissais graves, harmonias estranhas e reverberação ancestral para o desconhecido.',
    recommendedGenres: ['Horror Cósmico', 'Lovecraftiano', 'Weird Fiction'],
    defaultTrackId: 'horror_cosmico_abismo_estrelar',
    moodColor: 'violet',
  },
  {
    id: 'suspense',
    code: 'I',
    name: 'Suspense e Investigação',
    description:
      'Pulso contido, pizzicato discreto e tensão investigativa que mantém o foco na voz.',
    recommendedGenres: ['Suspense', 'Policial', 'Mistério', 'Espionagem'],
    defaultTrackId: 'suspense_noite_chuvosa',
    moodColor: 'zinc',
  },
  {
    id: 'historico_documental',
    code: 'J',
    name: 'Histórico / Documental',
    description:
      'Câmara clássica equilibrada, violoncelo e alaúde sereno para biografias e história.',
    recommendedGenres: ['História', 'Biografia', 'Documentário', 'Filosofia'],
    defaultTrackId: 'historico_documental_cronicas_tempo',
    moodColor: 'stone',
  },
  {
    id: 'contemplativo',
    code: 'K',
    name: 'Contemplativo / Filosófico',
    description:
      'Espaços sonoros amplos, piano minimalista e calma profunda para poesia e reflexão.',
    recommendedGenres: ['Poesia', 'Espiritualidade', 'Filosofia', 'Crônicas'],
    defaultTrackId: 'contemplativo_luz_silencio',
    moodColor: 'cyan',
  },
  {
    id: 'musica_druidica',
    code: 'L',
    name: 'Música Druídica',
    description:
      'Categoria independente dedicada à referência musical druídica (YouTube tk-74lmkacs), habilitada mediante importação local de arquivo de áudio autorizado pelo usuário.',
    recommendedGenres: ['Druídico', 'Celta', 'Folclore Ancestral', 'Mitologia'],
    defaultTrackId: 'musica_druidica_referencia',
    moodColor: 'emerald',
  },
];

export const SOUNDTRACK_TRACKS: SoundtrackTrackSpec[] = [
  // A. Universal
  {
    id: 'universal_horizonte_sereno',
    title: 'Horizonte Sereno (Universal Padrão)',
    categoryId: 'universal',
    categoryName: 'Universal',
    isUniversalDefault: true,
    moodTags: ['suave', 'acolhedor', 'neutro', 'longa_escuta', 'equilibrado'],
    instruments: ['Piano Felt', 'Cordas Suaves', 'Pad Atmosférico'],
    description:
      'Trilha padrão universal: piano felt caloroso em progressão acolhedora com cordas discretas. Projetada para horas de audição sem cansaço auditivo.',
    durationSec: 24,
    bpm: 60,
    musicalKey: 'C Maior / Am7',
    energyLevel: 'muito_suave',
    targetRms: 0.105,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Sem vocais, sem percussão, loop contínuo sem cliques, curva segura para voz.',
    synthPreset: 'universal_horizonte_sereno',
  },
  {
    id: 'universal_pagina_aberta',
    title: 'Página Aberta',
    categoryId: 'universal',
    categoryName: 'Universal',
    moodTags: ['calmo', 'limpo', 'literario', 'suave'],
    instruments: ['Piano Íntimo', 'Violoncelo Discreto', 'Pad Quente'],
    description:
      'Alternativa universal ligeiramente mais íntima, com acordes abertos em Fá Maior e dedilhado regular.',
    durationSec: 24,
    bpm: 60,
    musicalKey: 'F Maior',
    energyLevel: 'muito_suave',
    targetRms: 0.102,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Sem vocais, sem percussão, equilíbrio tonal neutro.',
    synthPreset: 'universal_pagina_aberta',
  },

  // B. Fantasia
  {
    id: 'fantasia_bosque_antigo',
    title: 'Bosque das Runas Antigas',
    categoryId: 'fantasia',
    categoryName: 'Fantasia',
    moodTags: ['magico', 'nostalgico', 'encantado', 'suave'],
    instruments: ['Harpa Celta', 'Cordas Etéreas', 'Celesta'],
    description:
      'Harpa dedilhada em modo Dórico com véu de cordas suaves e brilhos ocasionais de celesta.',
    durationSec: 24,
    bpm: 70,
    musicalKey: 'D Dórico',
    energyLevel: 'suave',
    targetRms: 0.108,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Loop perfeito em 24s; frequências médias reservadas para voz.',
    synthPreset: 'fantasia_bosque_antigo',
  },
  {
    id: 'fantasia_lago_estrelas',
    title: 'Lago das Estrelas',
    categoryId: 'fantasia',
    categoryName: 'Fantasia',
    moodTags: ['noturno', 'onirico', 'encantamento', 'calmo'],
    instruments: ['Harpa Suave', 'Pad Cristalino', 'Viola'],
    description:
      'Clima de magia noturna e sabedoria antiga com arpejos leves e sustentação longa.',
    durationSec: 24,
    bpm: 60,
    musicalKey: 'E Menor Natural',
    energyLevel: 'muito_suave',
    targetRms: 0.105,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Loop contínuo em 24s, livre de picos abruptos.',
    synthPreset: 'fantasia_lago_estrelas',
  },

  // C. Fantasia Épica
  {
    id: 'fantasia_epica_coroa_ferro',
    title: 'Coroa de Ferro e Vento',
    categoryId: 'fantasia_epica',
    categoryName: 'Fantasia Épica',
    moodTags: ['epico', 'nobre', 'grandioso', 'cinematografico'],
    instruments: ['Cordas Orquestrais', 'Trompa Nobre', 'Violoncelo'],
    description:
      'Base orquestral grandiosa em Lá Menor heroico com graves firmes e brilho nobre sem competir com a locução.',
    durationSec: 24,
    bpm: 80,
    musicalKey: 'A Menor / F Maior',
    energyLevel: 'moderada',
    targetRms: 0.112,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Sem bateria agressiva; crescendo controlado.',
    synthPreset: 'fantasia_epica_coroa_ferro',
  },
  {
    id: 'fantasia_epica_citadela_dourada',
    title: 'Cidadela do Sol Poente',
    categoryId: 'fantasia_epica',
    categoryName: 'Fantasia Épica',
    moodTags: ['lendario', 'majestoso', 'vasto'],
    instruments: ['Conjunto de Cordas', 'Metais Velados', 'Harpa'],
    description:
      'Atmosfera de reinos imensos e crônicas seculares com progressão ampla e solene.',
    durationSec: 24,
    bpm: 75,
    musicalKey: 'D Menor / Bb Maior',
    energyLevel: 'moderada',
    targetRms: 0.11,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Mixagem segura para narrativa épica.',
    synthPreset: 'fantasia_epica_citadela_dourada',
  },

  // D. Aventura e Jornada
  {
    id: 'aventura_horizontes_abertos',
    title: 'Horizontes Abertos',
    categoryId: 'aventura',
    categoryName: 'Aventura e Jornada',
    moodTags: ['jornada', 'movimento', 'otimista', 'viagem'],
    instruments: ['Alaúde Acústico', 'Cordas Leves', 'Flauta Suave'],
    description:
      'Ritmo harmônico em movimento contínuo ideal para travessias, mares e capítulos de exploração.',
    durationSec: 24,
    bpm: 90,
    musicalKey: 'G Maior',
    energyLevel: 'moderada',
    targetRms: 0.108,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Movimento rítmico suave sem percussão invasiva.',
    synthPreset: 'aventura_horizontes_abertos',
  },
  {
    id: 'aventura_estrada_norte',
    title: 'Estrada do Norte',
    categoryId: 'aventura',
    categoryName: 'Aventura e Jornada',
    moodTags: ['descoberta', 'esperanca', 'campo'],
    instruments: ['Violão Acústico', 'Viola', 'Pad Arejado'],
    description:
      'Dedilhado luminoso com acordes abertos que transmite progresso e descoberta.',
    durationSec: 24,
    bpm: 85,
    musicalKey: 'D Maior',
    energyLevel: 'suave',
    targetRms: 0.105,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Loop limpo, adequado para diálogos em movimento.',
    synthPreset: 'aventura_estrada_norte',
  },

  // E. Romance e Afeto
  {
    id: 'romance_cartas_tarde',
    title: 'Cartas de Fim de Tarde',
    categoryId: 'romance',
    categoryName: 'Romance e Afeto',
    moodTags: ['intimo', 'terno', 'romantico', 'caloroso'],
    instruments: ['Piano Felt Íntimo', 'Violoncelo Solista', 'Cordas Quentes'],
    description:
      'Melodia delicada de piano com sustentação calorosa de violoncelo para cenas de afeto e intimidade.',
    durationSec: 24,
    bpm: 60,
    musicalKey: 'Eb Maior',
    energyLevel: 'muito_suave',
    targetRms: 0.104,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Zero brilho metálico; foco em médios-graves quentes.',
    synthPreset: 'romance_cartas_tarde',
  },
  {
    id: 'romance_valsa_chuva',
    title: 'Valsa Sob a Chuva Fina',
    categoryId: 'romance',
    categoryName: 'Romance e Afeto',
    moodTags: ['doce', 'saudade', 'delicado'],
    instruments: ['Piano Suave', 'Harpa', 'Pad Aveludado'],
    description:
      'Compasso ternário gentil em 3/4 evocando encontros, lembranças e afeto sincero.',
    durationSec: 24,
    bpm: 67.5,
    musicalKey: 'A Maior / F#m',
    energyLevel: 'muito_suave',
    targetRms: 0.103,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Loop contínuo em 3/4 com transição cruzada de 4s.',
    synthPreset: 'romance_valsa_chuva',
  },

  // F. Drama e Emoção
  {
    id: 'drama_ecos_outono',
    title: 'Ecos de Outono',
    categoryId: 'drama',
    categoryName: 'Drama e Emoção',
    moodTags: ['melancolico', 'profundo', 'humano', 'emocional'],
    instruments: ['Violoncelo Expressivo', 'Piano Felt', 'Cordas Graves'],
    description:
      'Tema dramático contido para perdas, dilemas morais e revelações emocionais sem pieguice.',
    durationSec: 24,
    bpm: 55,
    musicalKey: 'C Menor',
    energyLevel: 'suave',
    targetRms: 0.106,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Progressão menor emotiva com dinâmica controlada.',
    synthPreset: 'drama_ecos_outono',
  },
  {
    id: 'drama_cinzas_tempo',
    title: 'Cinzas do Tempo',
    categoryId: 'drama',
    categoryName: 'Drama e Emoção',
    moodTags: ['serio', 'solene', 'conflito'],
    instruments: ['Piano Grave', 'Viola', 'Pad Sombrio'],
    description:
      'Peso dramático equilibrado para passagens intensas de conflito interior e memória.',
    durationSec: 24,
    bpm: 60,
    musicalKey: 'G Menor',
    energyLevel: 'suave',
    targetRms: 0.107,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Preserva total inteligibilidade da voz dramática.',
    synthPreset: 'drama_cinzas_tempo',
  },

  // G. Terror Psicológico
  {
    id: 'terror_psicologico_corredor_frio',
    title: 'Corredor Frio',
    categoryId: 'terror_psicologico',
    categoryName: 'Terror Psicológico',
    moodTags: ['claustrofobico', 'inquietante', 'sombrio', 'psicologico'],
    instruments: ['Cordas Tensas', 'Notas Isoladas de Piano', 'Drone Frio'],
    description:
      'Tensão psicológica gradual baseada em intervalos instáveis e silêncios carregados, sem sustos repentinos.',
    durationSec: 24,
    bpm: 50,
    musicalKey: 'B Menor / Frígio',
    energyLevel: 'suave',
    targetRms: 0.102,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Zero jumpscares; ideal para voz sombria e pausas.',
    synthPreset: 'terror_psicologico_corredor_frio',
  },
  {
    id: 'terror_psicologico_espelho_rachado',
    title: 'Espelho Rachado',
    categoryId: 'terror_psicologico',
    categoryName: 'Terror Psicológico',
    moodTags: ['estranhamento', 'paranoia', 'gotico'],
    instruments: ['Harmônicos de Vidro', 'Sub-Drone', 'Cello Sombrio'],
    description:
      'Atmosfera gótica de paranoia crescente com harmônicos sutis e grave envolvente.',
    durationSec: 24,
    bpm: 52,
    musicalKey: 'F# Menor / Dissonante',
    energyLevel: 'suave',
    targetRms: 0.101,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Sem estridências acima de 4kHz.',
    synthPreset: 'terror_psicologico_espelho_rachado',
  },

  // H. Horror Cósmico
  {
    id: 'horror_cosmico_abismo_estrelar',
    title: 'Abismo Além das Estrelas',
    categoryId: 'horror_cosmico',
    categoryName: 'Horror Cósmico',
    moodTags: ['lovecraftiano', 'abissal', 'ancestral', 'cosmico'],
    instruments: ['Drone Sub-Harmônico', 'Cordas Abissais', 'Eco Mineral'],
    description:
      'Textura profunda de vastidão desconhecida e horror ancestral em frequências baixas seguras.',
    durationSec: 24,
    bpm: 45,
    musicalKey: 'C# Frígio / Microtonal',
    energyLevel: 'suave',
    targetRms: 0.104,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Desenhada especialmente para narrações lovecraftianas.',
    synthPreset: 'horror_cosmico_abismo_estrelar',
  },
  {
    id: 'horror_cosmico_monolito_submerso',
    title: 'Monólito Submerso',
    categoryId: 'horror_cosmico',
    categoryName: 'Horror Cósmico',
    moodTags: ['profundezas', 'desconhecido', 'antigo'],
    instruments: ['Órgão Abissal Velado', 'Sopro Grave', 'Pad Sombrio'],
    description:
      'Ressonância lenta de catedrais submersas e geometria impossível em tom contido.',
    durationSec: 24,
    bpm: 48,
    musicalKey: 'D# Frígio',
    energyLevel: 'suave',
    targetRms: 0.103,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Sub-grave filtrado abaixo de 65Hz na mixagem.',
    synthPreset: 'horror_cosmico_monolito_submerso',
  },

  // I. Suspense e Investigação
  {
    id: 'suspense_noite_chuvosa',
    title: 'Noite de Investigação',
    categoryId: 'suspense',
    categoryName: 'Suspense e Investigação',
    moodTags: ['misterio', 'investigacao', 'noir', 'tenso'],
    instruments: ['Pizzicato Sutil', 'Piano Noir', 'Pad Noturno'],
    description:
      'Pulso investigativo constante e discreto, ideal para mistérios policiais e tramas de espionagem.',
    durationSec: 24,
    bpm: 75,
    musicalKey: 'E Menor',
    energyLevel: 'moderada',
    targetRms: 0.106,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Pulso limpo em E Menor sem interferência vocal.',
    synthPreset: 'suspense_noite_chuvosa',
  },
  {
    id: 'suspense_arquivo_oculto',
    title: 'Arquivo Oculto',
    categoryId: 'suspense',
    categoryName: 'Suspense e Investigação',
    moodTags: ['vigilia', 'segredo', 'tensao_controlada'],
    instruments: ['Baixo Abafado', 'Piano Mínimo', 'Cordas Curtas'],
    description:
      'Clima de pesquisa secreta e descoberta de pistas com dinâmica extremamente estável.',
    durationSec: 24,
    bpm: 70,
    musicalKey: 'A Menor',
    energyLevel: 'suave',
    targetRms: 0.104,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Zero ruído excessivo; ducking altamente responsivo.',
    synthPreset: 'suspense_arquivo_oculto',
  },

  // J. Histórico / Documental
  {
    id: 'historico_documental_cronicas_tempo',
    title: 'Crônicas do Tempo',
    categoryId: 'historico_documental',
    categoryName: 'Histórico / Documental',
    moodTags: ['historico', 'nobre', 'documental', 'equilibrado'],
    instruments: ['Câmara Clássica', 'Violoncelo', 'Cravo Velado'],
    description:
      'Elegância documental clássica que valoriza relatos históricos, biografias e ensaios analíticos.',
    durationSec: 24,
    bpm: 65,
    musicalKey: 'D Menor / F Maior',
    energyLevel: 'suave',
    targetRms: 0.105,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Tom clássico sob medida para narração informativa.',
    synthPreset: 'historico_documental_cronicas_tempo',
  },
  {
    id: 'historico_documental_atlas_antigo',
    title: 'Atlas dos Séculos',
    categoryId: 'historico_documental',
    categoryName: 'Histórico / Documental',
    moodTags: ['sabedoria', 'memorial', 'sobrio'],
    instruments: ['Alaúde Renascentista', 'Viola da Gamba', 'Pad Quente'],
    description:
      'Textura sóbria inspirada em música de câmara antiga para reconstituições históricas.',
    durationSec: 24,
    bpm: 60,
    musicalKey: 'G Dórico',
    energyLevel: 'muito_suave',
    targetRms: 0.104,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Loop limpo, baixo cansaço auditivo.',
    synthPreset: 'historico_documental_atlas_antigo',
  },

  // K. Contemplativo / Filosófico
  {
    id: 'contemplativo_luz_silencio',
    title: 'Luz no Silêncio',
    categoryId: 'contemplativo',
    categoryName: 'Contemplativo / Filosófico',
    moodTags: ['reflexivo', 'poetico', 'zen', 'sereno'],
    instruments: ['Piano Minimalista', 'Pad Espacial Quente', 'Sino Suave'],
    description:
      'Espaçamento generoso entre notas, convidando à introspecção em poesia, filosofia e passagens líricas.',
    durationSec: 24,
    bpm: 55,
    musicalKey: 'F Lydian',
    energyLevel: 'muito_suave',
    targetRms: 0.1,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Mínima densidade espectral; deixa 100% da voz livre.',
    synthPreset: 'contemplativo_luz_silencio',
  },
  {
    id: 'contemplativo_jardim_interior',
    title: 'Jardim Interior',
    categoryId: 'contemplativo',
    categoryName: 'Contemplativo / Filosófico',
    moodTags: ['meditativo', 'suave', 'luminoso'],
    instruments: ['Harpa Suave', 'Cordas Abertas', 'Pad Orgânico'],
    description:
      'Harmonias suspensas de longa duração para textos filosóficos e encerramentos serenos.',
    durationSec: 24,
    bpm: 50,
    musicalKey: 'C Maior9',
    energyLevel: 'muito_suave',
    targetRms: 0.098,
    origin: 'Composição Original Voz de Epona (Síntese Harmônica Local)',
    license: 'CC0 1.0 / Uso Livre Integrado',
    composerCredit: 'Epona Sound Lab',
    verificationNote: 'Ultra-discreta para leitura pausada.',
    synthPreset: 'contemplativo_jardim_interior',
  },

  // L. Música Druídica (Referência Externa + Importação Local Autorizada)
  {
    id: DRUIDIC_TRACK_ID,
    title: 'Música Druídica (Referência tk-74lmkacs)',
    categoryId: 'musica_druidica',
    categoryName: 'Música Druídica',
    moodTags: ['druidico', 'ancestral', 'celta', 'bosque', 'ritual'],
    instruments: ['Arquivo de Áudio Local Autorizado'],
    description:
      'Faixa principal da categoria Música Druídica, referenciada em https://www.youtube.com/watch?v=tk-74lmkacs. Por conformidade com direitos autorais, não é baixada automaticamente do YouTube: importe seu próprio arquivo licenciado ou de uso autorizado.',
    durationSec: 0,
    bpm: 64,
    musicalKey: 'Modal Celta',
    energyLevel: 'suave',
    targetRms: 0.105,
    origin: `Referência externa do usuário (${DRUIDIC_REFERENCE_URL})`,
    license: 'Arquivo local fornecido e confirmado pelo usuário',
    composerCredit: 'Referência indicada pelo usuário',
    verificationNote:
      'Requer importação de áudio local autorizado; ao preencher narrações mais longas, entra em loop contínuo e termina exatamente com a voz.',
    synthPreset: 'custom_user_import',
    requiresUserImport: true,
    isImported: false,
    referenceUrl: DRUIDIC_REFERENCE_URL,
  },
];

export interface CustomTrackImportMetadata {
  trackId: string;
  originalFilename: string;
  durationSec: number;
  sizeBytes: number;
  importedAt: string;
  rightsConfirmed: boolean;
  referenceUrl: string;
}

export function getSoundtracksDir(): string {
  const dir = path.resolve(process.cwd(), 'data', 'soundtracks');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getCustomSoundtracksDir(): string {
  const dir = path.resolve(getSoundtracksDir(), 'custom');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveConfinedCustomFile(trackId: string, suffix: string): string {
  const baseDir = getCustomSoundtracksDir();
  const safeTrackId = path.basename(trackId).replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeTrackId || safeTrackId !== trackId) {
    throw new Error(`Identificador de faixa personalizado inválido: ${trackId}`);
  }
  const resolved = path.resolve(baseDir, `${safeTrackId}${suffix}`);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Caminho inválido fora do diretório de trilhas personalizadas.');
  }
  return resolved;
}

export function getCustomTrackPaths(trackId: string): {
  wavPath: string;
  loopWavPath: string;
  metaPath: string;
} {
  return {
    wavPath: resolveConfinedCustomFile(trackId, '.wav'),
    loopWavPath: resolveConfinedCustomFile(trackId, '.loop.wav'),
    metaPath: resolveConfinedCustomFile(trackId, '.json'),
  };
}

export function getCustomTrackImportStatus(trackId: string): {
  imported: boolean;
  metadata: CustomTrackImportMetadata | null;
  wavPath: string;
  loopWavPath: string;
  metaPath: string;
} {
  const { wavPath, loopWavPath, metaPath } = getCustomTrackPaths(trackId);
  if (!fs.existsSync(wavPath) || !fs.existsSync(metaPath)) {
    return { imported: false, metadata: null, wavPath, loopWavPath, metaPath };
  }
  try {
    const stat = fs.statSync(wavPath);
    if (!stat.isFile() || stat.size <= 4096) {
      return { imported: false, metadata: null, wavPath, loopWavPath, metaPath };
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as CustomTrackImportMetadata;
    if (!meta || meta.rightsConfirmed !== true || !Number.isFinite(meta.durationSec) || meta.durationSec < 0.5) {
      return { imported: false, metadata: null, wavPath, loopWavPath, metaPath };
    }
    return { imported: true, metadata: meta, wavPath, loopWavPath, metaPath };
  } catch {
    return { imported: false, metadata: null, wavPath, loopWavPath, metaPath };
  }
}

export function saveCustomTrackMetadata(meta: CustomTrackImportMetadata): void {
  const { metaPath } = getCustomTrackPaths(meta.trackId);
  const tmpPath = `${metaPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(meta, null, 2), 'utf8');
  fs.renameSync(tmpPath, metaPath);
}

export function deleteCustomTrackFiles(trackId: string): void {
  const { wavPath, loopWavPath, metaPath } = getCustomTrackPaths(trackId);
  for (const p of [wavPath, loopWavPath, metaPath]) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // ignore cleanup error
    }
  }
}

export function getTrackWavPath(trackId: string): string {
  const spec = SOUNDTRACK_TRACKS.find((t) => t.id === trackId);
  if (spec?.requiresUserImport) {
    return getCustomTrackPaths(spec.id).wavPath;
  }
  return path.join(getSoundtracksDir(), `${trackId}.wav`);
}

export function enrichTrackSpec(track: SoundtrackTrackSpec): SoundtrackTrackSpec {
  if (!track.requiresUserImport) {
    return track;
  }
  const status = getCustomTrackImportStatus(track.id);
  if (!status.imported || !status.metadata) {
    return {
      ...track,
      isImported: false,
      importedFilename: null,
      importedDurationSec: null,
      importedAt: null,
      importedSizeBytes: null,
    };
  }
  return {
    ...track,
    isImported: true,
    durationSec: Number(status.metadata.durationSec.toFixed(2)),
    importedFilename: status.metadata.originalFilename,
    importedDurationSec: Number(status.metadata.durationSec.toFixed(2)),
    importedAt: status.metadata.importedAt,
    importedSizeBytes: status.metadata.sizeBytes,
  };
}

export function getLibraryTracksWithStatus(): SoundtrackTrackSpec[] {
  return SOUNDTRACK_TRACKS.map(enrichTrackSpec);
}

export function getSoundtrackCategory(categoryId: string): SoundtrackCategorySpec {
  return (
    SOUNDTRACK_CATEGORIES.find((c) => c.id === categoryId) ??
    SOUNDTRACK_CATEGORIES[0]
  );
}

export function getSoundtrackTrack(trackId: string): SoundtrackTrackSpec {
  const raw =
    SOUNDTRACK_TRACKS.find((t) => t.id === trackId) ??
    SOUNDTRACK_TRACKS.find((t) => t.id === DEFAULT_UNIVERSAL_TRACK_ID) ??
    SOUNDTRACK_TRACKS[0];
  return enrichTrackSpec(raw);
}

export function getTracksByCategory(categoryId: SoundtrackCategoryId): SoundtrackTrackSpec[] {
  return SOUNDTRACK_TRACKS.filter((t) => t.categoryId === categoryId).map(enrichTrackSpec);
}

export function getSoundtrackCacheStatus(): {
  totalTracks: number;
  cachedTracks: number;
  builtInTotalTracks: number;
  builtInCachedTracks: number;
  allCached: boolean;
  tracks: Array<{ id: string; cached: boolean; sizeBytes: number; requiresUserImport?: boolean }>;
} {
  const tracks = SOUNDTRACK_TRACKS.map((t) => {
    if (t.requiresUserImport) {
      const custom = getCustomTrackImportStatus(t.id);
      const sizeBytes = custom.imported && fs.existsSync(custom.wavPath) ? fs.statSync(custom.wavPath).size : 0;
      return {
        id: t.id,
        cached: custom.imported,
        sizeBytes,
        requiresUserImport: true,
      };
    }
    const filePath = getTrackWavPath(t.id);
    const exists = fs.existsSync(filePath);
    const sizeBytes = exists ? fs.statSync(filePath).size : 0;
    return {
      id: t.id,
      cached: exists && sizeBytes > 4096,
      sizeBytes,
      requiresUserImport: false,
    };
  });
  const cachedTracks = tracks.filter((t) => t.cached).length;
  const builtIns = tracks.filter((t) => !t.requiresUserImport);
  const builtInCachedTracks = builtIns.filter((t) => t.cached).length;
  return {
    totalTracks: tracks.length,
    cachedTracks,
    builtInTotalTracks: builtIns.length,
    builtInCachedTracks,
    allCached: builtInCachedTracks === builtIns.length,
    tracks,
  };
}
