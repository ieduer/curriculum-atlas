import { textParam } from './http';
import { ftsQuery } from './search-query';
import { normalizePublicSubjectQuery, secondarySubjectIdentity } from './subject-facets';
import type { Env, Passage } from './types';

interface SearchFilters {
  query: string;
  subject?: string;
  stage?: string;
  limit?: number;
  researchAliases?: boolean;
}

export async function retrieve(env: Env, filters: SearchFilters): Promise<Passage[]> {
  const query = textParam(filters.query, 4000);
  if (query.length < 2) return [];
  const limit = Math.min(12, Math.max(1, filters.limit || 8));
  const subject = normalizePublicSubjectQuery(textParam(filters.subject || '', 40));
  const subjectSecondary = secondarySubjectIdentity(subject);
  const stage = textParam(filters.stage || '', 40);
  const match = ftsQuery(query, filters.researchAliases);
  if (match) {
    const result = await env.DB.prepare(
      `SELECT p.id, p.document_id, d.title, dc.entity_kind, dc.taxonomy_entity_kind, dc.display_facet,
              dc.canonical_subject AS subject,
              COALESCE(dc.canonical_subject, dc.scope_label, dc.source_subject_label) AS entity_label,
              dc.subject_family, dc.scope_kind, dc.scope_label, d.version_label,
              p.page_number, p.source_locator, p.body, d.source_url,
              bm25(paragraph_fts) AS score
       FROM paragraph_fts
       JOIN paragraphs p ON p.id = paragraph_fts.paragraph_id
       JOIN documents d ON d.id = p.document_id
       JOIN document_classifications dc ON dc.document_id = d.id
       WHERE paragraph_fts MATCH ?
         AND p.citation_allowed = 1
         AND d.citation_allowed = 1
         AND (? = '' OR (dc.taxonomy_entity_kind = 'subject' AND dc.canonical_subject IN (?, ?)))
         AND (? = '' OR d.stage = ?)
       ORDER BY score ASC
       LIMIT ?`,
    ).bind(match, subject, subject, subjectSecondary, stage, stage, limit).all<Passage>();
    if (result.results.length) return result.results;
  }

  const like = `%${query.replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
  // Trigram LIKE can use the existing index only without ESCAPE and with a
  // literal run of at least 3 Unicode characters. Preserve the original
  // fallback (including escape semantics) for short/special-character input.
  const indexedLike = [...query].length >= 3 && !/[\\%_\u0000]/u.test(query);
  const fallback = await env.DB.prepare(
    `SELECT p.id, p.document_id, d.title, dc.entity_kind, dc.taxonomy_entity_kind, dc.display_facet,
            dc.canonical_subject AS subject,
            COALESCE(dc.canonical_subject, dc.scope_label, dc.source_subject_label) AS entity_label,
            dc.subject_family, dc.scope_kind, dc.scope_label, d.version_label,
            p.page_number, p.source_locator, p.body, d.source_url, 0 AS score
     FROM ${indexedLike ? 'paragraph_fts JOIN paragraphs p ON p.id = paragraph_fts.paragraph_id' : 'paragraphs p'}
     JOIN documents d ON d.id = p.document_id
     JOIN document_classifications dc ON dc.document_id = d.id
     WHERE ${indexedLike ? 'paragraph_fts.body LIKE ?' : "p.body LIKE ? ESCAPE '\\'"}
       AND p.citation_allowed = 1
       AND d.citation_allowed = 1
       AND (? = '' OR (dc.taxonomy_entity_kind = 'subject' AND dc.canonical_subject IN (?, ?)))
       AND (? = '' OR d.stage = ?)
     ORDER BY d.sort_year DESC, p.ordinal ASC LIMIT ?`,
  ).bind(like, subject, subject, subjectSecondary, stage, stage, limit).all<Passage>();
  return fallback.results;
}

// A purely referential follow-up may have no searchable curriculum words.
// Resolve it to a prior *question* only in a server-verified thread. Always
// search the live, subject-filtered corpus again. Never reuse model prose or
// citation ids as evidence. Do not fall back for an unrelated new question.
function refinement(query: string): boolean {
  if (query.length > 120) return false;
  const text = query.replace(/[\s，。、：,!！?？]/gu, '');
  const references = /上(?:一)?(?:題|题|問|问|答|段|句|輪|轮|次|個回答|个回答|則回答|则回答)|剛才|刚才|前面|上述|以上|這一點|这一点|這個|这个|再/gu;
  const rest = text.replace(references, '');
  if (rest === text) return false;
  // Strip request wording only. Any new topic must stand on its own evidence.
  return !rest
    .replace(/能否|可以|麻煩|麻烦|沿用|承接|根據|根据|依據|依据|針對|针对|內容|内容|回答|結論|结论|原文|證據|证据|引文|例子/gu, '')
    .replace(/具體|具体|簡短|简短|詳細|详细|簡要|简要|進一步|进一步|解釋|解释|說明|说明|概括|總結|总结|補充|补充|整理|濃縮|浓缩|縮短|缩短/gu, '')
    .replace(/[請请把將将就用從从的舉举給给出成為为一兩两個个句話话嗎吗呢]/gu, '');
}

export async function researchPassages(env: Env, query: string, subject: string, previousQuestions: string[]) {
  const current = await retrieve(env, { query, subject, limit: 10, researchAliases: true });
  if (current.length || !refinement(query)) return current;
  const topic = previousQuestions.slice().reverse().find(question => !refinement(question));
  return topic ? retrieve(env, { query: topic, subject, limit: 10, researchAliases: true }) : [];
}
