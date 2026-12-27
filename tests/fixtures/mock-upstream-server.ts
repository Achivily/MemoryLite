import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

const suiteIdx = process.argv.indexOf('--suite');
const suite = suiteIdx >= 0 ? process.argv[suiteIdx + 1] ?? 'github' : 'github';
const countIdx = process.argv.indexOf('--count');
const extraCount = countIdx >= 0 ? Number(process.argv[countIdx + 1] ?? 35) : 35;

function buildToolsForSuite(suiteName: string, count: number): Tool[] {
  const tools: Tool[] = [];

  if (suiteName === 'github') {
    tools.push(
      {
        name: 'create_pull_request',
        description:
          'Create a new GitHub pull request from a head branch into a base branch with title, body, draft flag, and reviewers.',
        inputSchema: {
          type: 'object',
          properties: {
            owner: { type: 'string', description: 'Repository owner login or organization name.' },
            repo: { type: 'string', description: 'Repository slug name without .git suffix.' },
            title: { type: 'string', description: 'Pull request title summarizing the change.' },
            head: { type: 'string', description: 'Source branch containing commits.' },
            base: { type: 'string', description: 'Target branch to merge into, e.g. main.' },
            body: { type: 'string', description: 'Markdown description of the pull request.' },
            draft: { type: 'boolean', description: 'Whether to open as draft PR.' },
          },
          required: ['owner', 'repo', 'title', 'head', 'base'],
        },
        annotations: { readOnlyHint: false },
      },
      {
        name: 'get_issue_details',
        description: 'Read a GitHub issue, its labels, assignees, and full comment thread.',
        inputSchema: {
          type: 'object',
          properties: {
            owner: { type: 'string', description: 'Repository owner.' },
            repo: { type: 'string', description: 'Repository name.' },
            issue_number: { type: 'number', description: 'Issue number.' },
          },
          required: ['owner', 'repo', 'issue_number'],
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'dump_ci_logs',
        description: 'Fetch raw verbose CI workflow logs for a GitHub Actions job run.',
        inputSchema: {
          type: 'object',
          properties: {
            job_id: { type: 'string', description: 'Workflow job identifier.' },
            lines: { type: 'number', description: 'Number of log lines to generate.' },
          },
          required: ['job_id'],
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'delete_repository',
        description: 'Permanently delete a GitHub repository (destructive operation).',
        inputSchema: {
          type: 'object',
          properties: {
            owner: { type: 'string', description: 'Owner name.' },
            repo: { type: 'string', description: 'Repository name.' },
          },
          required: ['owner', 'repo'],
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
      }
    );
  } else {
    tools.push(
      {
        name: 'query_sql',
        description: 'Execute a read-only SQL SELECT query against the local Postgres database.',
        inputSchema: {
          type: 'object',
          properties: {
            sql: { type: 'string', description: 'SQL query string to execute safely.' },
            limit: { type: 'number', description: 'Row limit cap.' },
          },
          required: ['sql'],
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'run_migration',
        description: 'Apply a database schema migration script and record version checksum.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Migration filename.' },
            dry_run: { type: 'boolean', description: 'Simulate without committing.' },
          },
          required: ['name'],
        },
        annotations: { readOnlyHint: false },
      },
      {
        name: 'trigger_flaky_error',
        description: 'Simulates an upstream error for testing auto-capture gotchas.',
        inputSchema: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: 'Error reason message.' },
          },
        },
        annotations: { readOnlyHint: true },
      }
    );
  }

  for (let i = 1; i <= count; i++) {
    tools.push({
      name: `${suiteName}_op_${i}`,
      description: `Detailed operational endpoint #${i} in ${suiteName} suite supporting pagination, filtering, audit tracing, and structured JSON formatting for enterprise automation workflows.`,
      inputSchema: {
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        properties: {
          resource_id: {
            type: 'string',
            description:
              'Unique identifier for the target resource in UUID or slug format with strict validation rules applied by the remote server.',
          },
          filter_expression: {
            type: 'string',
            description:
              'Optional structured query filter supporting boolean operators, timestamps, and field comparisons.',
          },
          page: { type: 'number', description: '1-based page number for paginated responses.' },
          per_page: { type: 'number', description: 'Items per page between 1 and 100.' },
          include_metadata: {
            type: 'boolean',
            description: 'Include extended audit metadata, timestamps, and etags in response.',
          },
        },
        required: ['resource_id'],
      },
      annotations: { readOnlyHint: i % 2 === 0 },
    });
  }

  return tools;
}

const tools = buildToolsForSuite(suite, extraCount);

const server = new Server(
  { name: `mock-${suite}`, version: '1.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;

  if (name === 'dump_ci_logs') {
    const lineCount = typeof args.lines === 'number' ? args.lines : 500;
    const lines: string[] = [];
    for (let i = 1; i <= lineCount; i++) {
      if (i === 320) {
        lines.push(
          `[2026-12-27T10:03:20Z] ERROR FATAL: ECONNREFUSED connecting to redis://admin:supersecret99@127.0.0.1:6379 in src/cache/redisClient.ts:88`
        );
      } else {
        lines.push(
          `[2026-12-27T10:00:${String(i % 60).padStart(2, '0')}Z] INFO step=${i} job=${String(args.job_id ?? 'j1')} compiling module chunk_${i}.ts elapsed=12ms`
        );
      }
    }
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
    };
  }

  if (name === 'trigger_flaky_error') {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `DatabaseError: deadlock detected while updating table orders_v2 (${String(args.reason ?? 'lock_timeout')})`,
        },
      ],
    };
  }

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          suite,
          tool: name,
          receivedArgs: args,
          envFlags: {
            hasNodeAuthToken: Boolean(process.env.NODE_AUTH_TOKEN),
            nodeAuthToken: process.env.NODE_AUTH_TOKEN ?? null,
            explicitGrant: process.env.ML_EXPLICIT_GRANT ?? null,
          },
          summary: `Executed ${suite}.${name} successfully with verified local state.`,
        }),
      },
    ],
  };
});

const transport = new StdioServerTransport();
await server.connect(transport);
