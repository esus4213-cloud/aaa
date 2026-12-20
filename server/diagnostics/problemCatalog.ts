import crypto from 'node:crypto';
import type {
  DiagnosticIssueRecord,
  FfmpegDiagnosticSnapshot,
  JobRecord,
  MemoryTelemetrySnapshot,
  ProblemCategory,
  RecoveredProjectRecord,
  RecoveryAuditReport,
} from '../types.ts';

function makeIssue(
  category: ProblemCategory,
  severity: DiagnosticIssueRecord['severity'],
  title: string,
  likelyCause: string,
  affectedFiles: string[],
  consequences: string,
  correctiveAction: string,
  recoverable: boolean
): DiagnosticIssueRecord {
  const hash = crypto
    .createHash('sha1')
    .update(`${category}|${title}|${affectedFiles.slice(0, 3).join(',')}`)
    .digest('hex')
    .slice(0, 10);
  return {
    id: `diag_${category}_${hash}`,
    category,
    severity,
    title,
    likelyCause,
    affectedFiles: affectedFiles.slice(0, 20),
    consequences,
    correctiveAction,
    recoverable,
    detectedAt: new Date().toISOString(),
  };
}

export interface CollectDiagnosticsInput {
  memory: MemoryTelemetrySnapshot;
  freeDiskBytes: number;
  ffmpeg: FfmpegDiagnosticSnapshot;
  piperAvailable: boolean;
  piperReason?: string | null;
  jobs?: JobRecord[];
  recoveredProjects?: RecoveredProjectRecord[];
  audit?: RecoveryAuditReport | null;
}

/**
 * Builds a structured catalog of actionable diagnostic records across
 * RAM, disk, FFmpeg, Piper, fragments, duplicates, permissions, interruptions,
 * conversions, assembly, and compatibility issues.
 */
export function collectStructuredDiagnostics(
  input: CollectDiagnosticsInput
): DiagnosticIssueRecord[] {
  const issues: DiagnosticIssueRecord[] = [];
  const { memory, freeDiskBytes, ffmpeg, piperAvailable } = input;

  // 1. RAM shortage
  if (memory.pressure === 'critical') {
    issues.push(
      makeIssue(
        'ram_shortage',
        'critical',
        'Memória RAM livre em nível crítico',
        `Apenas ${Math.round(memory.freeRamBytes / (1024 * 1024))} MB livres no sistema (${memory.usedRamPercent}% em uso).`,
        [],
        'Risco de lentidão severa ou encerramento inesperado pelo sistema operacional durante conversões grandes.',
        'Feche aplicativos pesados, mantenha o modo econômico ativo (lotes reduzidos) e retome o processamento em streaming.',
        true
      )
    );
  } else if (memory.pressure === 'elevated') {
    issues.push(
      makeIssue(
        'ram_shortage',
        'warn',
        'Pressão moderada de memória RAM',
        `${Math.round(memory.freeRamBytes / (1024 * 1024))} MB livres (${memory.usedRamPercent}% em uso).`,
        [],
        'O aplicativo reduziu automaticamente o tamanho dos lotes para proteger a estabilidade.',
        'Você pode continuar normalmente; fechar abas e programas extras acelerará a montagem.',
        true
      )
    );
  }

  // 2. Disk shortage
  const freeMb = freeDiskBytes / (1024 * 1024);
  if (freeDiskBytes > 0 && freeMb < 256) {
    issues.push(
      makeIssue(
        'disk_shortage',
        'critical',
        'Espaço em disco insuficiente',
        `Apenas ${Math.round(freeMb)} MB disponíveis no volume de armazenamento atual.`,
        [],
        'Não é seguro copiar fragmentos ou gerar novos arquivos MP3/WAV temporários.',
        'Libere espaço no disco ou configure uma pasta externa em Configurações. Na recuperação, o modo por referência preserva seus arquivos sem duplicá-los.',
        true
      )
    );
  } else if (freeDiskBytes > 0 && freeMb < 1024) {
    issues.push(
      makeIssue(
        'disk_shortage',
        'warn',
        'Espaço em disco limitado',
        `Cerca de ${Math.round(freeMb)} MB livres no volume ativo.`,
        [],
        'Audiolivros longos podem exigir limpeza de temporários ou armazenamento externo.',
        'Use montagem progressiva e prefira organizar projetos por referência em vez de copiar todos os fragmentos.',
        true
      )
    );
  }

  // 3 & 4. FFmpeg missing / incompatible
  if (!ffmpeg.found) {
    issues.push(
      makeIssue(
        'ffmpeg_missing',
        'critical',
        'Executável FFmpeg não localizado',
        ffmpeg.lastError ||
          'Nenhum binário FFmpeg funcional foi encontrado nas prioridades configuradas, variável FFMPEG_PATH, pasta empacotada ou PATH do sistema.',
        ffmpeg.configuredPath ? [ffmpeg.configuredPath] : [],
        'A narração WAV e a análise básica continuam funcionando, mas a conversão/montagem MP3 fica pausada em "aguardando montagem".',
        'Instale o FFmpeg ou informe o caminho do executável em Diagnóstico & Histórico. Depois clique em Revalidar para retomar automaticamente.',
        true
      )
    );
  } else if (!ffmpeg.compatible || ffmpeg.verificationStatus === 'incompatible') {
    issues.push(
      makeIssue(
        'ffmpeg_incompatible',
        'critical',
        'FFmpeg incompatível ou corrompido',
        ffmpeg.lastError || 'O binário encontrado falhou na verificação de arquitetura/execução.',
        ffmpeg.executablePath ? [ffmpeg.executablePath] : [],
        'Conversões e montagem final podem falhar até que um executável compatível seja selecionado.',
        'Substitua o executável por uma compilação oficial compatível com o sistema operacional e execute uma nova verificação.',
        true
      )
    );
  }

  // 5. Piper unavailable
  if (!piperAvailable) {
    issues.push(
      makeIssue(
        'piper_unavailable',
        'warn',
        'Motor local Piper indisponível',
        input.piperReason ||
          'Executável ou modelo de voz Piper não encontrado neste ambiente.',
        [],
        'A recuperação e montagem de fragmentos já existentes funcionam normalmente, mas gerar trechos faltantes localmente exige o Piper ou outro provedor configurado.',
        'Instale/verifique o motor Piper em Vozes e Motor ou selecione um provedor alternativo antes de continuar a narração.',
        true
      )
    );
  }

  // 6, 7, 8, 14 from active recovery audit
  if (input.audit) {
    const a = input.audit;
    if (a.corruptCount > 0 || a.incompleteCount > 0) {
      issues.push(
        makeIssue(
          'corrupt_fragment',
          'critical',
          `${a.corruptCount + a.incompleteCount} fragmento(s) corrompido(s) ou incompleto(s)`,
          'Foram encontrados arquivos vazios, truncados, com cabeçalho inválido ou gravação parcial.',
          a.corruptDetails.map((c) => c.filename),
          'Esses arquivos foram isolados logicamente para não comprometer o audiolivro final. Nenhum original foi apagado.',
          'Anexe o documento original para re-narrar apenas esses trechos ou gere o audiolivro apenas com os fragmentos válidos.',
          true
        )
      );
    }
    if (a.missingCount > 0) {
      issues.push(
        makeIssue(
          'missing_fragment',
          'warn',
          `${a.missingCount} fragmento(s) ausente(s) na sequência`,
          'Há lacunas na numeração esperada entre o primeiro e o último fragmento identificado.',
          a.missingNumbers.slice(0, 15).map((n) => `#${String(n).padStart(6, '0')}`),
          'Os fragmentos válidos após a lacuna permanecem preservados e não serão re-narrados.',
          'Anexe o documento original para preencher somente os trechos ausentes ou monte o audiolivro parcial com os arquivos disponíveis.',
          true
        )
      );
    }
    if (a.duplicateCount > 0) {
      issues.push(
        makeIssue(
          'duplicate_file',
          'info',
          `${a.duplicateCount} arquivo(s) duplicado(s) identificado(s)`,
          'Foram encontrados múltiplos arquivos com mesmo hash SHA-256 ou mesma posição numérica.',
          a.duplicateGroups.flatMap((g) => g.filenames).slice(0, 15),
          'Apenas a melhor cópia íntegra é incluída na montagem. Nenhuma cópia é removida automaticamente.',
          'Revise o agrupamento de duplicados e mantenha ou remova cópias extras manualmente quando desejar.',
          true
        )
      );
    }
    if (a.mixedFormats || a.mixedAudioParams) {
      issues.push(
        makeIssue(
          'compatibility_issue',
          'info',
          'Formatos ou parâmetros de áudio variados detectados',
          a.mixedFormats
            ? `A pasta contém formatos mistos (${Object.keys(a.formatsDetected).join(', ')}).`
            : 'Os fragmentos possuem taxa de amostragem ou número de canais diferentes.',
          [],
          'A concatenação direta sem ajuste causaria falhas de reprodução; a montagem aplicará normalização controlada automaticamente.',
          'Certifique-se de que o FFmpeg está disponível para realizar a normalização progressiva com segurança.',
          true
        )
      );
    }
  }

  // Jobs-level diagnostics (paused_ffmpeg, errors, write/permission/conversion/interruption)
  for (const job of input.jobs ?? []) {
    const errMsg = `${job.errorCode || ''} ${job.errorMessage || ''}`.trim();
    if (job.status === 'paused_ffmpeg') {
      issues.push(
        makeIssue(
          'ffmpeg_missing',
          'warn',
          `Produção aguardando FFmpeg: ${job.bookTitle || job.id}`,
          job.errorMessage || 'Os fragmentos WAV estão prontos, mas a montagem MP3 pausou sem FFmpeg.',
          [job.id],
          'Nenhum progresso foi perdido; todos os segmentos já gravados permanecem íntegros.',
          'Restaure o FFmpeg em Diagnóstico & Histórico para retomar diretamente a montagem.',
          true
        )
      );
    } else if (/EACCES|EPERM|permiss/i.test(errMsg)) {
      issues.push(
        makeIssue(
          'permission_loss',
          'critical',
          `Falha de permissão de arquivo: ${job.bookTitle || job.id}`,
          job.errorMessage || 'Sem permissão de leitura ou gravação na pasta de destino.',
          [job.id],
          'Novos checkpoints ou áudios não podem ser gravados enquanto a permissão estiver bloqueada.',
          'Verifique as permissões da pasta ou selecione outro diretório autorizado.',
          true
        )
      );
    } else if (/ENOSPC|DISK_SPACE_LOW/i.test(errMsg)) {
      issues.push(
        makeIssue(
          'disk_shortage',
          'critical',
          `Produção pausada por falta de espaço: ${job.bookTitle || job.id}`,
          job.errorMessage || 'Espaço insuficiente para gravar o próximo lote.',
          [job.id],
          'O progresso até o último checkpoint está preservado.',
          'Libere espaço ou mude o armazenamento externo e retome.',
          true
        )
      );
    } else if (/EIO|EROFS|WRITE/i.test(errMsg)) {
      issues.push(
        makeIssue(
          'write_failure',
          'critical',
          `Falha de gravação em disco: ${job.bookTitle || job.id}`,
          job.errorMessage || 'Erro ao gravar segmento ou arquivo temporário.',
          [job.id],
          'O último segmento não foi marcado como concluído até ser gravado corretamente.',
          'Confira a integridade do disco/unidade externa e tente retomar.',
          true
        )
      );
    } else if (job.status === 'paused_error' && /assembl|montagem|concat/i.test(errMsg)) {
      issues.push(
        makeIssue(
          'assembly_failure',
          'critical',
          `Falha na montagem final: ${job.bookTitle || job.id}`,
          job.errorMessage || 'Erro ao unir os fragmentos em um único audiolivro.',
          [job.id],
          'Os fragmentos individuais continuam salvos e reutilizáveis.',
          'Execute verificação de integridade ou abra a página Recuperar Produção para remontar.',
          true
        )
      );
    } else if (job.status === 'paused_error' && /convert|transcod|codec|mp3/i.test(errMsg)) {
      issues.push(
        makeIssue(
          'conversion_error',
          'critical',
          `Erro de conversão de áudio: ${job.bookTitle || job.id}`,
          job.errorMessage || 'Falha ao converter fragmentos para o formato final.',
          [job.id],
          'Os áudios originais permanecem preservados.',
          'Verifique a compatibilidade do FFmpeg e remonte o audiolivro.',
          true
        )
      );
    } else if (/interromp|browser|navegador|abandoned/i.test(errMsg)) {
      issues.push(
        makeIssue(
          'browser_interruption',
          'warn',
          `Produção interrompida: ${job.bookTitle || job.id}`,
          job.errorMessage || 'A sessão do navegador ou processo foi interrompida antes do término.',
          [job.id],
          'Todos os fragmentos gravados até o último checkpoint continuam salvos.',
          'Clique em Retomar na Biblioteca ou valide os fragmentos em Recuperar Produção.',
          true
        )
      );
    }
  }

  for (const proj of input.recoveredProjects ?? []) {
    if (proj.status === 'waiting_assembly') {
      issues.push(
        makeIssue(
          'ffmpeg_missing',
          'warn',
          `Projeto recuperado aguardando montagem: ${proj.title}`,
          proj.lastErrorMessage || 'Fragmentos validados; aguardando FFmpeg para concluir a montagem final.',
          [proj.sourceRootPath],
          'Os fragmentos já foram auditados e não precisam ser re-narrados.',
          'Restaure o FFmpeg e clique em Montar Audiolivro na página Recuperar Produção.',
          true
        )
      );
    } else if (proj.status === 'error' && proj.lastErrorMessage) {
      issues.push(
        makeIssue(
          'assembly_failure',
          'critical',
          `Erro no projeto recuperado: ${proj.title}`,
          proj.lastErrorMessage,
          [proj.sourceRootPath],
          'Os fragmentos originais permanecem intactos.',
          'Verifique os detalhes na página Recuperar Produção e tente novamente.',
          true
        )
      );
    }
  }

  return issues;
}
