import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  baseLane,
  buildMachineVerification,
  normalizeExactText,
} from '../scripts/build-ocr-machine-verification.mjs';

const root = new URL('../', import.meta.url);
const [policy, receipt] = await Promise.all([
  readFile(new URL('data/ocr-machine-verification-policy.json', root), 'utf8').then(JSON.parse),
  readFile(new URL('data/ocr-machine-verification.json', root), 'utf8').then(JSON.parse),
]);

test('normalization removes layout-only differences but preserves content', () => {
  assert.equal(normalizeExactText('## 第一部分 前言\n7～9 年级'), '第一部分前言7~9年级');
  assert.notEqual(normalizeExactText('课程目标 2022'), normalizeExactText('课程目标 2023'));
});

test('machine lanes are deterministic and tables stay outside the exact page gate', () => {
  const exact = {
    gate: 'manual_image_review_required',
    agreement: 1,
    title: { exact: true },
    numeric: { exact: true },
    confidence: { average_vision: 0.95 },
    table: { detected: false },
  };
  assert.equal(baseLane(exact, policy), 'exact_page_candidate');
  assert.equal(baseLane({ ...exact, table: { detected: true } }, policy), 'table_conflict_fail_closed');
  assert.equal(baseLane({ ...exact, gate: 'blank_page_visual_confirmation_required' }, policy), 'dual_zero_text_blank');
});

test('checked-in machine receipt binds every page and fails closed without private witnesses', async () => {
  const digest = (data) => createHash('sha256').update(data).digest('hex');
  const queue = await readFile(new URL('data/ocr-queue.json', root));
  assert.equal(digest(queue), receipt.source_bindings.ocr_queue_sha256);
  assert.equal(digest(await readFile(new URL('data/ocr-machine-verification-policy.json', root))), receipt.source_bindings.policy_sha256);
  const docs = new Map(JSON.parse(queue).documents.map((d) => [d.id, d]));
  const seen = new Set();
  for (const page of receipt.adjudicated_pages) {
    const { receipt_sha256, publication_manifest_eligible, production_citation_ready,
      semantic_claim_allowed, ...payload } = page;
    assert.equal(digest(JSON.stringify(payload)), receipt_sha256, page.stable_locator);
    assert.equal(docs.get(page.document_id)?.source_sha256, page.source_pdf_sha256);
    assert.equal(seen.has(page.stable_locator), false);
    seen.add(page.stable_locator);
    assert.equal(publication_manifest_eligible, page.status === 'machine_verified_exact');
    assert.equal(production_citation_ready, false);
    assert.equal(semantic_claim_allowed, false);
  }
  assert.deepEqual(receipt.verified_pages, receipt.adjudicated_pages.filter((p) => p.publication_manifest_eligible));
  const privateQueue = new URL('.cache/ocr-review-queue-20260723.json', root);
  if (existsSync(privateQueue)) {
    assert.deepEqual(await buildMachineVerification(), receipt);
  } else {
    await assert.rejects(buildMachineVerification(), (e) => e.code === 'ENOENT' && e.path === fileURLToPath(privateQueue));
  }
  const counts = receipt.counts;
  assert.equal(counts.human_required_pages, 0);
  assert.equal(counts.production_citation_ready_pages, 0);
  assert.ok(counts.machine_verified_exact_pages > 0);
  assert.equal(counts.publication_manifest_eligible_pages, counts.machine_verified_exact_pages);
  assert.equal(counts.machine_adjudicated_pages, counts.audited_pages);
  assert.equal(counts.machine_adjudication_pending_pages, 0);
  assert.equal(counts.machine_verified_exact_pages
    + counts.text_conflict_fail_closed_pages
    + counts.table_conflict_fail_closed_pages
    + counts.machine_verified_blank_pages, counts.audited_pages);
  assert.equal(receipt.adjudicated_pages.length, counts.audited_pages);
  assert.ok(receipt.verified_pages.every((page) =>
    page.publication_manifest_eligible === true
      && page.production_citation_ready === false
      && page.semantic_claim_allowed === false
      && /^[a-f0-9]{64}$/u.test(page.receipt_sha256)));
});
