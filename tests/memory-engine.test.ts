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
});
