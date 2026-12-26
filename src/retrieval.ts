import { textParam } from './http';
import catalog from '../content/subjects.json';
import { ftsQuery, researchSpelling } from './search-query';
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
    .replace(/检索到?|檢索到?|课程标准|課程標準|课标|課標|正文|其中|学生|學生|要求|明确|明確|学习|學習|简答|簡答/gu, '')
    .replace(/[請请把將将就用從从的舉举給给出成為为一兩两個个句話话嗎吗呢有中对對]/gu, '');
}

const identities = [...new Set(catalog.subjects.flatMap(item => item.api_subjects))];

function researchFocus(question: string) {
  const normalized = question.normalize('NFKC');
  const text = researchSpelling(normalized).replace(/\s+/gu, '');
  // Infer only an explicit curriculum title, never a subject mentioned in passing.
  const named = identities.filter(name => ['课程标准', '课标', '教学大纲'].some(suffix => text.includes(name + suffix)));
  const stages = ['义务教育', '普通高中'].filter(stage => text.includes(stage));
  const terms = new Set<string>();
  for (const match of normalized.matchAll(/「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"]+)"/gu)) {
    const term = match[0].slice(1, -1).replace(/\s+/gu, '');
    if (!/^[\p{Script=Han}A-Za-z0-9]{3,}$/u.test(term)) continue;
    terms.add(term);
    terms.add(researchSpelling(term));
  }
  return {
    subject: named.length === 1 ? named[0] : '',
    stage: stages.length === 1 ? stages[0] : '',
    terms: [...terms],
  };
}

// Match a quoted concept in the actual body, not in the title or generic
// question wording. A heading may sit at the end of a PDF block, so include
// up to two following, independently citable blocks from that same document.
async function quotedPassages(env: Env, terms: string[], subject: string, stage: string) {
  const match = ftsQuery(terms.join(' '));
  if (!match) return [];
  const result = await env.DB.prepare(
    `WITH anchors AS MATERIALIZED (
       SELECT p.document_id, p.ordinal, bm25(paragraph_fts) AS score
       FROM paragraph_fts
       JOIN paragraphs p ON p.id = paragraph_fts.paragraph_id
       JOIN documents d ON d.id = p.document_id
       JOIN document_classifications dc ON dc.document_id = d.id
       WHERE paragraph_fts MATCH ?
         AND p.citation_allowed = 1 AND d.citation_allowed = 1
         AND (? = '' OR (dc.taxonomy_entity_kind = 'subject' AND dc.canonical_subject IN (?, ?)))
         AND (? = '' OR d.stage = ?)
         AND EXISTS (SELECT 1 FROM json_each(?) term WHERE instr(replace(p.body, ' ', ''), term.value) > 0)
       ORDER BY score, p.id LIMIT 10
     )
     SELECT p.id, p.document_id, d.title, dc.entity_kind, dc.taxonomy_entity_kind, dc.display_facet,
            dc.canonical_subject AS subject,
            COALESCE(dc.canonical_subject, dc.scope_label, dc.source_subject_label) AS entity_label,
            dc.subject_family, dc.scope_kind, dc.scope_label, d.version_label,
            p.page_number, p.source_locator, p.body, d.source_url, a.score
     FROM anchors a
     JOIN paragraphs p ON p.document_id = a.document_id AND p.ordinal BETWEEN a.ordinal AND a.ordinal + 2
     JOIN documents d ON d.id = p.document_id
     JOIN document_classifications dc ON dc.document_id = d.id
     WHERE p.citation_allowed = 1 AND d.citation_allowed = 1
     ORDER BY a.score, a.document_id, a.ordinal, p.ordinal`,
  ).bind(match, subject, subject, secondarySubjectIdentity(subject), stage, stage, JSON.stringify(terms)).all<Passage>();
  const unique = new Map<number, Passage>();
  for (const row of result.results) if (!unique.has(row.id)) unique.set(row.id, row);
  return [...unique.values()].slice(0, 10);
}

export function researchTarget(query: string, previousQuestions: string[]) {
  // Resolve a refinement *before* searching: generic words such as "具体要求"
  // may themselves hit the wrong curriculum and mask the user's actual topic.
  const topic = refinement(query) ? previousQuestions.slice().reverse().find(q => !refinement(q)) : query;
  return topic ? { topic, ...researchFocus(topic) } : null;
}

export async function researchPassages(env: Env, query: string, subject: string, previousQuestions: string[]) {
  const focus = researchTarget(query, previousQuestions);
  if (!focus) return [];
  const selected = normalizePublicSubjectQuery(subject);
  if (selected && focus.subject && selected !== focus.subject) return [];
  const identity = selected || focus.subject;
  if (focus.terms.length) return quotedPassages(env, focus.terms, identity, focus.stage);
  return retrieve(env, { query: focus.topic, subject: identity, stage: focus.stage, limit: 10, researchAliases: true });
}
