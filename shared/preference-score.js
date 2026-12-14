// Preference score: how well a post, a candidate or a library scene fits the
// user's preferences: the RANKING weights in content-preferences.js (VR,
// hand-made axes, known artist, favourite artist, likes, 2D hentai) plus the
// tag scores.
//
// The EroScripts and FapTap scouts order their candidates by it
// (scripts/eroscripts-scout-lib.mjs re-exports it); the server scores every
// library scene by the same rules (crates/funsync-server/src/prefs/score.rs),
// so a scene ranks in the library as its post did in the scouting. Tag scores
// start from TAG_SCORE_GROUPS (creampie, riding, music, POV, monster, feet,
// FFM) and the user changes them per tag (`library.tagScores`, set from the
// web remote's Tags view); the favourite artist bonus is
// RANKING.favouriteArtist or the user's `library.favouriteArtistScore`
// (favourite-artists.js). Callers pass both in (`scoring`). Subtitles give
// back the negative scores of the SUBTITLE_OFFSET_TAGS (subtitleScore).

import {
  FEET_TAGS, FEET_TITLE, FFM_TAGS, FFM_TITLE, FLAT_HENTAI_TAGS, MONSTER_TAGS, MONSTER_TITLE, PMV_TAGS, PMV_TITLE, RANKING, SUBTITLE_OFFSET_TAGS,
  SUBTITLE_TAGS, TAG_SCORE_GROUPS, THREE_D_TAGS, THREE_D_TITLE, WEREWOLF_TOKEN,
} from './content-preferences.js';

/** Tag scores run from -TAG_SCORE_MAX to +TAG_SCORE_MAX in TAG_SCORE_STEP steps (server copy: prefs/score.rs). */
export const TAG_SCORE_MAX = 10;
export const TAG_SCORE_STEP = 0.5;

/** The key a tag's score is stored under: trimmed, lower case. */
export function tagKey(tag) {
  return typeof tag === 'string' ? tag.trim().toLowerCase() : '';
}

/**
 * `value` as a tag score: a finite number (or numeric string) rounded to the
 * nearest TAG_SCORE_STEP (halves up) and clamped to ±TAG_SCORE_MAX; null for
 * anything else.
 */
export function normalizeTagScore(value) {
  if (typeof value === 'string' && !value.trim()) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const stepped = Math.floor(n / TAG_SCORE_STEP + 0.5) * TAG_SCORE_STEP;
  return Math.min(TAG_SCORE_MAX, Math.max(-TAG_SCORE_MAX, stepped)) + 0;
}

/** Grouped tag → its TAG_SCORE_GROUPS entry. */
const GROUP_OF = new Map(TAG_SCORE_GROUPS.flatMap((g) => g.tags.map((t) => [tagKey(t), g])));

/** Every grouped tag's starting score (its group's). */
export const DEFAULT_TAG_SCORES = Object.freeze(Object.fromEntries([...GROUP_OF].map(([tag, g]) => [tag, g.score])));

/**
 * Every tag's score: DEFAULT_TAG_SCORES with the user's changes
 * (`library.tagScores`, an explicit 0 included) on top. Tags at 0 are left
 * out.
 *
 * @param {Object<string, number>} [tagScores] `library.tagScores`
 * @returns {Object<string, number>}
 */
export function effectiveTagScores(tagScores) {
  const out = { ...DEFAULT_TAG_SCORES };
  if (tagScores && typeof tagScores === 'object') {
    for (const [tag, value] of Object.entries(tagScores)) {
      const key = tagKey(tag);
      const score = normalizeTagScore(value);
      if (key && score !== null) out[key] = score;
    }
  }
  for (const key of Object.keys(out)) if (out[key] === 0) delete out[key];
  return out;
}

/**
 * A post's tag score, over its distinct tags (case-insensitive), each at its
 * effectiveTagScores score. A TAG_SCORE_GROUPS group counts once: its
 * highest positive plus its lowest negative score. A group marked `named`
 * also counts, at its first tag's score, when `named[group.named]` holds and
 * none of its tags is there (the title or first post names it).
 *
 * @param {string[]} tags
 * @param {Object<string, number>} [tagScores] `library.tagScores`
 * @param {{monster?: boolean, feet?: boolean, ffm?: boolean}} [named]
 */
export function tagScoreSum(tags, tagScores, named = {}) {
  const effective = effectiveTagScores(tagScores);
  const scoreOf = (key) => (Object.hasOwn(effective, key) ? effective[key] : 0);
  const groups = new Map();  // group → [highest positive, lowest negative]
  const count = (group, score) => {
    const [high, low] = groups.get(group) || [0, 0];
    groups.set(group, [Math.max(high, score), Math.min(low, score)]);
  };
  let sum = 0;
  for (const key of new Set((Array.isArray(tags) ? tags : []).map(tagKey))) {
    if (!key) continue;
    const score = scoreOf(key);
    const group = GROUP_OF.get(key);
    if (group) count(group, score);
    else sum += score;
  }
  for (const g of TAG_SCORE_GROUPS) {
    if (g.named && named[g.named] && !groups.has(g)) count(g, scoreOf(tagKey(g.tags[0])));
  }
  for (const [high, low] of groups.values()) sum += high + low;
  return sum;
}

/**
 * A post's tags that score (effectiveTagScores, non-zero), by tagKey: what
 * the tag part of its score is made of.
 *
 * @param {string[]} tags
 * @param {Object<string, number>} [tagScores] `library.tagScores`
 * @returns {Object<string, number>}
 */
export function postTagScores(tags, tagScores) {
  const effective = effectiveTagScores(tagScores);
  const out = {};
  for (const key of new Set((Array.isArray(tags) ? tags : []).map(tagKey))) {
    if (key && Object.hasOwn(effective, key)) out[key] = effective[key];
  }
  return out;
}

/**
 * True when a post (or saved candidate) counts in the TAG_SCORE_GROUPS group
 * called `name` the way candidateScore counts it: one of the group's tags,
 * or for a `named` group its title or the first-post flag saved with it.
 */
export function inTagGroup(c, name) {
  const group = TAG_SCORE_GROUPS.find((g) => g.name === name);
  if (!group) return false;
  const tags = new Set((Array.isArray(c?.tags) ? c.tags : []).map(tagKey));
  if (group.tags.some((t) => tags.has(tagKey(t)))) return true;
  return !!group.named && (lessPreferred(c)[group.named] || !!c[group.named]);
}

/** True when a post's tags or title name a monster (tentacles, werewolves, horse guys, orcs …). */
export function hasMonster({ tags = [], title = '' }) {
  return tags.some((t) => MONSTER_TAGS.has(t)) || MONSTER_TITLE.test(title) || WEREWOLF_TOKEN.test(title);
}

/** True when a post's tags or title are about feet (footjob, soles, toes …). */
export function hasFeet({ tags = [], title = '' }) {
  return tags.some((t) => FEET_TAGS.has(t)) || FEET_TITLE.test(title);
}

/** True when a post's tags or title say FFM (two women, one man). */
function hasFfm({ tags = [], title = '' }) {
  return tags.some((t) => FFM_TAGS.has(t)) || FFM_TITLE.test(title);
}

/**
 * The not-preferred themes a post names, by tags, title words and (when
 * given) its first post: a monster, feet, FFM. None keeps a post out; each
 * ranks it lower (its TAG_SCORE_GROUPS group).
 *
 * @param {{tags?: string[], title?: string, text?: string}} post
 */
export function lessPreferred({ tags = [], title = '', text = '' }) {
  const s = String(text || '');
  return {
    monster: hasMonster({ tags, title }) || MONSTER_TITLE.test(s) || WEREWOLF_TOKEN.test(s),
    feet: hasFeet({ tags, title }) || FEET_TITLE.test(s),
    ffm: hasFfm({ tags, title }) || FFM_TITLE.test(s),
  };
}

/**
 * True for 2D hentai: animation tags only hentai / 2d / anime, no 3D tag
 * (3d, sfm, vam, mmd, cgi, blender, koikatsu …) and no 3D / SFM / VaM / MMD
 * in the title. Such posts rank lower (RANKING.hentaiOnly).
 *
 * @param {{tags?: string[], title?: string}} post
 */
export function isHentaiOnly({ tags = [], title = '' }) {
  return tags.some((t) => FLAT_HENTAI_TAGS.has(t)) && !tags.some((t) => THREE_D_TAGS.has(t)) && !THREE_D_TITLE.test(title);
}

/**
 * The one rule for "hand-made twist", used by the score, the download order
 * and every count: one of the post's scenes scripts the `twist` axis by hand
 * (`scenes[].axes`, the scout's axis names). The twist is the device's one
 * axis besides stroke (FUNSR MINI), so other hand-made axes (roll, pitch,
 * surge, sway …) don't count: such a post is like a single-axis one. A packed
 * scene's axes aren't known until it is unpacked (`axes: []`), and a FapTap
 * candidate has no scenes: no twist.
 *
 * @param {{scenes?: {axes?: string[]}[]}} c a saved candidate
 */
export function hasHandmadeTwist(c) {
  return (c.scenes || []).some((sc) => (sc.axes || []).includes('twist'));
}

/**
 * True when a post (or saved candidate, or library scene) has subtitles: a
 * subtitle file (`subtitles` true, or one of its scenes lists some:
 * `scenes[].subtitles`, the scout's pairing) or one of SUBTITLE_TAGS.
 *
 * @param {{subtitles?: boolean, scenes?: {subtitles?: object[]}[], tags?: string[]}} c
 */
export function hasSubtitles(c) {
  return c?.subtitles === true
    || (c?.scenes || []).some((sc) => sc.subtitles?.length > 0)
    || (Array.isArray(c?.tags) ? c.tags : []).some((t) => SUBTITLE_TAGS.has(tagKey(t)));
}

/**
 * The `subtitles` part of the score: for a post with subtitles
 * (hasSubtitles), minus the sum of the negative scores of its
 * SUBTITLE_OFFSET_TAGS (each distinct tag at its effectiveTagScores score),
 * so subtitles cancel what those tags cost and nothing more: 0 without
 * subtitles, without such a tag, or when the user scores the tag 0 or up.
 *
 * @param {object} c see hasSubtitles
 * @param {Object<string, number>} [tagScores] `library.tagScores`
 */
export function subtitleScore(c, tagScores) {
  if (!hasSubtitles(c)) return 0;
  const effective = effectiveTagScores(tagScores);
  const tags = new Set((Array.isArray(c.tags) ? c.tags : []).map(tagKey));
  let lost = 0;
  for (const tag of new Set(SUBTITLE_OFFSET_TAGS.map(tagKey))) {
    if (tags.has(tag) && effective[tag] < 0) lost += effective[tag];
  }
  return 0 - lost;
}

/**
 * The RANKING part of the score (everything but the tags); higher downloads
 * first. A favourite gets `favouriteScore` (the favourite artist bonus) on top;
 * a hand-made twist gets RANKING.multiAxis. A VR PMV gets RANKING.vrPmv, a VR
 * video longer than RANKING.longVrMinutes loses RANKING.longVr (user,
 * 2026-12-14: long VR videos are the first to be deleted).
 */
export function scoreCandidate({ vr = false, artistInLibrary = false, handmadeTwist = false, likes = 0, hentaiOnly = false, favourite = false, favouriteScore = RANKING.favouriteArtist, pmv = false, lengthS = null }) {
  return (vr ? RANKING.vr : 0)
    + (artistInLibrary ? RANKING.artistInLibrary : 0)
    + (favourite ? favouriteScore : 0)
    + (handmadeTwist ? RANKING.multiAxis : 0)
    + Math.min(RANKING.likesMax, likes / RANKING.likesPer)
    - (hentaiOnly ? RANKING.hentaiOnly : 0)
    + (vr && pmv ? RANKING.vrPmv : 0)
    - (vr && lengthS > RANKING.longVrMinutes * 60 ? RANKING.longVr : 0);
}

/** A PMV / HMV / Cock Hero by its tags, title or the scout's `pmv` flag. */
export function isPmv(c) {
  return !!c.pmv || (c.tags || []).some((t) => PMV_TAGS.has(tagKey(t))) || PMV_TITLE.test(c.title || '');
}

/**
 * The video's length in seconds: `durationS` (SLR scenes, creator posts), `duration` (FapTap),
 * else the first scene's main script (`durationMs`) or listed video length; null when unknown.
 */
export function lengthSeconds(c) {
  const scene = c.scenes?.[0];
  const s = Number(c.durationS) || Number(c.duration) || (Number(scene?.durationMs) / 1000) || Number(scene?.video?.duration);
  return s > 0 ? s : null;
}

/**
 * Score of a saved candidate (either scout) or a library scene under the
 * current RANKING, tag scores and favourite artist bonus, from what the list
 * keeps, so a weight change reorders lists saved before it. A favourite
 * (`c.favourite`, a name) counts as an artist in the library plus the bonus.
 * The hand-made twist comes from its scenes' axes (hasHandmadeTwist), never
 * from a saved label. Monster / feet / FFM named outside the tags come from
 * its title or the first-post flags saved with it (`monster`, `feet`, `ffm`).
 * Subtitles add subtitleScore. Two decimals.
 *
 * @param {object} c
 * @param {{tagScores?: Object<string, number>, favouriteScore?: number}} [scoring]
 *   `library.tagScores` (the user's changes) and the favourite artist bonus
 *   (favourite-artists.js favouriteScore; RANKING.favouriteArtist when left out)
 */
export function candidateScore(c, { tagScores, favouriteScore = RANKING.favouriteArtist } = {}) {
  const named = lessPreferred(c);
  return +(scoreCandidate({
    vr: !!c.vr, artistInLibrary: !!(c.artistInLibrary || c.favourite), handmadeTwist: hasHandmadeTwist(c),
    likes: Number(c.likes) || 0, hentaiOnly: isHentaiOnly(c), favourite: !!c.favourite, favouriteScore,
    pmv: isPmv(c), lengthS: lengthSeconds(c),
  }) + tagScoreSum(c.tags, tagScores, {
    monster: named.monster || !!c.monster,
    feet: named.feet || !!c.feet,
    ffm: named.ffm || !!c.ffm,
  }) + subtitleScore(c, tagScores)).toFixed(2);
}
