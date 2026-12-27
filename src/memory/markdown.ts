import fs from 'node:fs';
import path from 'node:path';
import type { MemoryRecord } from '../types.js';
import type { MemoryLiteDB } from '../storage/database.js';
import { ensureDirSync } from '../config/paths.js';
import { sanitizePathSegment } from '../utils/text.js';

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'memory'
  );
}

function assertWithinDir(baseDir: string, targetPath: string): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
    throw new Error(`Refused to write outside export directory: ${resolvedTarget}`);
  }
  if (fs.existsSync(resolvedTarget) && fs.lstatSync(resolvedTarget).isSymbolicLink()) {
    throw new Error(`Refused to overwrite symbolic link: ${resolvedTarget}`);
  }
}

export function renderMemoryMarkdown(record: MemoryRecord): string {
  const frontmatter = [
    '---',
    `id: ${JSON.stringify(record.id)}`,
    `kind: ${JSON.stringify(record.kind)}`,
    `scope: ${JSON.stringify(record.scope)}`,
    `project: ${JSON.stringify(record.projectId)}`,
    `branch: ${JSON.stringify(record.branch)}`,
    `importance: ${record.importance}`,
    `created_at: ${JSON.stringify(new Date(record.createdAt).toISOString())}`,
    `updated_at: ${JSON.stringify(new Date(record.updatedAt).toISOString())}`,
    `tags: [${record.tags.map((t) => JSON.stringify(t)).join(', ')}]`,
    `entities: [${record.entities.map((e) => JSON.stringify(e)).join(', ')}]`,
    record.supersededBy ? `superseded_by: ${JSON.stringify(record.supersededBy)}` : null,
    '---',
  ]
    .filter(Boolean)
    .join('\n');

  const safeTitle = record.title.replace(/\r?\n/g, ' ').trim();
  return `${frontmatter}\n\n# ${safeTitle}\n\n${record.content}\n`;
}

export function exportMemoriesToMarkdown(
  db: MemoryLiteDB,
  outDir: string,
  projectId?: string
): { exportedCount: number; files: string[] } {
  const resolvedOut = path.resolve(outDir);
  ensureDirSync(resolvedOut, 0o755);
  const records = db.listMemories({
    projectId,
    includeSuperseded: true,
    limit: 500,
  });

  const files: string[] = [];
  for (const rec of records) {
    const safeScope = sanitizePathSegment(rec.scope, 'project');
    const safeKind = sanitizePathSegment(rec.kind, 'fact');
    const safeId = sanitizePathSegment(rec.id, 'mem');
    const kindDir = path.join(resolvedOut, safeScope, safeKind);
    assertWithinDir(resolvedOut, kindDir);
    ensureDirSync(kindDir, 0o755);

    const filename = `${safeId}-${slugify(rec.title)}.md`;
    const filePath = path.join(kindDir, filename);
    assertWithinDir(resolvedOut, filePath);

    fs.writeFileSync(filePath, renderMemoryMarkdown(rec), 'utf8');
    files.push(filePath);
  }

  const indexLines = [
    '# MemoryLite Knowledge Export',
    '',
    `- Exported at: ${new Date().toISOString()}`,
    `- Total records: ${records.length}`,
    '',
    '| ID | Kind | Scope | Title | Updated |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...records.map((r) => {
      const cleanTitle = r.title.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');
      return `| \`${r.id}\` | ${r.kind} | ${r.scope} | ${cleanTitle} | ${new Date(r.updatedAt).toISOString().slice(0, 10)} |`;
    }),
    '',
  ];
  const indexPath = path.join(resolvedOut, 'INDEX.md');
  assertWithinDir(resolvedOut, indexPath);
  fs.writeFileSync(indexPath, indexLines.join('\n'), 'utf8');

  return { exportedCount: records.length, files };
}
