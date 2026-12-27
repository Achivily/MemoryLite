import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryLiteDB } from '../src/storage/database.js';
import { LocalHashEmbedder } from '../src/memory/embedder.js';
import { MemoryEngine } from '../src/memory/engine.js';
import { exportMemoriesToMarkdown } from '../src/memory/markdown.js';
import type { MemoryIndexCard, MemoryRecord, ProjectContext } from '../src/types.js';

const TEST_PROJECT: ProjectContext = {
  projectId: 'proj-test-001',
  projectName: 'MemoryLiteTest',
  rootPath: '/tmp/memorylite-test',
  branch: 'main',
};

function makeRecord(id: string, title: string, content: string): MemoryRecord {
  const now = Date.now();
  return {
    id,
    kind: 'fact',
    scope: 'project',
    projectId: TEST_PROJECT.projectId,
    branch: TEST_PROJECT.branch,
    title,
    content,
    summary: content,
    tags: [],
    entities: [],
    source: 'agent',
    contentHash: `${id}-hash`,
    tokenCount: 1,
    importance: 0.6,
    accessCount: 0,
    createdAt: now,
    updatedAt: now,
    lastAccessedAt: now,
  };
}

describe('Quad-Hybrid Memory Engine', () => {
  let db: MemoryLiteDB;
  let engine: MemoryEngine;

  beforeEach(() => {
    db = new MemoryLiteDB(':memory:');
    const embedder = new LocalHashEmbedder(256);
    engine = new MemoryEngine(
      db,
      embedder,
      {
        defaultScope: 'project',
        redactSecrets: true,
        dedupThreshold: 0.86,
        defaultRecallMaxTokens: 1500,
      },
      TEST_PROJECT
    );
  });

  afterEach(() => {
    db.close();
  });

  it('recalls English, Chinese, and camelCase code symbols accurately', async () => {
    await engine.remember({
      kind: 'decision',
      title: 'Use SQLite WAL + FTS5 for local storage',
      content:
        'We chose built-in node:sqlite in WAL mode with FTS5 unicode61 index to avoid native node-gyp compilation failures.',
      tags: ['storage', 'sqlite'],
    });
    await engine.remember({
      kind: 'gotcha',
      title: '支付回调幂等锁超时修复',
      content:
        '在 `handlePaymentWebhook` 中必须先写幂等键再调用下游结算接口，否则高并发重试会导致重复扣款。',
      tags: ['payment', 'concurrency'],
    });

    const zhRes = await engine.recall({ query: '重复扣款 幂等', mode: 'index' });
    expect(zhRes.returnedCount).toBeGreaterThan(0);
    expect(zhRes.items[0]?.title).toContain('支付回调幂等锁');

    const codeRes = await engine.recall({ query: 'payment webhook', mode: 'index' });
    expect(codeRes.returnedCount).toBeGreaterThan(0);
    expect(codeRes.items[0]?.title).toContain('支付回调幂等锁');

    const enRes = await engine.recall({ query: 'avoid node-gyp compilation', mode: 'index' });
    expect(enRes.returnedCount).toBeGreaterThan(0);
    expect(enRes.items[0]?.title).toContain('SQLite WAL');
  });

  it('recalls indirectly linked memories via 2-hop Knowledge Graph spreading activation', async () => {
    // Memory 1 connects `OrderCheckoutService` <-> `src/db/poolManager.ts`
    await engine.remember({
      kind: 'fact',
      title: 'OrderCheckoutService depends on poolManager',
      content:
        '`OrderCheckoutService` acquires connections through `src/db/poolManager.ts` during checkout transactions.',
      skipDedup: true,
    });

    // Memory 2 connects `src/db/poolManager.ts` <-> `ECONNRESET` (does NOT mention OrderCheckoutService!)
    const target = await engine.remember({
      kind: 'gotcha',
      title: 'Fix idle socket reset in poolManager',
      content:
        'Set keepAliveInitialDelay=10000 in `src/db/poolManager.ts` to prevent ECONNRESET after NAT idle timeout.',
      skipDedup: true,
    });

    const recalled = await engine.recall({
      query: 'OrderCheckoutService',
      mode: 'index',
      limit: 5,
    });

    const ids = recalled.items.map((item) => item.id);
    expect(ids).toContain(target.memory.id);
    const hit = recalled.items.find((i) => i.id === target.memory.id) as MemoryIndexCard;
    expect(hit.signals.graph).toBeGreaterThan(0);
  });

  it('handles bi-temporal supersession so stale decisions do not mislead agents', async () => {
    const oldDecision = await engine.remember({
      kind: 'decision',
      title: 'State store choice v1',
      content: 'Use Redux Toolkit for global frontend state management.',
      tags: ['frontend', 'state'],
    });

    const newDecision = await engine.remember({
      kind: 'decision',
      title: 'State store choice v2',
      content: 'Migrated from Redux Toolkit to Zustand for lightweight global state management.',
      tags: ['frontend', 'state'],
      supersedes: oldDecision.memory.id,
      skipDedup: true,
    });

    // Default recall excludes superseded records
    const activeRecall = await engine.recall({ query: 'global state management', mode: 'index' });
    const activeIds = activeRecall.items.map((i) => i.id);
    expect(activeIds).toContain(newDecision.memory.id);
    expect(activeIds).not.toContain(oldDecision.memory.id);

    // Explicit includeSuperseded ranks the new decision strictly above the superseded one
    const auditRecall = await engine.recall({
      query: 'Redux Toolkit state management',
      mode: 'index',
      includeSuperseded: true,
    });
    const oldCard = auditRecall.items.find((i) => i.id === oldDecision.memory.id) as MemoryIndexCard;
    const newCard = auditRecall.items.find((i) => i.id === newDecision.memory.id) as MemoryIndexCard;
    expect(oldCard.superseded).toBe(true);
    expect(newCard.score).toBeGreaterThan(oldCard.score);
  });

  it('enforces 3-layer progressive disclosure, excerpt search, and strict token budgets', async () => {
    const bigLines = Array.from({ length: 180 }, (_, idx) =>
      idx === 120
        ? 'Line 121: CRITICAL_ROOT_CAUSE missing index on tenant_orders(tenant_id, created_at)'
        : `Line ${idx + 1}: verbose diagnostic output trace payload for step ${idx}`
    );

    const saved = await engine.remember({
      kind: 'artifact',
      title: 'Slow query trace dump',
      content: bigLines.join('\n'),
      skipDedup: true,
    });

    // Layer 0: Index
    const l0 = await engine.recall({ query: 'tenant_orders', mode: 'index', maxTokens: 200 });
    expect(l0.mode).toBe('index');
    expect(l0.estimatedTokens).toBeLessThanOrEqual(200);
    expect(l0.savedTokens).toBeGreaterThan(500);

    // Layer 1: Timeline
    const l1 = await engine.recall({ aroundId: saved.memory.id, mode: 'timeline' });
    expect(l1.mode).toBe('timeline');
    expect(l1.timelinePivotId).toBe(saved.memory.id);

    // Layer 2: Full with excerptQuery under strict token budget
    const l2 = await engine.recall({
      ids: [saved.memory.id],
      mode: 'full',
      maxTokens: 220,
      excerptQuery: 'CRITICAL_ROOT_CAUSE tenant_orders',
    });
    expect(l2.mode).toBe('full');
    const fullRec = l2.items[0] as MemoryRecord;
    expect(fullRec.content).toContain('CRITICAL_ROOT_CAUSE');
    expect(fullRec.content.length).toBeLessThan(bigLines.join('\n').length / 3);
  });

  it('deduplicates exact/near-duplicate memories and redacts secrets on save', async () => {
    const first = await engine.remember({
      kind: 'fact',
      content: 'Connect to staging API with token sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    });
    expect(first.redactedCount).toBeGreaterThan(0);
    expect(first.memory.content).not.toContain('sk-proj-');

    const dup = await engine.remember({
      kind: 'fact',
      content: 'Connect to staging API with token sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    });
    expect(dup.action).toBe('deduplicated');
    expect(dup.memory.id).toBe(first.memory.id);
  });

  it('generates compact Session Brief (<400 tokens) and exports Markdown mirror', async () => {
    await engine.remember({
      kind: 'checkpoint',
      scope: 'branch',
      title: 'Auth refactor halfway done',
      content: 'Finished JWT rotation; next step is updating middleware tests.',
    });
    await engine.remember({
      kind: 'gotcha',
      title: 'Never run migrations without backup',
      content: 'Always snapshot SQLite DB before altering virtual FTS tables.',
    });
    await engine.remember({
      kind: 'decision',
      title: 'Zero native C++ deps',
      content: 'Use Node built-in node:sqlite exclusively.',
    });

    const brief = await engine.buildSessionBrief(TEST_PROJECT, 380);
    expect(brief.estimatedTokens).toBeLessThanOrEqual(380);
    expect(brief.markdown).toContain('Latest Checkpoint');
    expect(brief.markdown).toContain('Known Gotchas');
    expect(brief.markdown).toContain('Key Decisions');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-export-'));
    try {
      const exported = exportMemoriesToMarkdown(db, tmpDir, TEST_PROJECT.projectId);
      expect(exported.exportedCount).toBe(3);
      expect(fs.existsSync(path.join(tmpDir, 'INDEX.md'))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rolls back an inner nested transaction without discarding outer writes', () => {
    const outer = makeRecord('mem_outer', 'Outer survives', 'Outer transaction content.');
    const inner = makeRecord('mem_inner', 'Inner rolled back', 'Inner transaction content.');

    db.transaction(() => {
      db.insertMemory(outer);
      expect(() =>
        db.transaction(() => {
          db.insertMemory(inner);
          throw new Error('inner rollback');
        })
      ).toThrow('inner rollback');
    });

    expect(db.getMemoryById(outer.id)).not.toBeNull();
    expect(db.getMemoryById(inner.id)).toBeNull();
  });

  it('stores unsigned validUntil durations in the future so memories remain recallable', async () => {
    const saved = await engine.remember({
      kind: 'fact',
      title: 'Temporary feature flag',
      content: 'Feature flag TEMP_FLAG_14D stays enabled for the next two weeks.',
      validUntil: '14d',
      skipDedup: true,
    });

    expect(saved.memory.validUntil).toBeGreaterThan(Date.now());
    const recalled = await engine.recall({ query: 'TEMP_FLAG_14D feature flag', mode: 'index' });
    expect(recalled.items.map((item) => item.id)).toContain(saved.memory.id);
  });

  it('cleans up ghost graph entities when a memory is soft-deleted', async () => {
    const saved = await engine.remember({
      kind: 'fact',
      title: 'CheckoutService calls PaymentGateway',
      content: '`GhostCheckoutService` invokes `GhostPaymentGateway` during settlement.',
      skipDedup: true,
    });

    const before = db.getGraphSnapshot(TEST_PROJECT.projectId, 100);
    expect(before.nodes.length).toBeGreaterThan(0);

    const deleted = await engine.forget({ ids: [saved.memory.id] });
    expect(deleted.deletedIds).toContain(saved.memory.id);

    const after = db.getGraphSnapshot(TEST_PROJECT.projectId, 100);
    expect(after.nodes.length).toBeLessThan(before.nodes.length);
  });

  it('rejects invalid kinds and scopes, escapes multiline titles, and blocks symlink path escapes', async () => {
    await expect(
      engine.remember({ content: 'bad kind', kind: 'bogus' as never })
    ).rejects.toThrow(/Invalid memory kind/);
    await expect(
      engine.remember({ content: 'bad scope', scope: 'universe' as never })
    ).rejects.toThrow(/Invalid memory scope/);

    const saved = await engine.remember({
      kind: 'fact',
      title: 'Line one\nLine two',
      content: 'Export body for multiline title test.',
      skipDedup: true,
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-export-sec-'));
    try {
      const outDir = path.join(tmpDir, 'export');
      const exported = exportMemoriesToMarkdown(db, outDir, TEST_PROJECT.projectId);
      expect(exported.exportedCount).toBe(1);
      const exportedFile = exported.files[0]!;
      const markdown = fs.readFileSync(exportedFile, 'utf8');
      expect(markdown).toContain('# Line one Line two');
      expect(markdown).not.toContain('# Line one\nLine two');

      const symlinkOutDir = path.join(tmpDir, 'export-symlink');
      const outsideDir = path.join(tmpDir, 'outside');
      const outsideFile = path.join(outsideDir, 'escaped.md');
      const targetDir = path.join(symlinkOutDir, 'project', 'fact');
      fs.mkdirSync(targetDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(outsideFile, 'original-content');
      const targetFile = path.join(targetDir, `${saved.memory.id}-line-one-line-two.md`);
      fs.symlinkSync(outsideFile, targetFile);

      expect(() => exportMemoriesToMarkdown(db, symlinkOutDir, TEST_PROJECT.projectId)).toThrow(
        /Refused to overwrite symbolic link/
      );
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('original-content');

      // Intermediate directory symlink must also be refused
      const midLinkOut = path.join(tmpDir, 'export-mid-link');
      fs.mkdirSync(midLinkOut, { recursive: true });
      fs.symlinkSync(outsideDir, path.join(midLinkOut, 'project'));
      expect(() => exportMemoriesToMarkdown(db, midLinkOut, TEST_PROJECT.projectId)).toThrow(
        /Refused to traverse symlink/
      );

      // Dangling symlink at INDEX.md must be refused
      const idxLinkOut = path.join(tmpDir, 'export-idx-link');
      fs.mkdirSync(idxLinkOut, { recursive: true });
      fs.symlinkSync(path.join(outsideDir, 'dangling-index.md'), path.join(idxLinkOut, 'INDEX.md'));
      expect(() => exportMemoriesToMarkdown(db, idxLinkOut, TEST_PROJECT.projectId)).toThrow(
        /Refused to overwrite symbolic link/
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('redacts long sourceTool before truncation on create & merge, and isolates branch neighbors in timeline recall', async () => {
    // 84-char prefix + secret straddles the 96-char truncation boundary to prove redact-before-truncate
    const longSecretTool = `${'prefix_'.repeat(12)}sk-proj-boundarysecretvalue9876543210`;
    const first = await engine.remember({
      kind: 'observation',
      title: 'Merge redaction check',
      content: 'Observed database latency spike during checkout batch job.',
      sourceTool: longSecretTool,
      metadata: { secretToken: 'meta-secret-never-store', ok: true },
    });
    expect(first.memory.sourceTool).not.toContain('boundarysecretvalue');
    expect(first.memory.sourceTool).not.toContain('sk-proj-');
    expect(first.memory.entities.join(' ')).not.toContain('boundarysecretvalue');
    expect(JSON.stringify(first.memory.metadata ?? {})).not.toContain('meta-secret-never-store');

    const merged = await engine.remember({
      kind: 'observation',
      title: 'Merge redaction check',
      content: 'Observed database latency spike during checkout batch job!',
      tags: ['merged-tag'],
      sourceTool: longSecretTool,
    });
    expect(merged.action).toBe('merged');
    expect(merged.memory.entities.join(' ')).not.toContain('boundarysecretvalue');
    expect(
      db.searchMemoriesFts('"boundarysecretvalue9876543210"', { projectId: TEST_PROJECT.projectId }).length
    ).toBe(0);

    // Cross-branch timeline isolation on BOTH before and after sides (and when branch is blank/undefined)
    const otherBranchBefore = await engine.remember({
      kind: 'checkpoint',
      scope: 'branch',
      branch: 'feature/private-exp',
      title: 'Private branch before pivot',
      content: 'Branch-only note before pivot that must not appear in main timeline.',
      skipDedup: true,
    });
    const mainBefore = await engine.remember({
      kind: 'checkpoint',
      scope: 'branch',
      branch: 'main',
      title: 'Main branch before pivot',
      content: 'Visible before-neighbor on main branch.',
      skipDedup: true,
    });
    const mainPivot = await engine.remember({
      kind: 'fact',
      scope: 'project',
      branch: 'main',
      title: 'Shared project pivot',
      content: 'Shared timeline pivot on main branch.',
      skipDedup: true,
    });
    const otherBranchAfter = await engine.remember({
      kind: 'checkpoint',
      scope: 'branch',
      branch: 'feature/private-exp',
      title: 'Private branch after pivot',
      content: 'Branch-only note after pivot that must not appear in main timeline.',
      skipDedup: true,
    });
    const mainAfter = await engine.remember({
      kind: 'checkpoint',
      scope: 'branch',
      branch: 'main',
      title: 'Main branch after pivot',
      content: 'Visible after-neighbor on main branch.',
      skipDedup: true,
    });

    const timeline = await engine.recall({
      aroundId: mainPivot.memory.id,
      mode: 'timeline',
      branch: 'main',
      limit: 10,
    });
    const ids = timeline.items.map((i) => i.id);
    expect(ids).toContain(mainBefore.memory.id);
    expect(ids).toContain(mainPivot.memory.id);
    expect(ids).toContain(mainAfter.memory.id);
    expect(ids).not.toContain(otherBranchBefore.memory.id);
    expect(ids).not.toContain(otherBranchAfter.memory.id);

    // Direct DB call with blank/undefined branch must return ONLY non-branch records
    const blankBranchChain = db.getTimelineAround(mainPivot.memory, 5, 5, '   ');
    const blankIds = blankBranchChain.map((m) => m.id);
    expect(blankIds).toContain(mainPivot.memory.id);
    expect(blankIds).not.toContain(mainBefore.memory.id);
    expect(blankIds).not.toContain(mainAfter.memory.id);
    expect(blankIds).not.toContain(otherBranchBefore.memory.id);
    expect(blankIds).not.toContain(otherBranchAfter.memory.id);
  });
});
