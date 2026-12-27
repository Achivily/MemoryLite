import type { MemoryIndexCard, ProjectContext, ProxyConfig } from '../types.js';
import type { MemoryEngine } from '../memory/engine.js';
import type { MemoryLiteDB } from '../storage/database.js';
import { redactSecrets, redactUnknown } from '../utils/redactor.js';
import { deriveSummary } from '../utils/text.js';

export class AutoMemoryMiddleware {
  constructor(
    private readonly memory: MemoryEngine,
    private readonly db: MemoryLiteDB,
    private readonly config: ProxyConfig,
    private readonly redactEnabled = true
  ) {}

  /**
   * Passively capture high-signal tool invocations.
   * Always redacts BEFORE truncating so truncated PEM blocks or secrets never leak.
   */
  async captureToolCall(params: {
    qualifiedToolName: string;
    serverId: string;
    args: Record<string, unknown>;
    outputText: string;
    isError: boolean;
    spilledMemoryId?: string;
    project: ProjectContext;
  }): Promise<string | null> {
    if (!this.config.autoCapture) return null;

    const redactedOutput = this.redactEnabled
      ? redactSecrets(params.outputText).text
      : params.outputText;
    const trimmed = redactedOutput.trim();
    if (!params.isError && trimmed.length < 32) {
      return null;
    }

    const safeArgs = this.redactEnabled
      ? (redactUnknown(params.args) as Record<string, unknown>)
      : params.args;
    const argsStr = JSON.stringify(safeArgs);
    const shortArgs = argsStr.length > 260 ? `${argsStr.slice(0, 257)}...` : argsStr;
    const outputSnippet = deriveSummary(trimmed, 360);

    const kind = params.isError ? 'gotcha' : 'observation';
    const title = params.isError
      ? `Tool error in ${params.qualifiedToolName}`
      : `Used ${params.qualifiedToolName}`;

    const lines = [
      `Tool: \`${params.qualifiedToolName}\` (server: ${params.serverId})`,
      `Args: ${shortArgs}`,
      params.isError ? `Error: ${outputSnippet}` : `Result: ${outputSnippet}`,
    ];
    if (params.spilledMemoryId) {
      lines.push(`Full Artifact: \`${params.spilledMemoryId}\``);
    }

    const res = await this.memory.remember({
      kind,
      scope: 'project',
      projectId: params.project.projectId,
      branch: params.project.branch,
      title,
      content: lines.join('\n'),
      source: 'auto_capture',
      sourceTool: params.qualifiedToolName,
      tags: ['auto-captured', params.serverId, params.isError ? 'tool-error' : 'tool-result'],
      importance: params.isError ? 0.82 : 0.52,
    });

    if (res.action === 'created') {
      this.db.recordTelemetry({
        eventType: 'auto_capture',
        projectId: params.project.projectId,
        serverId: params.serverId,
        toolName: params.qualifiedToolName,
      });
    }

    return res.memory.id;
  }

  async getJitHints(params: {
    query: string;
    project: ProjectContext;
    limit?: number;
    maxTokens?: number;
  }): Promise<MemoryIndexCard[]> {
    if (!this.config.autoRecall || !params.query.trim()) {
      return [];
    }

    const recalled = await this.memory.recall({
      query: params.query,
      mode: 'index',
      projectId: params.project.projectId,
      branch: params.project.branch,
      kinds: ['gotcha', 'decision', 'preference', 'procedure', 'fact', 'task', 'checkpoint'],
      limit: params.limit ?? 3,
      maxTokens: params.maxTokens ?? this.config.autoRecallMaxTokens,
    });

    return (recalled.items as MemoryIndexCard[]).filter((item) => item.score >= 0.4);
  }
}
