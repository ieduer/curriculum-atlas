import catalog from '../content/subjects.json';
import { answerWithEvidence, type Turn } from './ai';
import { requireAuthenticated, type researchIdentity } from './auth';
import { HttpError, json } from './http';
import { enforceRateLimit, hashPrivate } from './security';
import { researchPassages, researchTarget } from './retrieval';
import type { Env, Session, AiCitation } from './types';

type ResearchSession = Awaited<ReturnType<typeof researchIdentity>>;

interface SavedTurn extends Turn {
  citations: AiCitation[];
  mode: 'sources_only' | 'answer';
}
interface Row {
  id: number;
  revision: string;
  turns_json: string;
  question: string;
  pending: number;
}
export interface DialogInput {
  scope: string;
  guard: string;
  reset?: boolean;
}

export function subjectsFor(scope: string): string[] {
  if (scope === '') return [''];
  const subjects = catalog.subjects.find(item => item.slug === scope)?.api_subjects;
  if (!subjects?.length) throw new HttpError(400, '研究学科无效');
  return subjects;
}

async function current(env: Env, session: ResearchSession, release: string, scope: string) {
  requireAuthenticated(session);
  const subjects = subjectsFor(scope);
  const keys = [session.researchOwner, release, scope];
  const row = await env.DB.prepare(`SELECT id,revision,turns_json,question,pending FROM ai_research_dialogs
    WHERE owner_hash=? AND release_id=? AND scope=? ORDER BY id DESC LIMIT 1`).bind(...keys).first<Row>();
  const turns: SavedTurn[] = row ? JSON.parse(row.turns_json) : [];
  const guard = await hashPrivate(JSON.stringify([...keys, row?.revision ?? '']), env);
  const dialog = {
    scope, guard, turns, viewer: session.viewer, pending: Boolean(row?.pending), question: row?.question || '',
    // Only for namespacing this tab's drafts; never accepted as authorization.
    draftKey: await hashPrivate(JSON.stringify(['draft', ...keys, row?.id ?? 0]), env),
  };
  return { keys, row, dialog, subjects };
}

export async function readDialog(env: Env, session: ResearchSession, release: string, scope: string) {
  return json((await current(env, session, release, scope)).dialog);
}

async function research(env: Env, session: Session, query: string, history: Turn[], subjects: string[]) {
  // Keep the existing per-identity evidence and rate gates for composite subjects.
  const questions = history.map(turn => turn.question);
  const focus = researchTarget(query, questions);
  const selected: string[] = [], omitted: string[] = [];
  // Complete all quoted-topic checks before dispatch. Only this preflight can
  // state that no model was called, including for a composite subject.
  for (const name of subjects) {
    const preflight = subjects.length > 1 || Boolean(focus?.terms.length);
    if (!preflight || (await researchPassages(env, query, name, questions)).length) selected.push(name);
    else omitted.push(name);
  }
  if (!selected.length && focus?.terms.length) {
    if (focus.subject && subjects[0] && !subjects.includes(focus.subject)) {
      throw new HttpError(422, '所选学科与提问中的学科不一致。未调用模型，请核对学科筛选。');
    }
    const scope = focus.stage + (focus.subject || subjects.join('、'));
    const label = focus.terms[0].length <= 80 ? `“${focus.terms[0]}”` : '引号中的内容';
    throw new HttpError(422, `当前${scope}资料库中未找到可引用的${label}正文，无法据此作答。未调用模型，请核对相应版本的原文。`);
  }
  if (!selected.length) throw new HttpError(422, '该学科没有找到可引用的正文，请换个关键词。');
  for (let i = 1; i < selected.length; i++) await enforceRateLimit(env, 'ai-chat', requireAuthenticated(session).slug, 12, 600);
  const results = await Promise.allSettled(selected.map(name => answerWithEvidence(env, session, query, name, history, true, questions)));
  // Do not unlock a composite request if one branch has an uncertain outcome.
  const answers = results.map(result => {
    if (result.status === 'fulfilled') return result.value;
    if (results.length > 1) throw new HttpError(502, '部分学科请求未能确认完成');
    throw result.reason;
  });
  const parts = answers.map((data, i) => selected.length > 1 ? `【${selected[i]}】\n${data.answer}` : data.answer);
  if (omitted.length) parts.push(`证据边界：已分别检索 ${selected.join('、')}；${omitted.join('、')} 没有可引正文，未生成结论。`);
  const citations = [...new Map(answers.flatMap(data => data.citations.map(c => [c.paragraphId, c] as const))).values()];
  const turn: SavedTurn = {
    question: query, answer: parts.join('\n\n'), citations,
    mode: answers.some(data => data.mode === 'sources_only') ? 'sources_only' : 'answer',
  };
  return {
    turn, canonicalSubjects: selected.filter(Boolean), omittedSubjects: omitted,
    retrievalCount: answers.reduce((total, data) => total + data.retrievalCount, 0),
    contextCount: answers.reduce((total, data) => total + data.contextCount, 0),
  };
}

export async function updateDialog(
  env: Env, session: ResearchSession, release: string, input: DialogInput, query: string, history: Turn[],
  ctx?: ExecutionContext,
) {
  const { keys, row, dialog, subjects } = await current(env, session, release, input.scope);
  const conflict = async () => json({
    error: '账号或对话已变化，请刷新查看。未自动重发。',
    dialog: (await current(env, session, release, input.scope)).dialog,
  }, 409);
  if (input.guard !== dialog.guard) return conflict();
  const reset = input.reset === true;
  if (!reset && (dialog.pending || history.length !== dialog.turns.length ||
    history.some((t, i) => t.question !== dialog.turns[i].question || t.answer !== dialog.turns[i].answer))) return conflict();

  // One atomic compare-and-set BEFORE the first model call. Never accept a client
  // snapshot as content, even if it has a valid revision. New threads preserve old ones.
  const revision = crypto.randomUUID();
  const claim = !row || reset
    ? await env.DB.prepare(`INSERT INTO ai_research_dialogs(owner_hash,release_id,scope,revision,turns_json,question,pending,updated_at)
        SELECT ?,?,?,?,'[]',?,?,? WHERE COALESCE((SELECT revision FROM ai_research_dialogs
        WHERE owner_hash=? AND release_id=? AND scope=? ORDER BY id DESC LIMIT 1),'')=? RETURNING id`)
      .bind(...keys, revision, reset ? '' : query, Number(!reset), Date.now(), ...keys, row?.revision ?? '').first<{ id: number }>()
    : await env.DB.prepare(`UPDATE ai_research_dialogs SET revision=?,question=?,pending=1,updated_at=?
        WHERE id=(SELECT id FROM ai_research_dialogs WHERE owner_hash=? AND release_id=? AND scope=? ORDER BY id DESC LIMIT 1)
        AND revision=? AND pending=0 RETURNING id`)
      .bind(revision, query, Date.now(), ...keys, row.revision).first<{ id: number }>();
  if (!claim) return conflict();
  if (reset) return readDialog(env, session, release, input.scope);

  const finish = async (turn?: SavedTurn) => {
    const turns = turn ? [...dialog.turns, turn] : dialog.turns;
    const next = crypto.randomUUID();
    const saved = await env.DB.prepare(`UPDATE ai_research_dialogs
        SET revision=?,turns_json=?,question=?,pending=0,updated_at=?
        WHERE id=? AND owner_hash=? AND revision=? AND pending=1 RETURNING id`)
      .bind(next, JSON.stringify(turns), turn ? '' : query, Date.now(), claim.id, keys[0], revision).first();
    if (!saved) throw new HttpError(409, '对话已变化，请刷新查看');
    return next;
  };
  // Keep the already-claimed request alive during navigation. This never
  // initiates another request, and an interrupted save stays visibly pending.
  const complete = async () => {
    let result;
    try {
      result = await research(env, session, query, history, subjects);
    } catch (error) {
      // A lost provider response is not a known rejection. Keep its claim locked.
      if (error instanceof HttpError && [400, 422, 429].includes(error.status)) await finish();
      throw error;
    }
    // Do not convert an uncertain final write into a second write or model dispatch.
    const savedRevision = await finish(result.turn);
    const saved = await current(env, session, release, input.scope);
    if (saved.row?.revision !== savedRevision) return conflict();
    const { turn, ...stats } = result;
    return json({ ...turn, ...stats, dialog: saved.dialog });
  };
  const result = complete();
  ctx?.waitUntil(result.then(() => undefined, () => undefined));
  return result;
}
