import { type Actor, refKind } from '@directorate/shared';
import type { CompanyModel } from './company-model.js';
import {
  type CandidateRecord,
  canSee,
  type KnowledgeState,
  messageAudience,
  type PageRecord,
  type QuestionRecord,
} from './knowledge.js';
import { resolveWorkRef } from './work.js';

/**
 * Turning the short refs agents and people write into the full refs entries record (ADR-0026):
 * ids or unique prefixes of them, page paths, and the short message ids the context shows.
 */

/** Shortest prefix of an id accepted in place of the whole id. */
export const REF_PREFIX_MIN = 8;

export type PageRefResult =
  | { readonly ok: true; readonly page: PageRecord; readonly section: string | null }
  | { readonly ok: false; readonly reason: string; readonly ambiguous: boolean };

/**
 * Finds a page by its id, a unique prefix of its id, or its path, with an optional `#section`
 * kept apart.
 */
export function resolvePageRef(knowledge: KnowledgeState, ref: string): PageRefResult {
  const hash = ref.indexOf('#');
  const item = (hash >= 0 ? ref.slice(0, hash) : ref).trim();
  const section = hash >= 0 ? ref.slice(hash + 1).trim() || null : null;
  const { pages } = knowledge;
  const exact = pages[item];
  if (exact) return { ok: true, page: exact, section };
  let matches: PageRecord[] = [];
  if (item.toLowerCase().startsWith('wiki/')) {
    const path = item.toLowerCase();
    matches = Object.values(pages).filter((p) => p.path === path);
  } else if (item.length >= REF_PREFIX_MIN) {
    matches = Object.values(pages).filter((p) => p.id.startsWith(item));
  }
  const [found, ...more] = matches;
  if (found && more.length === 0) return { ok: true, page: found, section };
  return found
    ? {
        ok: false,
        reason: `"${item}" matches ${matches.length} pages; use more of the id`,
        ambiguous: true,
      }
    : { ok: false, reason: `There is no page "${item}"`, ambiguous: false };
}

/** Finds a candidate by its id or a unique prefix of it. */
export function resolveCandidateRef(
  knowledge: KnowledgeState,
  ref: string,
): { ok: true; candidate: CandidateRecord } | { ok: false; reason: string } {
  const exact = knowledge.candidates[ref];
  if (exact) return { ok: true, candidate: exact };
  const matches =
    ref.length >= REF_PREFIX_MIN
      ? Object.values(knowledge.candidates).filter((c) => c.id.startsWith(ref))
      : [];
  const [found, ...more] = matches;
  if (found && more.length === 0) return { ok: true, candidate: found };
  return {
    ok: false,
    reason: found
      ? `"${ref}" matches ${matches.length} candidates; use more of the id`
      : `There is no candidate "${ref}"`,
  };
}

/** Finds a question by its id or a unique prefix of it. */
export function resolveQuestionRef(
  knowledge: KnowledgeState,
  ref: string,
): { ok: true; question: QuestionRecord } | { ok: false; reason: string } {
  const written = ref.trim();
  const exact = knowledge.questions[written];
  if (exact) return { ok: true, question: exact };
  const matches =
    written.length >= REF_PREFIX_MIN
      ? Object.values(knowledge.questions).filter((q) => q.id.startsWith(written))
      : [];
  const [found, ...more] = matches;
  if (found && more.length === 0) return { ok: true, question: found };
  return {
    ok: false,
    reason: found
      ? `"${written}" matches ${matches.length} questions; use more of the id`
      : `There is no question "${written}"`,
  };
}

/**
 * The full ref for one an agent wrote: a page by id, prefix or path (keeping a `#section`), a
 * question, goal, initiative or task by id or prefix, or a message by a prefix of its id. Message
 * prefixes match only messages the viewer may read, so they reveal nothing hidden.
 */
export function resolveRef(
  model: CompanyModel,
  viewer: Actor,
  ref: string,
): { ok: true; ref: string } | { ok: false; reason: string } {
  const written = ref.trim();
  if (refKind(written)) {
    // Already full; whether it names anything is the rules' to say.
    return { ok: true, ref: written };
  }
  const lower = written.toLowerCase();
  if (lower.startsWith('pag_') || lower.startsWith('wiki/')) {
    const page = resolvePageRef(model.knowledge, written);
    if (!page.ok) return page;
    return { ok: true, ref: page.section ? `${page.page.id}#${page.section}` : page.page.id };
  }
  for (const [prefix, kind] of [
    ['gol_', 'goal'],
    ['ini_', 'initiative'],
    ['tsk_', 'task'],
  ] as const) {
    if (!written.startsWith(prefix)) continue;
    const found = resolveWorkRef(model.work, kind, written);
    return found.ok ? { ok: true, ref: found.id } : { ok: false, reason: found.reason };
  }
  if (written.startsWith('qst_')) {
    const found = resolveQuestionRef(model.knowledge, written);
    return found.ok ? { ok: true, ref: found.question.id } : found;
  }
  if (/^[0-9a-f]+$/.test(lower) && lower.length >= REF_PREFIX_MIN) {
    const matches = Object.values(model.messaging.messages).filter(
      (m) => m.id.startsWith(lower) && canSee(model.org, viewer, messageAudience(m.channel)),
    );
    if (matches.length === 1) return { ok: true, ref: (matches[0] as { id: string }).id };
    return {
      ok: false,
      reason:
        matches.length > 1
          ? `"${written}" matches ${matches.length} messages; use more of the id`
          : `There is no message "${written}" you can read`,
    };
  }
  return {
    ok: false,
    reason: `"${written}" is not a ref: name a page (pag_… or its wiki/ path), question, goal, initiative, task or message`,
  };
}
