import type { ProjectContext, SpillResult } from '../types.js';
import type { MemoryEngine } from '../memory/engine.js';
import type { MemoryLiteDB } from '../storage/database.js';
import { estimateTokens, sliceToTokenBudget } from '../utils/tokenizer.js';
import { redactSecrets } from '../utils/redactor.js';

const SIGNAL_LINE_REGEX =
  /\b(error|exception|failed|fatal|warn|warning|todo|fixme|deprecated|passed|failing|total|summary)\b/i;

export class OutputSpillGuard {
  constructor(
    private readonly memory: MemoryEngine,
    private readonly db: MemoryLiteDB,
    private readonly defaultMaxTokens: number,
    private readonly redactEnabled: boolean
  ) {}

  async guard(params: {
    qualifiedToolName: string;
    serverId: string;
    rawOutput: string;
    project: ProjectContext;
    maxOutputTokens?: number;
    isError?: boolean;
  }): Promise<SpillResult> {
    const rawBudget =
      typeof params.maxOutputTokens === 'number' && Number.isFinite(params.maxOutputTokens)
        ? params.maxOutputTokens
        : this.defaultMaxTokens;
    const budget = Math.max(150, Math.min(rawBudget, 16000));
    const cleaned = this.redactEnabled ? redactSecrets(params.rawOutput).text : params.rawOutput;
    const originalTokens = estimateTokens(cleaned);

    if (originalTokens <= budget) {
      return {
        spilled: false,
        text: cleaned,
        originalTokens,
        returnedTokens: originalTokens,
        savedTokens: 0,
      };
    }

    const saved = await this.memory.remember({
      kind: 'artifact',
      scope: 'project',
      projectId: params.project.projectId,
      branch: params.project.branch,
      title: `Output artifact from ${params.qualifiedToolName}${params.isError ? ' (error)' : ''}`,
      content: cleaned,
      source: 'proxy_spill',
      sourceTool: params.qualifiedToolName,
      tags: ['artifact', params.serverId, params.qualifiedToolName],
      importance: params.isError ? 0.72 : 0.45,
      validUntil: '+14d',
      skipDedup: true,
    });

    const preview = buildStructuredPreview(
      cleaned,
      saved.memory.id,
      params.qualifiedToolName,
      originalTokens,
      budget
    );
    const returnedTokens = estimateTokens(preview);
    const savedTokens = Math.max(0, originalTokens - returnedTokens);

    this.db.recordTelemetry({
      eventType: 'output_spill_saved',
      projectId: params.project.projectId,
      serverId: params.serverId,
      toolName: params.qualifiedToolName,
      tokensSaved: savedTokens,
      tokensUsed: returnedTokens,
      metadata: {
        memoryId: saved.memory.id,
        originalTokens,
      },
    });

    return {
      spilled: true,
      text: preview,
      memoryId: saved.memory.id,
      originalTokens,
      returnedTokens,
      savedTokens,
    };
  }
}

function buildStructuredPreview(
  text: string,
  memoryId: string,
  toolName: string,
  originalTokens: number,
  budgetTokens: number
): string {
  const lines = text.split(/\r?\n/);
  // Reserve ~110 tokens for structural headers and recall instructions
  const bodyBudget = Math.max(120, budgetTokens - 110);
  const headBudget = Math.floor(bodyBudget * 0.48);
  const tailBudget = Math.floor(bodyBudget * 0.24);
  const signalBudget = Math.floor(bodyBudget * 0.28);

  const head = sliceToTokenBudget(text, headBudget).trimEnd();
  const reversed = Array.from(text).reverse().join('');
  const tail = Array.from(sliceToTokenBudget(reversed, tailBudget)).reverse().join('').trimStart();

  const signalLines: string[] = [];
  let signalTokens = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (SIGNAL_LINE_REGEX.test(line) && line.trim().length > 0) {
      const formatted = `L${i + 1}: ${sliceToTokenBudget(line.trim(), 40)}`;
      const cost = estimateTokens(formatted);
      if (signalTokens + cost > signalBudget) break;
      signalLines.push(formatted);
      signalTokens += cost;
      if (signalLines.length >= 6) break;
    }
  }

  const sections: string[] = [
    `[MemoryLite Output Shield] Large output from \`${toolName}\` (~${originalTokens} tokens, ${lines.length} lines) was saved to local memory as \`${memoryId}\` to protect your context window.`,
    '',
    '### Head Preview',
    head,
  ];

  if (signalLines.length > 0) {
    sections.push('', '### Extracted High-Signal Lines', ...signalLines);
  }

  if (tail && tail !== head) {
    sections.push('', '### Tail Preview', tail);
  }

  sections.push(
    '',
    '### How to Inspect Further',
    `- Search inside this output: \`ml_recall(ids=["${memoryId}"], mode="full", excerpt_query="<keyword>")\``,
    '- Or fetch a larger slice with `max_tokens`.'
  );

  const assembled = sections.join('\n');
  if (estimateTokens(assembled) <= budgetTokens) {
    return assembled;
  }
  // Hard budget clamp for minimal budgets (e.g. 150 tokens): keep header + recall pointer strictly within budget
  const compactNotice = `[MemoryLite Output Shield] Saved ~${originalTokens} tokens (${lines.length} lines) from \`${toolName}\` as \`${memoryId}\`. Use ml_recall(ids=["${memoryId}"], mode="full", excerpt_query="<kw>").`;
  const remaining = budgetTokens - estimateTokens(compactNotice) - 8;
  if (remaining <= 16) {
    return sliceToTokenBudget(compactNotice, budgetTokens);
  }
  const snippet = sliceToTokenBudget(head || text, remaining).trimEnd();
  return `${compactNotice}\n\n${snippet}`;
}
