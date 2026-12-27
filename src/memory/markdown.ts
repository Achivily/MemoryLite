import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MemoryRecord } from '../types.js';
import type { MemoryLiteDB } from '../storage/database.js';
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

function lstatOrNull(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

/**
 * Verify every directory segment from `baseDir` down to `targetDir` via lstat (no symlinks,
 * no non-directory components), creating missing segments safely with owner-private mode.
 */
function ensureSafeSubdir(baseDir: string, segments: string[]): string {
  const resolvedBase = path.resolve(baseDir);
  const baseStat = lstatOrNull(resolvedBase);
  if (!baseStat) {
    fs.mkdirSync(resolvedBase, { recursive: true, mode: 0o700 });
  } else if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new Error(`Refused to export into non-directory or symlink root: ${resolvedBase}`);
  }

  let current = resolvedBase;
  for (const seg of segments) {
    const safeSeg = sanitizePathSegment(seg, 'item');
    current = path.join(current, safeSeg);
    if (!current.startsWith(`${resolvedBase}${path.sep}`)) {
      throw new Error(`Refused to write outside export directory: ${current}`);
    }
    const st = lstatOrNull(current);
    if (!st) {
      fs.mkdirSync(current, { mode: 0o700 });
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refused to traverse symlink or non-directory component: ${current}`);
    }
  }
  return current;
}

function writeExportFileAtomic(baseDir: string, targetPath: string, content: string): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
    throw new Error(`Refused to write outside export directory: ${resolvedTarget}`);
  }
  const existing = lstatOrNull(resolvedTarget);
  if (existing && (existing.isSymbolicLink() || existing.isDirectory())) {
    throw new Error(`Refused to overwrite symbolic link or directory: ${resolvedTarget}`);
  }
  const tmpPath = path.join(
    path.dirname(resolvedTarget),
    `.tmp-${process.pid}-${randomBytes(6).toString('hex')}.md`
  );
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    // Re-check target right before rename
    const recheck = lstatOrNull(resolvedTarget);
    if (recheck && (recheck.isSymbolicLink() || recheck.isDirectory())) {
      throw new Error(`Refused to overwrite symbolic link or directory: ${resolvedTarget}`);
    }
    fs.renameSync(tmpPath, resolvedTarget);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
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
  ensureSafeSubdir(resolvedOut, []);
  const records = db.listMemories({
    projectId,
    includeSuperseded: true,
    limit: 500,
  });

  const files: string[] = [];
  for (const rec of records) {
    const kindDir = ensureSafeSubdir(resolvedOut, [rec.scope, rec.kind]);
    const safeId = sanitizePathSegment(rec.id, 'mem');
    const filename = `${safeId}-${slugify(rec.title)}.md`;
    const filePath = path.join(kindDir, filename);
    writeExportFileAtomic(resolvedOut, filePath, renderMemoryMarkdown(rec));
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
  writeExportFileAtomic(resolvedOut, indexPath, indexLines.join('\n'));

  return { exportedCount: records.length, files };
}
