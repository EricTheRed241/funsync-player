/**
 * @vitest-environment node
 * No DOM required — skips jsdom construction.
 */
// npm run eroscripts:scout — which free posts qualify, how a post's scripts
// pair with its video files, and the library source update
// (scripts/eroscripts-scout-lib.mjs). No forum, MEGA or pixeldrain: replies come from a faked forum.
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  screenTopic, hasExcludedText, scriptDurationMs, scoreCandidate, scriptParts, matchScore, planScenes,
  videoPreference, creatorFolder, sceneTitle, retitlePlan, remapPaths, downloadQueue, addLibrarySource, coreName, normName, sameVideo,
  emptyScoutState, normalizeScoutState, seenTopic, markTopic, listFeed, mergeCandidates, RULES_VERSION, needsJudging, pendingTopics, screenPick,
  staleTopicIds, autoFetchPick, feedProgress, notYetHeld, postInfo, topicsMissingInfo, addPostInfo, readSwipes, scoredCandidate,
  contentRuleBreak, isHentaiOnly, judgeFirstPost, lessPreferred, candidateScore, hasHandmadeTwist, isBlockedCreator, hasBlockedTag, namedSubtitleLanguages, markRuleBreaks,
  manualDownloads, manualListText, findLocalCopy, archiveScenes, unpackedScenes, isArchiveName, megaKeyOk, sceneNameOf, vrbangersSceneName, leaveOutSlr,
  scriptPreview, mainScriptOf, candidatesMissingPreview, HEAT_BINS, IMAGES_VERSION, creatorWants, nextFetchUnit, HOST_SLOTS, smallestFirstOnHost,
  megaBandwidthUntil, permanentFailure, pixeldrainFileId, withPixeldrainCaptcha, feedSince, scoutStatus,
  judgePost, topicReplies, replyNote, sceneSidecar, REPLY_CAP, imageUrl, imageFrom, withoutRetiredHosts, feedPage, ALL_FEEDS,
} from '../../scripts/eroscripts-scout-lib.mjs';
import { RateLimitedError, SessionExpiredError } from '../../scripts/eroscripts-sync-lib.mjs';
import { SLR_HOST } from '../../scripts/slr-host.mjs';
import { MIN_VIDEO_MS, RANKING, FEED_TAGS } from '../../shared/content-preferences.js';
import { DEFAULT_TAG_SCORES as D } from '../../shared/preference-score.js';

const topic = (tags, title = 'Some riding scene', id = 1) => ({ id, title, tags });
const files = (...names) => names.map((name) => ({ name, host: 'forum', url: `https://x/${encodeURIComponent(name)}` }));
const vids = (...names) => names.map((name) => ({ name, size: 1e8, host: 'mega' }));

describe('screenTopic', () => {
  it.each([
    ['loli tag', topic(['animation', 'loli'])],
    ['shota tag', topic(['hentai', 'shota'])],
    ['furry tag', topic(['animation', 'furry'])],
    ['anthro tag', topic(['vam', 'anthro'])],
    ['furry in the title', topic(['animation', 'pmv'], '[LKYU] SAVAGE - Furry PMV Contest')],
    ['futanari tag', topic(['hentai', 'futanari'])],
    ['hyphenated futa tag', topic(['animation', 'futa-on-female'])],
    ['futa in the title', topic(['3d'], '[Multi-axis] Futa Elf Riding')],
  ])('never accepts %s', (_, t) => {
    expect(screenTopic(t)).toEqual({ ok: false, reason: 'excluded' });
  });

  it('takes monster and feet posts, favourites too; they only rank lower', () => {
    expect(screenTopic(topic(['sfm', 'riding'], 'Solace2K - Mercy X Horseguy'), { favourites: ['Solace2K'] })).toMatchObject({ ok: true, favourite: 'Solace2K' });
    expect(screenTopic(topic(['animation', 'riding', 'footjob']))).toMatchObject({ ok: true });
    expect(screenTopic(topic(['sfm', 'sex'], '触手 セックス'))).toMatchObject({ ok: true });
  });

  it('takes animated posts, including AI-generated video, and POV or VR live action alike', () => {
    expect(screenTopic(topic(['animation', 'ai-video']))).toMatchObject({ ok: true, live: false });
    expect(screenTopic(topic(['animation', 'real', 'vr']))).toMatchObject({ ok: true, live: true });
    expect(screenTopic(topic(['pov', 'blowjob', 'doggy']))).toMatchObject({ ok: true, live: true });
  });

  it('turns down flat live action only when it shows it is not POV; POV, VR, favourites and picks pass', () => {
    const favourites = ['Candy Love'];
    expect(screenTopic(topic(['real', 'vaginal'], 'Jane rides'))).toMatchObject({ ok: true, live: true });
    expect(screenTopic(topic(['real', 'non-pov', 'vaginal'], 'Jane rides')).reason).toBe('live-not-pov');
    expect(screenTopic(topic(['pmv', 'real'], '[Bastati] Yuria Boss Battle 1'), { creators: ['bastati'] }).reason).toBe('live-not-pov');
    expect(screenTopic(topic(['real', 'vaginal'], 'Riding Compilation')).reason).toBe('live-not-pov');
    expect(screenTopic(topic(['real', 'compilation', 'vaginal'], 'Jane rides')).reason).toBe('live-not-pov');
    expect(screenTopic(topic(['real', 'vaginal'], 'Cock Hero Jane')).reason).toBe('live-not-pov');
    expect(screenTopic(topic(['real', 'pmv', 'riding'], 'Candy Love PMV'), { favourites })).toMatchObject({ ok: true, favourite: 'Candy Love' });
    expect(screenTopic(topic(['real', 'pmv', 'male-pov', 'riding']))).toMatchObject({ ok: true });
    expect(screenTopic(topic(['real', 'vr', 'pmv', 'riding']))).toMatchObject({ ok: true, vr: true });
    expect(screenTopic(topic(['real', 'pmv', 'riding'], 'Povertyline')).reason).toBe('live-not-pov');
    expect(screenTopic(topic(['animation', 'pmv', 'riding']))).toMatchObject({ ok: true, live: false });
    expect(screenPick(topic(['real', 'pmv', 'vaginal'], 'Jane rides'))).toMatchObject({ ok: true, picked: true });
  });

  it('judges a post from the real feed like any other: POV with a video is a candidate, flat non-POV is turned down', () => {
    // The scan's passes in order: listed topic, first post, then the post's files (a scene = a candidate).
    const pov = topic(['real', 'pov', 'blowjob'], 'Jane Doe - Morning POV');
    expect(screenTopic(pov)).toMatchObject({ ok: true, live: true, vr: false });
    expect(judgeFirstPost(pov, 'Script for her morning scene. Video on MEGA.')).toMatchObject({ ok: true });
    expect(planScenes({ scripts: files('Jane Doe - Morning POV.funscript'), videos: vids('Jane Doe - Morning POV.mp4') }).scenes).toHaveLength(1);
    // Carrying `real` alone, or no animation tag at all, turns nothing down.
    expect(screenTopic(topic(['real']))).toMatchObject({ ok: true, live: true });
    expect(screenTopic(topic(['blowjob', 'riding']))).toMatchObject({ ok: true, live: true });
    expect(screenTopic(topic(['real', 'non-pov', 'blowjob'], 'Jane Doe - Morning'))).toEqual({ ok: false, reason: 'live-not-pov' });
    expect(screenTopic(topic(['real', 'no-pov', 'blowjob'], 'Candy Love - Morning'), { favourites: ['Candy Love'] })).toMatchObject({ ok: true, favourite: 'Candy Love' });
  });

  it('finds a favourite named in the title or a tag', () => {
    const favourites = ['Candy Love', 'NoFaceGirl'];
    expect(screenTopic(topic(['real', 'pov'], 'Candy Love rides POV'), { favourites })).toMatchObject({ ok: true, live: true, favourite: 'Candy Love' });
    expect(screenTopic(topic(['real', 'pov', 'nofacegirl'], 'Reverse cowgirl'), { favourites })).toMatchObject({ favourite: 'NoFaceGirl' });
    expect(screenTopic(topic(['real', 'pov', 'vaginal'], 'Candy Lovers'), { favourites })).toMatchObject({ ok: true, favourite: null });
  });

  it('knows a music post by a creator already in the library', () => {
    const t = topic(['pmv', 'real', 'pov'], '[Multi-axis] [Bastati] Yuria Boss Battle 1');
    expect(screenTopic(t, { creators: ['bastati'] })).toMatchObject({ ok: true, music: true, vr: false, artist: 'bastati' });
    expect(screenTopic(t, { creators: [] })).toMatchObject({ ok: true, artist: null });
  });

  it('skips posts the library already links or whose scene folder it has', () => {
    expect(screenTopic(topic(['animation'], 'X', 7), { knownTopics: new Set([7]) }).reason).toBe('known');
    expect(screenTopic(topic(['animation'], 'Fap Hero - Fantasy Play'), { sceneNames: ['fap hero fantasy play'] }).reason).toBe('in-library');
  });

  it('counts a library scene only for a title that says which video it is, by whole words', () => {
    const scenes = { sceneNames: ['agapilord bad', 'theobrobine fap hero', 'tifa lockhart ridings', 'jjulez work that body'] };
    expect(screenTopic(topic(['animation'], 'Bad'), scenes).ok).toBe(true);
    expect(screenTopic(topic(['animation'], 'Fap Hero'), scenes).ok).toBe(true);
    expect(screenTopic(topic(['animation'], '🔥🔥🔥'), scenes).ok).toBe(true);
    expect(screenTopic(topic(['animation'], 'Tifa Lockhart Riding'), scenes).ok).toBe(true);
    expect(screenTopic(topic(['animation'], '[Funscript] JJULEZ - Work That Body'), scenes).reason).toBe('in-library');
    expect(screenTopic(topic(['animation'], 'Agapilord - Bad (HMV)'), { sceneNames: ['agapilord bad'] }).reason).toBe('in-library');
  });

  it('turns down posts tagged sfw or non-porn as excluded, and takes posts without sex tags or words', () => {
    expect(screenTopic(topic(['animation', 'sfw'])).reason).toBe('excluded');
    expect(screenTopic(topic(['animation', 'dance', 'non-porn', 'riding'])).reason).toBe('excluded');
    expect(screenTopic(topic(['animation', 'titjob'], 'Rio Paizuri'))).toMatchObject({ ok: true });
    expect(screenTopic(topic(['sr6', 'multi-axis', 'animation', 'non-vr', 'straight'], '(Multi-Axis) Harry pxxter'))).toMatchObject({ ok: true });
  });

  it('marks 2D-hentai-only posts so they rank lower', () => {
    expect(screenTopic(topic(['animation', 'hentai', 'vaginal']))).toMatchObject({ ok: true, hentaiOnly: true });
    expect(screenTopic(topic(['3d', 'hentai', 'vaginal']))).toMatchObject({ ok: true, hentaiOnly: false });
  });
});

describe('lessPreferred and the monster / feet / FFM penalty', () => {
  it.each([
    ['monster tag', { tags: ['tentacle'] }, { monster: true, feet: false }],
    ['horse-cock tag', { tags: ['horse-cock'] }, { monster: true, feet: false }],
    ['horse guy in the title', { title: 'Solace2K - Mercy X Horseguy' }, { monster: true, feet: false }],
    ['WW (werewolf) in the title', { title: '2B X WW - BJ' }, { monster: true, feet: false }],
    ['orcs in the title', { title: 'Elf captured by orcs' }, { monster: true, feet: false }],
    ['tentacles in Japanese', { title: '触手 セックス' }, { monster: true, feet: false }],
    ['footjob tag', { tags: ['footjob'] }, { monster: false, feet: true }],
    ['feet in the title', { title: 'Tifa feet and riding' }, { monster: false, feet: true }],
    ['a werewolf and soles in the first post', { title: 'X', text: 'a werewolf licks her soles' }, { monster: true, feet: true }],
    ['succubi, demons, elves and lookalike words', { title: 'Succubus demon elf at the Orchid trolley, Footloose Ww' }, { monster: false, feet: false }],
    ['ffm tag', { tags: ['threesome', 'ffm'] }, { monster: false, feet: false, ffm: true }],
    ['FFM in the title', { title: 'Tifa and Aerith - FFM Threesome' }, { monster: false, feet: false, ffm: true }],
    ['FFM in the first post, not a plain threesome or a word containing it', { tags: ['threesome'], title: 'Staffmeeting', text: 'an ffm scene' }, { monster: false, feet: false, ffm: true }],
  ])('spots %s', (_, post, expected) => {
    expect(lessPreferred(post)).toEqual({ ffm: false, ...expected });
  });

  it('leaves a plain threesome and words containing ffm alone', () => {
    expect(lessPreferred({ tags: ['threesome'], title: 'Staffmeeting' }).ffm).toBe(false);
  });

  it('ranks a monster, feet and FFM lower by their tag-score groups, each once, and they add up', () => {
    const base = { title: 'Tracer rides', tags: ['animation', 'riding'], likes: 20, scenes: [{ axes: ['twist'] }] };
    const plain = candidateScore(base);
    expect([D.monster, D.feet, D.ffm].every((s) => s < 0)).toBe(true);
    expect(candidateScore({ ...base, tags: [...base.tags, 'tentacle'] })).toBe(plain + D.tentacle);
    expect(candidateScore({ ...base, title: 'Tracer rides - footjob' })).toBe(plain + D.footjob);
    expect(candidateScore({ ...base, tags: [...base.tags, 'ffm'] })).toBe(plain + D.ffm);
    expect(candidateScore({ ...base, ffm: true })).toBe(plain + D.ffm);
    expect(candidateScore({ ...base, tags: [...base.tags, 'werewolf', 'feet'] })).toBe(plain + D.werewolf + D.feet);
    expect(candidateScore({ ...base, tags: [...base.tags, 'werewolf', 'feet', 'ffm'] })).toBe(plain + D.werewolf + D.feet + D.ffm);
    expect(candidateScore({ ...base, title: 'Werewolf footjob', tags: [...base.tags, 'werewolf', 'feet'] })).toBe(plain + D.werewolf + D.feet);
    expect(candidateScore({ ...base, monster: true })).toBe(plain + D.monster);
  });
});

describe('blocked creators', () => {
  it('matches a blocked name in the title, as poster or artist, whatever its case, spacing or brackets', () => {
    expect(isBlockedCreator({ title: '[AidenHet] Rina - Lesson In Restraint' })).toBe(true);
    expect(isBlockedCreator({ title: 'Ganyu by aiden het (VR)' })).toBe(true);
    expect(isBlockedCreator({ title: 'Some scene', author: 'Aidenhet' })).toBe(true);
    expect(isBlockedCreator({ title: 'Some scene', performers: ['AIDENHET'] })).toBe(true);
    expect(isBlockedCreator({ title: 'Aiden - Het Party', author: 'Aiden' })).toBe(true);
    expect(isBlockedCreator({ title: 'Aiden rides', author: 'Hetty' })).toBe(false);
  });

  it('keeps blocked posts out of new scans, picks and saved lists', () => {
    expect(screenTopic(topic(['sfm', 'riding'], '[AidenHet] Belle and Zhu Yuan - Movie Night')).reason).toBe('blocked');
    expect(screenPick(topic(['sfm', 'riding'], '[AidenHet] Belle'), {}).reason).toBe('blocked');
    const c = (id, title, author) => ({ id, title, author, tags: ['sfm', 'riding'], score: 1, scenes: [{ axes: ['twist'] }] });
    expect(contentRuleBreak(c(1, 'Mavuika and Xilonen', 'AidenHet'))).toBe('blocked');
    expect(downloadQueue([c(1, '[AidenHet] Mavuika', 'x'), c(2, 'Tracer rides', 'y'), c(3, 'Kafka', 'aidenhet')]).map((x) => x.id)).toEqual([2]);
  });
});

describe('blocked tags (MMD)', () => {
  it('blocks the mmd tag and MMD as a title word, not words containing it', () => {
    expect(hasBlockedTag({ tags: ['mmd', 'riding'] })).toBe(true);
    expect(hasBlockedTag({ tags: ['3d'], title: '[MMD] Idol - Reine' })).toBe(true);
    expect(hasBlockedTag({ tags: ['3d'], title: 'Bengugu MMD - 2 Phut Hon HMV' })).toBe(true);
    expect(hasBlockedTag({ tags: ['3d', 'mmd-like'], title: 'Hammdock riding' })).toBe(false);
  });

  it('keeps MMD posts out of new scans, picks and saved lists', () => {
    expect(screenTopic(topic(['mmd', 'riding'], 'Hu Tao rides')).reason).toBe('blocked');
    expect(screenPick(topic(['3d', 'riding'], 'MMD Hu Tao rides'), {}).reason).toBe('blocked');
    const c = (id, title, tags) => ({ id, title, author: 'x', tags, score: 1, scenes: [{ axes: ['twist'] }] });
    expect(downloadQueue([c(1, 'Reine dance sex', ['mmd', 'sex']), c(2, 'Tracer rides', ['sfm', 'riding'])]).map((x) => x.id)).toEqual([2]);
  });

  it('blocks dildo riding by tag or dildo as a title word', () => {
    expect(screenTopic(topic(['real', 'riding'], 'Dildo Ride [Cinemasian] [Multi-Axis]')).reason).toBe('blocked');
    expect(screenTopic(topic(['real', 'dildo-riding', 'pov'], 'Fit girl rides')).reason).toBe('blocked');
    expect(screenPick(topic(['real', 'riding'], 'Riding Dildos POV'), {}).reason).toBe('blocked');
    expect(hasBlockedTag({ tags: ['animation', 'riding'], title: 'Mercy rides Reaper' })).toBe(false);
  });
});

describe('contentRuleBreak', () => {
  it('names the rule a post or saved candidate breaks, by its tags and title; monsters, feet and non-sex acts break none', () => {
    expect(contentRuleBreak({ tags: ['sfm', 'riding'], title: 'Solace2K - Mercy X Horseguy' })).toBeNull();
    expect(contentRuleBreak({ tags: ['animation', 'footjob', 'vaginal'], title: 'X' })).toBeNull();
    expect(contentRuleBreak({ tags: ['animation', 'blowjob'], title: 'X' })).toBeNull();
  });

  it('drops a saved flat live music compilation that is not POV from the queue, unless a favourite, VR or picked', () => {
    const c = (id, extra) => ({ id, title: 'Candy Love PMV', author: 'x', tags: ['real', 'riding'], score: 1, scenes: [{ axes: ['twist'] }], live: true, ...extra });
    expect(contentRuleBreak(c(1))).toBe('live-not-pov');
    expect(contentRuleBreak(c(2, { vr: true }))).toBeNull();
    expect(contentRuleBreak(c(3, { tags: ['real', 'riding', 'pov'] }))).toBeNull();
    expect(contentRuleBreak(c(4, { picked: true }))).toBeNull();
    expect(contentRuleBreak(c(5, { title: 'Jane rides' }))).toBeNull();
    expect(downloadQueue([c(1), c(2, { vr: true }), c(4, { picked: true })]).map((x) => x.id).sort()).toEqual([2, 4]);
  });

  it('judges a saved candidate by the current favourites: a removed favourite loses the exemption', () => {
    const c = { id: 1, title: 'TheChillPanda - Aidra Fox PMV', author: 'x', tags: ['real', 'riding'], score: 1, scenes: [{ axes: ['twist'] }], live: true, favourite: 'TheChillPanda' };
    expect(downloadQueue([c], {}, ['TheChillPanda']).map((x) => x.id)).toEqual([1]);
    expect(downloadQueue([c], {}, ['Candy Love'])).toEqual([]);
  });
});

describe('JAV VR: only with a creampie and English subtitles', () => {
  const video = { name: 'sivr-204-2.mp4' };
  /** A judged JAV VR post with a creampie; `langs`: its subtitle files' languages ('' = the name gives none). */
  const jav = (id, extra = {}, ...langs) => ({
    id, title: 'SIVR-204 Part 2 - Aoi', author: 'x', tags: ['real', 'vr', 'jav-vr', 'creampie'], live: true, vr: true, likes: 0,
    scenes: [{ axes: [], video, ...(langs.length ? { subtitles: langs.map((lang) => ({ name: `sivr-204-2${lang && `.${lang}`}.srt`, lang })) } : {}) }],
    ...extra,
  });

  it('turns down a listed VR post tagged jav or jav-vr without a creampie before reading it; with one, its files decide', () => {
    expect(screenTopic(topic(['real', 'vr', 'jav', 'blowjob'], 'Aoi rides'))).toEqual({ ok: false, reason: 'jav-vr' });
    expect(screenTopic(topic(['real', 'vr', 'jav-vr'], 'Aoi rides')).reason).toBe('jav-vr');
    expect(screenTopic(topic(['real', 'vr', 'jav-vr', 'creampie'], 'Aoi rides'))).toMatchObject({ ok: true, vr: true });
    expect(screenTopic(topic(['real', 'vr', 'jav', 'anal-creampie'], 'Aoi rides'))).toMatchObject({ ok: true });
  });

  it('catches a JAV code in the title of a VR post without a jav tag', () => {
    for (const title of ['3dsvr-1786-minamo', 'Fc2-1476760-3', 'FC2-PPV-4823971 POV cowgirl', 'Hikaru Nagi SIVR-310 part3 (4K and 8K VR)', '[URVRSP-184-1 Hana Shirato] My childhood friend',
      'VRKM-1422-part3(8K)', 'Airi Suzumura - ABP-554 - Fucked At The Hospital', 'hhd800.com@savr00539.part1']) {
      expect(screenTopic(topic(['real', 'vr', 'japanese', 'asian'], title)).reason, title).toBe('jav-vr');
    }
  });

  it('leaves Western VR alone: Asian performers, encode words, years and studio numbers are no JAV code', () => {
    for (const title of ['SLR RealJamVR - Lulu Chu & Marica Hase - Asian Stepfamily Pay Off Debt', 'Emily Bloom - Not Wicked But Nice - Part 6 - Loft VR180', 'VR 180 - Emily Bloom - Part 4',
      'CzechVR 721 - Tonight\'s Entertainment', 'Jessie Saint - Ripped Tights 2 (SLR 2021)', 'Niwa Shizuka - Sweet Dreams (MigotoVR 2024)', 'VR3000: I Demand to Speak to the Manager',
      'Dakota Tyler - In Full Swing (MKX-200, VR-180, 8K-60)', '(CS-FREE-0110) Lyriel LR-180']) {
      expect(screenTopic(topic(['real', 'vr', 'asian', 'japanese', 'censored'], title)), title).toMatchObject({ ok: true });
    }
    expect(contentRuleBreak({ title: 'VRBangers - Lulu Chu - Little Asian Brat', tags: ['real', 'vr', 'asian'], live: true, vr: true, scenes: [{ video }] })).toBeNull();
  });

  it('leaves flat JAV, animation tagged jav and a PMV of JAV clips alone', () => {
    expect(screenTopic(topic(['real', 'jav', 'japanese', 'pov'], 'SSIS-123 Aoi'))).toMatchObject({ ok: true, vr: false });
    expect(contentRuleBreak({ ...jav(1), vr: false, tags: ['real', 'jav', 'pov'] })).toBeNull();
    expect(screenTopic(topic(['animation', 'vr', 'jav', 'hentai'], '[ELA-005] Vivian'))).toMatchObject({ ok: true, live: false });
    expect(screenTopic(topic(['real', 'vr', 'jav', 'pmv'], 'BANG BANG (JAV + KPOP)'))).toMatchObject({ ok: true });
    expect(screenTopic(topic(['real', 'vr', 'jav'], '[pmv] NAYEON POP KPOP JAV PMV'))).toMatchObject({ ok: true });
  });

  it('judges a read post or saved candidate by its creampie and its subtitle files', () => {
    expect(contentRuleBreak(jav(1, { tags: ['real', 'vr', 'jav', 'blowjob'] }, 'en'))).toBe('jav-vr');
    expect(contentRuleBreak(jav(2))).toBe('jav-vr');
    expect(contentRuleBreak(jav(3, {}, 'en'))).toBeNull();
    expect(contentRuleBreak(jav(4, {}, 'ko', 'en'))).toBeNull();
    expect(contentRuleBreak(jav(5, {}, 'ko'))).toBe('jav-vr');
    expect(contentRuleBreak(jav(6, {}, 'ko', 'zh', 'ja'))).toBe('jav-vr');
    expect(contentRuleBreak(jav(7, { tags: ['real', 'vr', 'creampie'], title: '3dsvr-1786-minamo' }))).toBe('jav-vr');
  });

  it('takes a subtitle file of unknown language for English unless the post names another language', () => {
    expect(contentRuleBreak(jav(1, {}, ''))).toBeNull();
    expect(contentRuleBreak(jav(2, {}, '', 'ko'))).toBeNull();
    expect(contentRuleBreak(jav(3, { title: 'SIVR-204 Part 2 [KOR Sub]' }, ''))).toBe('jav-vr');
    expect(contentRuleBreak(jav(4, { title: 'SIVR-204-2 Aoi / Decensored / ENG&KOR&CHN Sub' }, ''))).toBeNull();
    // What the first post said about its subtitles when the post was judged.
    expect(contentRuleBreak(jav(5, { subtitleLanguages: ['ko'] }, ''))).toBe('jav-vr');
    expect(contentRuleBreak(jav(6, { subtitleLanguages: ['ko', 'en'] }, ''))).toBeNull();
    // The forum's subtitles tag with no file read: unknown language too.
    expect(contentRuleBreak(jav(7, { tags: ['real', 'vr', 'jav-vr', 'creampie', 'subtitles'] }))).toBeNull();
    expect(contentRuleBreak(jav(8, { tags: ['real', 'vr', 'jav-vr', 'creampie', 'subtitles'], title: 'SIVR-204 (KR Sub)' }))).toBe('jav-vr');
    expect(contentRuleBreak(jav(9, { tags: ['real', 'vr', 'jav-vr', 'creampie', 'subtitles'] }, 'ko'))).toBe('jav-vr');
  });

  it('names the languages a title or a first post gives for its subtitles', () => {
    expect(namedSubtitleLanguages('[SIVR-471【VR】Part A (8K) | DECENSORED | ENG Subtitles + CUM COUNTDOWN]')).toEqual(['en']);
    expect(namedSubtitleLanguages('Ibuki Aoi MDVR-280 part1 (4K and 8K VR) Eng,Kor Subtitle included')).toEqual(['en', 'ko']);
    expect(namedSubtitleLanguages('[BMBBVR-022-3 Kaho Imai] Santa Cowgirl / 2D / ENG&KOR&CHN Sub')).toEqual(['en', 'ko', 'zh']);
    expect(namedSubtitleLanguages('KAVR-135 Ichika Matsumoto [JAV] +Subtitles')).toEqual([]);
    expect(namedSubtitleLanguages('Hot Japanese Subway Ride (Incl. Subtitles) - Nene')).toEqual([]);
    expect(namedSubtitleLanguages('Subtitles: English and Korean. Japanese srt on request, make it subtle.', { text: true })).toEqual(['en', 'ko', 'ja']);
    expect(namedSubtitleLanguages('I will sub it later, it subs fine', { text: true })).toEqual([]);
  });

  it('holds favourites and picks to the rule; only a post already swiped right or wanted is let through', () => {
    const t = topic(['real', 'vr', 'jav-vr'], 'Candy Love - SIVR-204');
    expect(screenTopic(t, { favourites: ['Candy Love'] }).reason).toBe('jav-vr');
    expect(screenPick(t, {}).reason).toBe('jav-vr');
    expect(screenPick(t, { wanted: true })).toMatchObject({ ok: true, picked: true });
    expect(contentRuleBreak(jav(1, { picked: true, favourite: 'Candy Love' }))).toBe('jav-vr');
    expect(contentRuleBreak(jav(1), true)).toBeNull();
  });

  it('drops a waiting post that breaks the rule when the saved list is loaded, keeps a right-swiped one, and renames the dropped verdict', () => {
    const plain = { id: 4, title: 'Tracer rides', tags: ['sfm', 'riding'], likes: 0, scenes: [{ video: { name: 'tracer.mp4' } }] };
    const saved = [jav(1), jav(2), jav(3, {}, 'en'), plain];
    const dropped = {};
    const merged = mergeCandidates(saved, [], () => false, new Set(), {}, undefined, { wanted: new Set([2]), dropped });
    expect(merged.map((x) => x.id).sort()).toEqual([2, 3, 4]);
    expect(dropped).toEqual({ 'jav-vr': [1] });
    expect(downloadQueue(saved, {}, undefined, new Set([2])).map((x) => x.id).sort()).toEqual([2, 3, 4]);
    expect(downloadQueue(saved).map((x) => x.id).sort()).toEqual([3, 4]);

    const state = emptyScoutState();
    markTopic(state, 1, 'candidate', 0, RULES_VERSION - 1, { title: 'SIVR-204 Part 2 - Aoi' });
    expect(markRuleBreaks(state, dropped, 5000)).toBe(1);
    expect(state.topics[1]).toMatchObject({ verdict: 'jav-vr', rules: RULES_VERSION - 1, title: 'SIVR-204 Part 2 - Aoi' });
    // Still under the old rules: a feed that lists it has it judged again, files and all.
    expect(needsJudging(state, { id: 1 })).toBe(true);
    expect(markRuleBreaks(state, dropped)).toBe(0);
  });
});

describe('Pornhub posts: only with a focus theme', () => {
  const on = (host, title = 'Step sis rides') => ({ axes: [], video: { name: `${host}.mp4`, host, title } });
  /** A judged post whose scenes' videos are on `hosts`. */
  const post = (id, tags, title, hosts = ['pornhub'], extra = {}) => ({ id, title, author: 'x', tags, live: true, vr: false, likes: 0, scenes: hosts.map((h) => on(h)), ...extra });

  it('turns down a post with only Pornhub videos and no theme: POV, VR or riding alone are not enough', () => {
    expect(contentRuleBreak(post(1, ['real', 'pov'], 'Lana rides POV'))).toBe('pornhub-off-focus');
    expect(contentRuleBreak(post(2, ['real', 'pov', 'vr', 'reverse-cowgirl'], 'Lana rides', ['pornhub', 'pornhub'], { vr: true }))).toBe('pornhub-off-focus');
  });

  it('takes one with creampie, PMV / HMV or Cock Hero in its tags, its title or a video\'s Pornhub title', () => {
    expect(contentRuleBreak(post(1, ['real', 'pov', 'creampie'], 'Lana rides'))).toBeNull();
    expect(contentRuleBreak(post(2, ['real', 'pov'], 'Lana rides - POV creampie'))).toBeNull();
    expect(contentRuleBreak(post(3, ['real', 'pov', 'pmv'], 'Lana POV edit'))).toBeNull();
    expect(contentRuleBreak(post(4, ['animation', 'pov'], 'Cock Hero - Sunset', ['pornhub'], { live: false }))).toBeNull();
    expect(contentRuleBreak(post(5, ['animation', 'pov'], 'Fap Hero Era R5', ['pornhub'], { live: false }))).toBeNull();
    expect(contentRuleBreak({ ...post(6, ['real', 'pov'], 'Lana rides'), scenes: [on('pornhub', 'Lana rides POV squirt & creampie')] })).toBeNull();
  });

  it('leaves a post with a video on another host alone, whatever its themes', () => {
    expect(contentRuleBreak(post(1, ['real', 'pov'], 'Lana rides', ['pornhub', 'mega']))).toBeNull();
    expect(contentRuleBreak(post(2, ['real', 'pov'], 'Lana rides', ['mega']))).toBeNull();
  });

  it('holds favourites and picks to it, drops a waiting post at load and keeps one already swiped right', () => {
    expect(contentRuleBreak(post(1, ['real', 'pov'], 'Candy Love rides', ['pornhub'], { picked: true, favourite: 'Candy Love' }))).toBe('pornhub-off-focus');
    const saved = [post(1, ['real', 'pov'], 'Lana rides'), post(2, ['real', 'pov'], 'Mia rides'), post(3, ['real', 'pov', 'creampie'], 'Ava rides'), post(4, ['real', 'pov'], 'Zoe rides', ['pornhub', 'mega'])];
    const dropped = {};
    const merged = mergeCandidates(saved, [], () => false, new Set(), {}, undefined, { wanted: new Set([2]), dropped });
    expect(merged.map((x) => x.id).sort()).toEqual([2, 3, 4]);
    expect(dropped).toEqual({ 'pornhub-off-focus': [1] });
    expect(downloadQueue(saved, {}, undefined, new Set([2])).map((x) => x.id).sort()).toEqual([2, 3, 4]);
  });
});

describe('judgeFirstPost', () => {
  it('turns down a first post naming excluded content; monster / feet / FFM words only flag it; no sex word needed', () => {
    expect(judgeFirstPost({ tags: ['animation', 'riding'], title: 'X' }, 'a loli edit')).toEqual({ ok: false, reason: 'excluded' });
    expect(judgeFirstPost({ tags: ['animation', 'riding'], title: 'X' }, 'with tentacles')).toEqual({ ok: true, monster: true, feet: false, ffm: false });
    expect(judgeFirstPost({ tags: ['animation', 'riding'], title: 'X' }, 'soles and toes')).toEqual({ ok: true, monster: false, feet: true, ffm: false });
    expect(judgeFirstPost({ tags: ['animation', 'vaginal'], title: 'X' }, 'an FFM threesome')).toEqual({ ok: true, monster: false, feet: false, ffm: true });
    expect(judgeFirstPost({ tags: ['animation', 'straight'], title: '(Multi-Axis) Harry pxxter' }, 'harry potter, hermione granger, draco malfoy'))
      .toEqual({ ok: true, monster: false, feet: false, ffm: false });
  });
});

describe('isHentaiOnly', () => {
  it('is 2D hentai: hentai / 2d / anime with nothing 3D in tags or title', () => {
    expect(isHentaiOnly({ tags: ['animation', 'hentai'], title: 'X' })).toBe(true);
    expect(isHentaiOnly({ tags: ['2d', 'riding'], title: 'X' })).toBe(true);
    expect(isHentaiOnly({ tags: ['hentai', 'koikatsu'], title: 'X' })).toBe(false);
    expect(isHentaiOnly({ tags: ['hentai', 'animation'], title: '[SFM] X' })).toBe(false);
    expect(isHentaiOnly({ tags: ['animation', '3d'], title: 'X' })).toBe(false);
  });
});

describe('scriptDurationMs', () => {
  it('is the last action time, so a 1:49 script is under the 1:50 minimum', () => {
    expect(scriptDurationMs({ actions: [{ at: 0, pos: 0 }, { at: 109_000, pos: 90 }, { at: 120, pos: 10 }] })).toBe(109_000);
    expect(scriptDurationMs({ actions: [{ at: 109_000 }] })).toBeLessThan(MIN_VIDEO_MS);
    expect(scriptDurationMs({ actions: [{ at: 110_000 }] })).not.toBeLessThan(MIN_VIDEO_MS);
    expect(scriptDurationMs({})).toBe(0);
  });
});

describe('hasExcludedText', () => {
  it('matches whole words only', () => {
    expect(hasExcludedText('a lolicon edit')).toBe(true);
    expect(hasExcludedText('Furry/anthro pack')).toBe(true);
    expect(hasExcludedText('shotgun lollipop anthropology')).toBe(false);
    expect(hasExcludedText('Futaba Sakura (Persona 5)')).toBe(false);
  });
});

describe('scoreCandidate', () => {
  it('caps likes', () => {
    expect(scoreCandidate({ likes: 10_000 })).toBe(RANKING.likesMax);
  });

  it('ranks a 2D-hentai-only post lower', () => {
    const post = { vr: true, likes: 40 };
    expect(scoreCandidate({ ...post, hentaiOnly: true })).toBe(scoreCandidate(post) - RANKING.hentaiOnly);
  });

  it('gives the hand-made twist bonus', () => {
    expect(scoreCandidate({ handmadeTwist: true })).toBe(RANKING.multiAxis);
    expect(scoreCandidate({})).toBe(0);
  });

  it('ranks VR PMVs up and VR videos over 30 minutes down; flat ones as before', () => {
    const s = (c) => candidateScore({ likes: 0, tags: [], title: 'Scene', ...c });
    // The same cases as slr-scout's score.rs `vr_pmvs_and_long_vr_match_candidate_score`.
    expect(s({ vr: true, title: 'Miss Lexa - Cock-Hero 3', durationS: 900 })).toBe(7);
    expect(s({ vr: true, tags: ['pmv'] })).toBe(7 + D.pmv);
    expect(s({ vr: false, title: 'Hypno PMV' })).toBe(0);
    expect(s({ vr: true, title: 'PMVision' })).toBe(3);
    expect(s({ vr: true, durationS: 1801 })).toBe(-1);
    expect(s({ vr: true, durationS: 1800 })).toBe(3);
    expect(s({ vr: false, duration: 3600 })).toBe(0);
    // An EroScripts post: its first scene's main script; FapTap: `duration`.
    expect(s({ vr: true, scenes: [{ durationMs: 2_400_000 }, { durationMs: 60_000 }] })).toBe(-1);
    expect(s({ vr: true, duration: 2400, music: true, title: 'PMV mix' })).toBe(3);
  });
});

describe('hand-made twist (the one axis that counts)', () => {
  const post = (scenes, extra = {}) => ({ id: 1, title: 'Tracer rides', tags: ['animation', 'riding'], likes: 20, vr: true, scenes, ...extra });
  const single = post([{ axes: [] }]);

  it('finds a twist among any scene\'s hand-made axes, and nothing else', () => {
    expect(hasHandmadeTwist(post([{ axes: [] }, { axes: ['roll', 'twist'] }]))).toBe(true);
    for (const scenes of [[{ axes: [] }], [{ axes: ['roll', 'pitch', 'surge', 'sway'] }], [{ packed: true, axes: [] }], [{}], []]) {
      expect(hasHandmadeTwist(post(scenes))).toBe(false);
    }
    // A FapTap candidate has no scenes.
    expect(hasHandmadeTwist({ id: 'x', tags: [] })).toBe(false);
  });

  it('gives the bonus to a post with a hand-made twist', () => {
    expect(candidateScore(post([{ axes: ['twist'] }]))).toBe(candidateScore(single) + RANKING.multiAxis);
    expect(candidateScore(post([{ axes: [] }, { axes: ['twist', 'roll'] }]))).toBe(candidateScore(single) + RANKING.multiAxis);
  });

  it('scores a multi-axis post without a twist exactly like the same post single-axis', () => {
    expect(candidateScore(post([{ axes: ['roll', 'pitch'] }]))).toBe(candidateScore(single));
  });

  it('gives a packed post no bonus: its axes aren\'t known until it is unpacked', () => {
    expect(candidateScore(post([{ packed: true, axes: [], video: { name: 'a.rar' } }]))).toBe(candidateScore(single));
  });

  it('judges a list saved under the old label by its axes: a stale "multi" without a twist is no twist', () => {
    const saved = [
      post([{ axes: ['roll', 'pitch'], video: { name: 'a.mp4' } }], { id: 1, axisType: 'multi', score: 99 }),
      post([{ packed: true, axes: [], video: { name: 'b.zip' } }], { id: 2, axisType: 'multi', score: 99 }),
      post([{ axes: ['twist'], video: { name: 'c.mp4' } }], { id: 3, axisType: 'single', score: 0 }),
      post([{ axes: [], video: { name: 'd.mp4' } }], { id: 4, axisType: 'single', score: 0 }),
    ];
    const merged = mergeCandidates(saved, [], () => false);
    const by = Object.fromEntries(merged.map((c) => [c.id, c]));
    expect(by[1].score).toBe(by[4].score);
    expect(by[2].score).toBe(by[4].score);
    expect(by[3].score).toBe(by[4].score + RANKING.multiAxis);
    expect(merged.map((c) => [c.id, hasHandmadeTwist(c)])).toEqual([[3, true], [1, false], [2, false], [4, false]]);
    // The old label isn't kept: the next list file has no `axisType`.
    expect(merged.some((c) => 'axisType' in c)).toBe(false);
    expect(downloadQueue(saved)[0].id).toBe(3);
    expect(scoutStatus(emptyScoutState(), { candidates: saved }).at(-1)).toMatch(/^Waiting to download: 4 posts \(1 with hand-made twist\); /);
  });
});

describe('scriptParts', () => {
  it('reads named and TCode axis suffixes', () => {
    expect(scriptParts('Scene.twist.funscript')).toEqual({ base: 'Scene', axis: 'twist' });
    expect(scriptParts('bobo.R0.funscript')).toEqual({ base: 'bobo', axis: 'twist' });
    expect(scriptParts('bobo.L1.funscript')).toEqual({ base: 'bobo', axis: 'surge' });
    expect(scriptParts('bobo.L0.funscript')).toEqual({ base: 'bobo', axis: '' });
  });

  it('keeps dots that are part of the name and drops a video extension in the base', () => {
    expect(scriptParts('D.va Doll.funscript')).toEqual({ base: 'D.va Doll', axis: '' });
    expect(scriptParts('5プレス_7止.mp4.funscript')).toEqual({ base: '5プレス_7止', axis: '' });
    expect(scriptParts('readme.txt')).toBeNull();
  });
});

describe('matchScore', () => {
  it('ignores encode words and handles any script', () => {
    expect(matchScore('ね○ねト○ワ - #ウチらしか勝たん', 'ね○ねト○ワ - #ウチらしか勝たん 60fps.mp4')).toBe(1);
    expect(matchScore('VaM - War Song', 'VaM - War Song VR 8K60FPS low-bitrate.mp4')).toBe(1);
  });

  it('never pairs different numbers', () => {
    expect(matchScore('LewdGazer Momiji - Shrine Maiden Duties Part 1', '[LewdGazer] Momiji - Shrine Maiden Duties Part 2.mp4')).toBe(0);
    expect(matchScore('7', '17.mp4')).toBe(0);
    expect(matchScore('3手淫_1会話', '13電気椅子_1警察署.mp4')).toBe(0);
  });

  it('does not pair scenes that only share the creator and a word', () => {
    expect(matchScore('[Sodeno19] Xianyun - Library', '[Sodeno19] Rosaria - Library.mp4')).toBe(0);
  });

  it('pairs names that differ only in where their words break', () => {
    expect(matchScore('memeShoulder Boulders', '[meme]Shoulder Boulders.mp4')).toBe(1);
  });
});

describe('library names', () => {
  it('fold Unicode like the dedupe: decomposed and styled spellings equal plain ones', () => {
    expect(normName('maechoon - Nicole - NE\u0302MESIS.mp4')).toBe('maechoon nicole nemesis');
    expect(normName('maechoon - Nicole - NÊMESIS')).toBe('maechoon nicole nemesis');
    expect(normName('manluo77 - 𝓣𝓪𝓷𝓪 #5')).toBe('manluo77 tana 5');
  });

  it('drop the shared quality and variant words', () => {
    expect(coreName('Baxtyr - SK3L3T0K. DARK ELF LINK (1080p60).mp4')).toBe('baxtyr sk3l3t0k dark elf link');
    expect(coreName('Gebby - Rondoudou Blacked II (1080) QHD 4K60 alt.mp4')).toBe('gebby rondoudou blacked ii');
  });

  it('compare names by whole words, not characters', () => {
    expect(sameVideo('mercy hentai', 'mercy hentaiz compilation')).toBe(false);
    expect(sameVideo('mercy hentai', 'gebby mercy hentai')).toBe(true);
  });
});

describe('planScenes', () => {
  it('pairs each script set with its own video and leaves a set without one out, as open', () => {
    const { scenes, open } = planScenes({
      scripts: files('Widowmaker Doll.funscript', 'Widowmaker Doll.twist.funscript', 'D.va Doll.funscript', 'D.va Doll.roll.funscript',
        '[Reinamation] - Overwatch Fuck Doll Compilation.funscript'),
      videos: vids('Widowmaker Doll.mp4', '[Reinamation] - Overwatch Fuck Doll Compilation.mp4'),
    });
    expect(scenes.map((s) => [s.base, s.video.name])).toEqual([
      ['Widowmaker Doll', 'Widowmaker Doll.mp4'],
      ['[Reinamation] - Overwatch Fuck Doll Compilation', '[Reinamation] - Overwatch Fuck Doll Compilation.mp4'],
    ]);
    expect(scenes[0].axes).toEqual(['twist']);
    expect(open).toEqual(['D.va Doll']);
  });

  it('merges bracket variants of one script set and keeps the first file per axis', () => {
    const { scenes } = planScenes({
      scripts: [
        ...files('LKYU SAVAGE.funscript', 'LKYU SAVAGE.pitch.funscript'),
        ...files('[LKYU] SAVAGE.funscript', '[LKYU] SAVAGE.roll.funscript').map((f) => ({ ...f, host: 'pixeldrain' })),
      ],
      videos: vids('[LKYU] SAVAGE.mp4'),
    });
    expect(scenes).toHaveLength(1);
    expect(scenes[0].scripts.map((f) => [f.axis, f.host])).toEqual([['', 'forum'], ['pitch', 'forum'], ['roll', 'pixeldrain']]);
  });

  it('gives a lone script set the post video even when names differ', () => {
    const { scenes } = planScenes({ scripts: files('tZdPbDBEeG0lFCgInmWkbVAYE90.funscript'), videos: vids('[Zero3d] After class with Ochako.mp4') });
    expect(scenes.map((s) => s.video.name)).toEqual(['[Zero3d] After class with Ochako.mp4']);
    expect(scenes[0].axes).toEqual([]);
  });

  it('picks ≤ 8K, ≤ 60 fps, low bitrate for VR', () => {
    const { scenes } = planScenes({
      vr: true,
      scripts: files('VaM - Chocolate Cream.funscript', 'VaM - Chocolate Cream.pitch.funscript', 'VaM - Chocolate Cream HANDY.funscript'),
      videos: vids('VaM - Chocolate Cream FLAT 4K60FPS.mp4', 'VaM - Chocolate Cream VR 8K60FPS high-bitrate.mp4',
        'VaM - Chocolate Cream VR 8K60FPS low-bitrate.mp4', 'VaM - Chocolate Cream VR 8K120FPS.mp4'),
    });
    expect(scenes).toHaveLength(1);
    expect(scenes[0].video.name).toBe('VaM - Chocolate Cream VR 8K60FPS low-bitrate.mp4');
  });

  it('makes one scene of identical script sets named per encode, with the best video', () => {
    const sized = (size, ...names) => files(...names).map((f) => ({ ...f, size }));
    const { scenes } = planScenes({
      scripts: [
        ...sized(500, 'Portfolio Part 1 - 1080p60fps.funscript', 'Portfolio Part 1 - 4k120fps.funscript'),
        ...sized(80, 'Portfolio Part 1 - 1080p60fps.twist.funscript', 'Portfolio Part 1 - 4k120fps.twist.funscript'),
      ],
      videos: vids('Portfolio Part 1 - 1080p60fps.mp4', 'Portfolio Part 1 - 4k120fps.mp4'),
    });
    expect(scenes.map((s) => s.video.name)).toEqual(['Portfolio Part 1 - 4k120fps.mp4']);
  });

  it('skips scenes whose video is already in the library, without leaving them open', () => {
    const r = planScenes({
      scripts: files('Anjbgo - 01 Remake Hello venus First Edition.funscript'),
      videos: vids('Anjbgo - 01 Remake Hello venus First Edition_VR_75Mbps.mp4'),
      libraryVideos: [coreName('Anjbgo - 01 Remake Hello venus First Edition.mp4')],
    });
    expect(r).toEqual({ scenes: [], inLibrary: 1, open: [] });
  });
});

describe('videoPreference', () => {
  it('never prefers a preview, keeps flat posts at ≤ 4K, and takes more fps for flat but not for VR', () => {
    expect(videoPreference('scene 4K preview.mp4', 1, false)).toBeLessThan(videoPreference('scene 1080p.mp4', 1, false));
    expect(videoPreference('scene 4K.mp4', 1, false)).toBeGreaterThan(videoPreference('scene 8K.mp4', 1, false));
    expect(videoPreference('scene 4K 120fps.mp4', 1, false)).toBeGreaterThan(videoPreference('scene 4K 60fps.mp4', 1, false));
    expect(videoPreference('scene VR 8K 120fps.mp4', 1, true)).toBeLessThan(videoPreference('scene VR 8K 60fps.mp4', 1, true));
  });
});

describe('folders', () => {
  it('names the creator from the title, skipping labels, then a trailing "by", else the poster', () => {
    expect(creatorFolder('[Multi-axis] [Bastati] Yuria Boss Battle 1', 'shuny404')).toBe('Bastati');
    expect(creatorFolder('[VAM] Elf ride', 'manluo77')).toBe('manluo77');
    expect(creatorFolder('[Fap Hero] (poyopoyo) Tougen Renka', 'voloi')).toBe('poyopoyo');
    expect(creatorFolder('(Meliodaswrath) Oral Bliss 2', 'bekscript')).toBe('Meliodaswrath');
    expect(creatorFolder('Cock Hero: Girls of Overwatch 1 and 2 by Duodimension', 'FiniteJest')).toBe('Duodimension');
  });

  it('takes a leading (Name) glued to the title as the artist and skips resolution tags', () => {
    expect(creatorFolder('(AlenAbyss)Midnight Ride with Tifa[Multi-Axis]', 'codeScripter')).toBe('AlenAbyss');
    expect(creatorFolder('(Bouquetman)Misaki X Tamaki Halloween[multi-axis]', 'codeScripter')).toBe('Bouquetman');
    expect(creatorFolder('[4K][Pantsushi]Tifa Maid Service(multi-axis)', 'kd99')).toBe('Pantsushi');
    expect(creatorFolder('[1080p 60fps] [Bastati] Yuria', 'shuny404')).toBe('Bastati');
    expect(creatorFolder('[4K60] Tifa ride', 'kd99')).toBe('kd99');
    expect(creatorFolder('(G)I-DLE - Queencard PMV', 'loldorf')).toBe('loldorf');
  });

  it('never takes a leading series code or label for the artist (miffn\'s 【S022】 posts)', () => {
    expect(creatorFolder('【Free】【S022】 Cute Command – Dominaa', 'miffn')).toBe('miffn');
    expect(creatorFolder('【Free】【S069】【Multi-axis】 Euryaleエウリュアレ有聲SP ver', 'miffn')).toBe('miffn');
    expect(creatorFolder('[PMV-64] Night drive', 'loldorf')).toBe('loldorf');
    expect(creatorFolder('[EP 03] [Bastati] Yuria', 'shuny404')).toBe('Bastati');
    expect(sceneTitle({ title: '【Free】【S022】 Cute Command – Dominaa', author: 'miffn', video: 'x.mp4' })).toBe('miffn - Cute Command – Dominaa (S022)');
  });

  it('files a new download by an alias under the artist it names', () => {
    const post = (title, author) => ({ title, author, scenes: [{}] });
    expect(sceneNameOf(post('[Rondoudou Media] Ride', 'someone'), { video: { name: 'Ride.mp4' } })).toEqual({ creator: 'Rondoudou', stem: 'Rondoudou - Ride' });
    expect(sceneNameOf(post('Rondoudou Media - Ride', 'Rondoudou Media'), { video: { name: 'Ride.mp4' } })).toEqual({ creator: 'Rondoudou', stem: 'Rondoudou - Ride' });
    expect(sceneNameOf(post('Lantern night', 'shantiaoxiaozhi'), { video: { name: 'a.mp4' } })).toEqual({ creator: 'shantianxiaozhi', stem: 'shantianxiaozhi - Lantern night' });
    expect(creatorFolder('Tifa ride by Horny Herring Studios', 'kd99')).toBe('Horny Herring');
    expect(vrbangersSceneName({ performers: ['Rondoudou Media'], title: 'Scene', slug: 'scene' }).creator).toBe('Rondoudou');
  });
});

describe('sceneTitle', () => {
  const title = (t, author, video = 'x.mp4', shared = false) => sceneTitle({ title: t, author, video, shared });

  it('is "Artist - Title (metadata)" from the post, without script labels', () => {
    expect(title('[Multi-axis][VAM] Linger 2', 'manluo77', '3.mp4')).toBe('manluo77 - Linger 2 (VAM)');
    expect(title('(Meliodaswrath) Oral Bliss 2 (Commissioned, Multi Axis Script)', 'bekscript')).toBe('Meliodaswrath - Oral Bliss 2');
    expect(title('[Oniko] 【NIKKE#7】Goddess Of Booty', 'Phel')).toBe('Oniko - Goddess Of Booty (NIKKE#7)');
    expect(title('[VR Multi-Axis] Hush LapDanceSEX (DLSS NR ON!)', 'laozhao')).toBe('laozhao - Hush LapDanceSEX (VR, DLSS NR ON!)');
    expect(title('HALLOWEEN SPECIAL (FREE Bonus Round) by FapZone3D', '0721sikosiko')).toBe('FapZone3D - HALLOWEEN SPECIAL (Bonus Round)');
    expect(title('Axis Master [SR6] Blonde beauty | ✦ 3-Axis Organic Movement', '1036476631')).toBe('1036476631 - Blonde beauty');
    expect(title('（poyopoyo）すきっちゅーの！ / Sukichuuno! | Linnea（multi-axis）', 'voloi')).toBe('poyopoyo - すきっちゅーの！ - Sukichuuno! (Linnea)');
  });

  it('names each video of a several-video post by its own file, keeping words like (G)I-DLE whole', () => {
    expect(title('[Seraphine] Overwatch Fuck Doll Package', 'Solace2K', '[Reinamation] - Overwatch Fuck Doll Compilation.mp4', true))
      .toBe('Seraphine - Overwatch Fuck Doll Compilation (Reinamation)');
    expect(title('(Multi-axis) Iwara MMD dance pack', 'loldorf', 'Iwara - 竖屏版---弱音haku----(G)I-DLE - Queencard [E1kz8fXZmnWTV6] [Source].mp4', true))
      .toBe('loldorf - 竖屏版 - 弱音haku - (G)I-DLE - Queencard');
    expect(title('VaM POV PMV - School Fantasy', 'Misiv', 'VaM POV PMV by Misiv - School Fantasy.mp4', true)).toBe('Misiv - VaM POV PMV - School Fantasy');
  });

  it('keeps the post title when a video name says nothing, and puts that name in the metadata', () => {
    expect(title("Cock Hero - Overwatch King's Row Story Mode Part 1 UPDATED", 'FruitPunch96', '7.mp4', true))
      .toBe("FruitPunch96 - Cock Hero - Overwatch King's Row Story Mode Part 1 (7)");
  });

  it('keeps a VR projection suffix at the end of the name', () => {
    expect(title('Yvonne from Arknights VAM 8KVR', 'maechoon', 'Yvonne - She Ridin On Me Passthrough_180_3DH.mp4', true))
      .toBe('maechoon - Yvonne - She Ridin On Me Passthrough_180_3DH');
    expect(title('Some dance', 'a', 'dance_LRF_Full_SBS.mp4')).toBe('a - Some dance_LRF_Full_SBS');
    expect(title('Some dance', 'a', 'dance Full.mp4')).toBe('a - Some dance');
  });

  it('stays within the file name limit, dropping metadata before cutting the title', () => {
    const long = title(`[Artist] ${'長い'.repeat(40)} (Extra)`, 'p');
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(180);
    expect(long).not.toMatch(/\(/);
  });
});

describe('retitlePlan', () => {
  const scene = (dir, video, rec, extra = []) => ({ dir, files: [video, `${video.replace(/\.mp4$/, '')}.twist.funscript`, 'eroscripts.json', ...extra], rec: { video, ...rec } });

  it('moves each scene to <artist>/<title>, renaming every file that carries the stem', () => {
    const moves = retitlePlan([scene('/in/manluo77/3', '3.mp4', { topicId: 1, title: '[Multi-axis][VAM] Linger 2', author: 'manluo77' }, ['3.en.srt', 'cover.jpg'])], '/in');
    expect(moves).toEqual([{
      from: '/in/manluo77/3', to: '/in/manluo77/manluo77 - Linger 2 (VAM)', video: 'manluo77 - Linger 2 (VAM).mp4',
      files: [
        { from: '3.mp4', to: 'manluo77 - Linger 2 (VAM).mp4' },
        { from: '3.twist.funscript', to: 'manluo77 - Linger 2 (VAM).twist.funscript' },
        { from: '3.en.srt', to: 'manluo77 - Linger 2 (VAM).en.srt' },
      ],
    }]);
  });

  it('counts a post with several fetched videos as shared, and numbers clashing names', () => {
    const rec = { topicId: 2, title: 'Pack', author: 'z' };
    const moves = retitlePlan([scene('/in/z/a', 'Dance.mp4', rec), scene('/in/z/b', 'dance.mp4', rec)], '/in');
    expect(moves.map((m) => m.to)).toEqual(['/in/z/z - Dance', '/in/z/z - dance (2)']);
  });

  it('plans nothing for scenes already named right', () => {
    const s = scene('/in/manluo77/manluo77 - Linger 2 (VAM)', 'manluo77 - Linger 2 (VAM).mp4', { topicId: 1, title: '[VAM] Linger 2', author: 'manluo77', video: '3.mp4' });
    expect(retitlePlan([s], '/in')).toEqual([]);
  });

  it('steps around a folder already on disk under the new name', () => {
    const s = scene('/in/manluo77/3', '3.mp4', { topicId: 1, title: '[VAM] Linger 2', author: 'manluo77' });
    const exists = (p) => p === '/in/manluo77/manluo77 - Linger 2 (VAM)';
    expect(retitlePlan([s], '/in', exists)[0].to).toBe('/in/manluo77/manluo77 - Linger 2 (VAM) (2)');
  });

  it('leaves a library scene fetched from vrbangers.com under its site name', () => {
    const stem = 'Riley Reid - Anal Virginity (VRBangers)_180x180_3dh';
    const rec = {
      topicId: 161227, title: 'VRBangers - Riley Reid - Anal Virginity (Remastered)', author: 'crwxaj', scenes: 1,
      video: 'VRBANGERS_anal_virginity_remastered_8K_180x180_3dh.mp4', file: `${stem}.mp4`,
      vrbangers: { slug: 'anal-virginity', title: 'Anal Virginity (Remastered)', performers: ['Riley Reid'], projection: '180x180_3dh' },
    };
    const dir = `/lib/EroScripts/Riley Reid/${stem}`;
    expect(retitlePlan([{ dir, rec, files: [`${stem}.mp4`, `${stem}.funscript`, 'eroscripts.json'] }], '/lib/EroScripts')).toEqual([]);
  });
});

describe('names of library scenes fetched from vrbangers.com (vrbangersSceneName)', () => {
  it('names the folder by the first performer and the scene by performers, title and projection', () => {
    expect(vrbangersSceneName({ performers: ['Riley Reid'], title: 'Anal Virginity (Remastered)', projection: '180x180_3dh' }))
      .toEqual({ creator: 'Riley Reid', stem: 'Riley Reid - Anal Virginity (VRBangers)_180x180_3dh' });
    expect(vrbangersSceneName({ performers: ['Mia Malkova', 'Riley Reid'], title: 'One Last Bang', projection: '180x180_3dh' }))
      .toEqual({ creator: 'Mia Malkova', stem: 'Mia Malkova, Riley Reid - One Last Bang (VRBangers)_180x180_3dh' });
  });

  it('keeps bracket parts that are not encode words, and falls back to the slug and the studio', () => {
    expect(vrbangersSceneName({ performers: ['Lena Paul'], title: 'Entertainment Tax (Part 2) [8K]', projection: '180x180_3dh' }).stem)
      .toBe('Lena Paul - Entertainment Tax (Part 2) (VRBangers)_180x180_3dh');
    expect(vrbangersSceneName({ performers: [], title: null, slug: 'super-hole-lvi', projection: 'mono360' }))
      .toEqual({ creator: 'VRBangers', stem: 'VRBangers - super hole lvi (VRBangers)_mono360' });
  });

  it('drops performers from the end when the name gets too long', () => {
    const many = Array.from({ length: 12 }, (_, i) => `Performer Number ${i + 1}`);
    const { creator, stem } = vrbangersSceneName({ performers: many, title: 'World Cup 2026', projection: '180x180_3dh' });
    expect(creator).toBe('Performer Number 1');
    expect(Buffer.byteLength(stem)).toBeLessThanOrEqual(180 + '_180x180_3dh'.length);
    expect(stem).toMatch(/^Performer Number 1, .* - World Cup 2026 \(VRBangers\)_180x180_3dh$/);
  });
});

describe('saved lists and vrbangers.com (withoutRetiredHosts)', () => {
  const scene = (name, host, extra = {}) => ({ base: name, axes: [], scripts: [], video: { name: `${name}.mp4`, host, ...extra } });
  const mega = scene('Wedding Crasher', 'mega', { url: 'https://mega.nz/file/x#k' });
  const member = (name) => scene(name, 'vrbangers', { url: `https://vrbangers.com/video/${name}/`, slug: name });

  it('keeps only the scenes on other hosts; a post with none left is gone', () => {
    const both = { id: 219926, title: 'Wedding Crasher', hosts: ['MEGA', 'vrbangers'], scenes: [mega, member('the-wedding-planner'), member('wedding-crasher')] };
    const only = { id: 81348, title: 'VRBangers - Fixing Her Pipes - Blair Williams', hosts: ['vrbangers'], scenes: [member('fixing-her-pipes')] };
    const out = withoutRetiredHosts([both, only]);
    expect(out).toEqual([{ id: 219926, title: 'Wedding Crasher', hosts: ['MEGA'], scenes: [mega] }]);
    expect(both.scenes).toHaveLength(3);
  });

  it('keeps a post that names VRBangers with a free video as it is, and what the queue then offers has no member video', () => {
    const free = { id: 7, title: 'VRBangers - Lulu Chu - Little Asian Brat', tags: ['real', 'vr'], vr: true, live: true, favourite: 'VRBangers', hosts: ['MEGA'], scenes: [mega] };
    const stale = { ...free, id: 8, hosts: ['MEGA', 'vrbangers'] };
    const gone = { ...free, id: 9, hosts: ['vrbangers'], scenes: [member('little-asian-brat')] };
    const out = withoutRetiredHosts([free, stale, gone]);
    expect(out[0]).toBe(free);
    expect(out[1]).toEqual({ ...free, id: 8 });
    expect(downloadQueue(out).map((c) => [c.id, c.scenes.map((sc) => sc.video.host)])).toEqual([[7, ['mega']], [8, ['mega']]]);
    expect(withoutRetiredHosts(undefined)).toEqual([]);
  });
});

describe('remapPaths', () => {
  it('moves renamed files and anything else under a moved folder, in keys and values', () => {
    const moves = [{ from: '/in/a/3', to: '/in/a/A - B', files: [{ from: '3.mp4', to: 'A - B.mp4' }] }];
    const config = {
      playlists: [{ videoPaths: ['/in/a/3/3.mp4', '/in/a/30/30.mp4'] }],
      associations: { '/in/a/3/3.mp4': { main: '/in/a/3/3.funscript' } },
    };
    const { value, changed } = remapPaths(config, moves);
    expect(value).toEqual({
      playlists: [{ videoPaths: ['/in/a/A - B/A - B.mp4', '/in/a/30/30.mp4'] }],
      associations: { '/in/a/A - B/A - B.mp4': { main: '/in/a/A - B/3.funscript' } },
    });
    expect(changed).toBe(3);
  });

  it('matches a path spelled in another case or Unicode form', () => {
    const moves = [{ from: '/in/bubukuin/Mona パ', to: '/in/bubukuin/Bubukuin - Mona', files: [{ from: 'Mona パ.mp4', to: 'Bubukuin - Mona.mp4' }] }];
    const old = '/in/Bubukuin/Mona パ'.normalize('NFD');
    const sub = 'パ.en.srt'.normalize('NFD');
    expect(remapPaths([`${old}/Mona ${'パ'.normalize('NFD')}.mp4`, `${old}/${sub}`], moves).value)
      .toEqual(['/in/bubukuin/Bubukuin - Mona/Bubukuin - Mona.mp4', `/in/bubukuin/Bubukuin - Mona/${sub}`]);
  });

  it('moves the path-keyed preference scores with their videos', () => {
    const moves = [{ from: '/in/a/3', to: '/in/a/A - B', files: [{ from: '3.mp4', to: 'A - B.mp4' }] }];
    const config = { settings: { library: { preferenceScores: { '/in/a/3/3.mp4': 7.5, '/in/b/x.mp4': -3 } } } };
    expect(remapPaths(config, moves).value.settings.library.preferenceScores).toEqual({ '/in/a/A - B/A - B.mp4': 7.5, '/in/b/x.mp4': -3 });
  });

  it('moves the video tags file\'s keys with their videos', () => {
    const moves = [{ from: '/in/a/3', to: '/in/a/A - B', files: [{ from: '3.mp4', to: 'A - B.mp4' }] }];
    const tags = { version: 1, updatedAt: 'T', videos: { '/in/a/3/3.mp4': { tags: ['pov'], addedAt: 'T' }, '/in/b/x.mp4': { tags: ['vr'], addedAt: 'T' } } };
    const { value, changed } = remapPaths(tags, moves);
    expect(value.videos).toEqual({ '/in/a/A - B/A - B.mp4': { tags: ['pov'], addedAt: 'T' }, '/in/b/x.mp4': { tags: ['vr'], addedAt: 'T' } });
    expect(changed).toBe(1);
  });
});

describe('downloadQueue', () => {
  it('orders posts with a hand-made twist first, then the rest (other axes too), each by score; drops posts without scenes', () => {
    const vrCreampiePmv = { vr: true, tags: ['creampie', 'pmv'], artistInLibrary: true };
    const c = (id, axes, likes, scenes = 1) => ({ id, likes, ...vrCreampiePmv, scenes: Array(scenes).fill({ axes }) });
    const q = downloadQueue([c(1, [], 9), c(2, ['twist'], 1), c(3, ['roll', 'twist'], 5), c(4, [], 2), c(5, ['twist'], 8, 0), c(6, ['roll', 'pitch'], 60)]);
    expect(q.map((x) => x.id)).toEqual([3, 2, 6, 1, 4]);
  });

  it('keeps every scene of a saved post, single-axis ones too', () => {
    const q = downloadQueue([{ id: 1, score: 1, tags: ['vaginal'], vr: false, scenes: [{ axes: ['roll'] }, { axes: [] }] }]);
    expect(q.map((x) => [x.id, x.scenes.length])).toEqual([[1, 2]]);
  });

  it('drops saved posts that break the content rules, picks and favourites too; monster and feet posts stay, ranked lower', () => {
    const c = (id, title, tags, extra = {}) => ({ id, title, tags, score: 1, vr: false, likes: 20, scenes: [{ axes: ['twist'] }], ...extra });
    const q = downloadQueue([
      c(1, 'Solace2K - Mercy X Horseguy', ['sfm', 'riding']),
      c(2, 'Necromancer steamy footjob', ['animation', 'riding']),
      c(3, '[AidenHet] Rio', ['animation', 'riding'], { picked: true }),
      c(4, 'Tracer rides', ['animation', 'riding']),
      c(5, 'Werewolf footjob', ['animation', 'riding']),
    ]);
    expect(q.map((x) => x.id)).toEqual([4, 1, 2, 5]);
  });

  it('keeps a saved post without sex tags or words, ranked below one with the riding bonus', () => {
    const c = (id, tags) => ({ id, title: 'Silver Streaks', tags: ['animation', ...tags], vr: false, likes: 0, scenes: [{ axes: ['twist'] }] });
    expect(downloadQueue([c(1, ['straight']), c(2, ['riding'])]).map((x) => x.id)).toEqual([2, 1]);
  });

  it('orders by the user\'s tag scores too, within the twist posts and the rest', () => {
    const c = (id, tags) => ({ id, title: `Scene ${id}`, tags: ['animation', 'riding', ...tags], vr: false, likes: 0, scenes: [{ axes: ['twist'] }] });
    const list = [c(1, ['blowjob']), c(2, ['ahegao']), c(3, [])];
    expect(downloadQueue(list).map((x) => x.id)).toEqual([1, 2, 3]);
    expect(downloadQueue(list, {}).map((x) => x.id)).toEqual([1, 2, 3]);
    expect(downloadQueue(list, { tagScores: { ahegao: 2, blowjob: -1.5 } }).map((x) => x.id)).toEqual([2, 3, 1]);
  });

  it('ranks by the current favourites: a removed favourite loses its bonus, an added one gains it', () => {
    const c = (id, title, author, likes) => ({ id, title, author, tags: ['animation', 'riding'], vr: false, likes, scenes: [{ axes: ['twist'] }], favourite: null });
    const list = [{ ...c(1, 'Scylla rides', 'ScyllaHMV', 0), favourite: 'ScyllaHMV' }, c(2, 'Tracer rides', 'Shayuki', 40), c(3, 'Mercy rides', 'Other', 20)];
    expect(downloadQueue(list).map((x) => x.id)).toEqual([1, 2, 3]);
    const q = downloadQueue(list, {}, ['Shayuki']);
    expect(q.map((x) => [x.id, x.favourite])).toEqual([[2, 'Shayuki'], [3, null], [1, null]]);
  });
});

describe('notYetHeld', () => {
  const scene = (base, video = `${base}.mp4`, extra = {}) => ({ base, video: { name: video }, axes: [], scripts: [], ...extra });
  const post = (id, ...scenes) => ({ id, title: `Post ${id}`, scenes });

  it('drops posts the library got by another way since judging, not the scout\'s own part-fetched ones', () => {
    const r = notYetHeld([post(1, scene('Tracer rides')), post(2, scene('Mercy rides')), post(3, scene('Kiriko rides'))],
      { knownTopics: new Set([1, 2]), ownTopics: new Set([2]) });
    expect(r.queue.map((c) => c.id)).toEqual([2, 3]);
    expect(r.posts).toBe(1);
  });

  it('drops posts turned down in the app, even ones the scout fetched', () => {
    const r = notYetHeld([post(1, scene('Tracer rides'))], { turnedDown: new Set([1]), ownTopics: new Set([1]) });
    expect(r.queue).toEqual([]);
  });

  it('drops scenes whose video the library holds now, and the post once none is left', () => {
    const libraryVideos = [coreName('Tracer rides 1080p.mp4')];
    const r = notYetHeld([post(1, scene('Tracer rides'), scene('Kiriko bunny')), post(2, scene('Tracer rides'))], { libraryVideos });
    expect(r.queue.map((c) => [c.id, c.scenes.map((s) => s.base)])).toEqual([[1, ['Kiriko bunny']]]);
    expect([r.posts, r.scenes]).toEqual([1, 2]);
    // Which library video holds each dropped scene (the Downloads page says so).
    expect(r.held).toEqual([{ id: 1, video: 'Tracer rides.mp4', by: 'tracer rides' }, { id: 2, video: 'Tracer rides.mp4', by: 'tracer rides' }]);
  });

  it('keeps every scene of a post the scout fetched in part (episodes look alike), and archives', () => {
    const libraryVideos = [coreName('Sukebe Elf no Mori Ep1.mp4'), coreName('Impa pack.mp4')];
    const r = notYetHeld([post(1, scene('Sukebe Elf no Mori Ep1'), scene('Sukebe Elf no Mori Ep2')), post(2, scene('Impa pack', 'Impa pack.zip', { packed: true }))],
      { libraryVideos, ownTopics: new Set([1]) });
    expect(r.queue.map((c) => c.scenes.length)).toEqual([2, 1]);
    expect([r.posts, r.scenes]).toEqual([0, 0]);
  });
});

describe('leaveOutSlr', () => {
  const scene = (name, host) => ({ base: name, video: { name, host }, axes: [], scripts: [] });
  const post = (id, ...scenes) => ({ id, title: `Post ${id}`, scenes });

  it('leaves out SexLikeReal scenes for the weekly SLR run, and posts left without a scene', () => {
    const queue = [
      post(1, scene('a.mp4', 'forum')),
      post(2, scene('b.mp4', SLR_HOST), scene('c.mp4', 'mega')),
      post(3, scene('d.mp4', SLR_HOST), scene('e.mp4', SLR_HOST)),
    ];
    const r = leaveOutSlr(queue);
    expect(r.queue.map((c) => [c.id, c.scenes.map((sc) => sc.video.name)])).toEqual([[1, ['a.mp4']], [2, ['c.mp4']]]);
    expect(r.queue[0]).toBe(queue[0]);
    expect(queue[1].scenes).toHaveLength(2);
    expect([r.scenes, r.posts]).toEqual([3, 2]);
  });

  it('counts only SLR scenes not fetched yet', () => {
    const queue = [post(2, scene('b.mp4', SLR_HOST), scene('c.mp4', 'mega')), post(3, scene('d.mp4', SLR_HOST))];
    const r = leaveOutSlr(queue, (id, video) => id === 3 && video === 'd.mp4');
    expect(r.queue.map((c) => c.id)).toEqual([2]);
    expect([r.scenes, r.posts]).toEqual([1, 1]);
  });
});

describe('screenPick', () => {
  it('takes a picked post past the live-not-POV rule', () => {
    const s = screenPick(topic(['pmv', 'real'], '[JJULEZ] Some PMV', 5), { favourites: ['JJULEZ'] });
    expect(s).toMatchObject({ ok: true, picked: true, favourite: 'JJULEZ' });
    expect(screenPick(topic(['real', 'pmv', 'riding'], 'Somebody rides', 9))).toMatchObject({ ok: true, live: true, picked: true });
  });

  it('still refuses exclusions, the content rules, posts the library links or the user turned down, and library scenes', () => {
    expect(screenPick(topic(['pmv', 'futanari'], 'X', 6))).toEqual({ ok: false, reason: 'excluded' });
    expect(screenPick(topic(['sfm', 'pmv'], '2B X WW - BJ', 6))).toMatchObject({ ok: true, picked: true });
    expect(screenPick(topic(['pmv', 'sfw'], 'X', 6))).toEqual({ ok: false, reason: 'excluded' });
    expect(screenPick(topic(['pmv'], 'X', 7), { knownTopics: new Set([7]) })).toEqual({ ok: false, reason: 'known' });
    expect(screenPick(topic(['pmv'], 'JJULEZ - Work That Body', 8), { sceneNames: ['jjulez work that body'] })).toEqual({ ok: false, reason: 'in-library' });
  });
});

describe('scan state', () => {
  // A feed of `n` posts, newest first (ids n..1), 30 per page.
  const feed = (n) => {
    const reads = [];
    const listPage = async (tag, page) => {
      reads.push(page);
      const ids = Array.from({ length: n }, (_, i) => n - i).slice(page * 30, page * 30 + 30);
      return { topics: ids.map((id) => ({ id })), more: (page + 1) * 30 < n };
    };
    return { reads, listPage };
  };
  const markAll = (state, topics) => topics.forEach((t) => markTopic(state, t.id, 'candidate', 0));

  it('reads new pages up to the cap on a first run, then backfills from there', async () => {
    const state = emptyScoutState();
    const f = feed(300);
    const r = await listFeed(state, 'mmd', f.listPage, { maxNew: 3, backfill: 2 });
    expect(f.reads).toEqual([0, 1, 2, 3, 4]);
    expect(r.topics).toHaveLength(150);
    expect(state.feeds.mmd).toEqual({ backfillPage: 5, exhausted: false });
  });

  it('stops at the first page with nothing new, and the backfill goes on from its cursor', async () => {
    const state = emptyScoutState();
    await listFeed(state, 'mmd', feed(300).listPage, { maxNew: 3, backfill: 2 }).then((r) => markAll(state, r.topics));
    const f = feed(310); // ten new posts on top
    const r = await listFeed(state, 'mmd', f.listPage, { maxNew: 3, backfill: 2 });
    expect(f.reads).toEqual([0, 1, 5, 6]);
    expect(r.topics.filter((t) => !seenTopic(state, t.id)).map((t) => t.id).slice(0, 10)).toEqual([310, 309, 308, 307, 306, 305, 304, 303, 302, 301]);
    expect(state.feeds.mmd.backfillPage).toBe(7);
  });

  it('marks a feed done at its end and stops backfilling it', async () => {
    const state = emptyScoutState();
    const f = feed(70);
    await listFeed(state, 'vam', f.listPage, { maxNew: 1, backfill: 5 });
    expect(f.reads).toEqual([0, 1, 2]);
    expect(state.feeds.vam.exhausted).toBe(true);
  });

  it('judges posts again after a rules change, and reads a foreign state as empty', () => {
    const state = emptyScoutState();
    markTopic(state, 7, 'excluded');
    expect(seenTopic(state, 7)).toBe(true);
    state.topics[7].rules = RULES_VERSION - 1;
    expect(seenTopic(state, 7)).toBe(false);
    expect(normalizeScoutState({ version: 99 })).toEqual(emptyScoutState());
  });

  it('keeps a post\'s title, author, dates and image with its verdict, and keeps them when judged again without', () => {
    const state = emptyScoutState();
    const listed = { id: 7, title: 'Tracer rides', created: '2026-10-01T00:00:00Z', bumped: '2026-10-02T00:00:00Z', image: '/uploads/a.jpg' };
    markTopic(state, 7, 'no-video', 0, RULES_VERSION, postInfo(listed, { post_stream: { posts: [{ username: 'Croove' }] } }));
    expect(state.topics[7]).toMatchObject({ verdict: 'no-video', title: 'Tracer rides', author: 'Croove', created: '2026-10-01T00:00:00Z', image: 'https://discuss.eroscripts.com/uploads/a.jpg' });
    markTopic(state, 7, 'candidate');
    expect(state.topics[7]).toMatchObject({ verdict: 'candidate', title: 'Tracer rides', author: 'Croove' });
  });

  it('keeps the post images (the topic image only when the post shows it) with its verdict, from the topic payload only', () => {
    const state = emptyScoutState();
    const cooked = '<p><img src="/uploads/default/original/1X/a.jpg" width="690" height="388"></p><p><img src="/uploads/default/original/1X/b.png" width="80" height="80"></p>';
    const kept = [{ url: 'https://discuss.eroscripts.com/uploads/default/original/1X/a.jpg', from: 'post' }];
    markTopic(state, 7, 'candidate', 0, RULES_VERSION, postInfo({ id: 7, title: 'Tracer rides' }, { image_url: 'https://cdn/rep.webp', post_stream: { posts: [{ cooked }] } }));
    expect(state.topics[7]).toMatchObject({ images: kept, imagesVersion: IMAGES_VERSION });
    markTopic(state, 7, 'candidate', 0, RULES_VERSION, postInfo({ id: 7, title: 'Tracer rides' }));
    expect(state.topics[7]).toMatchObject({ images: kept, imagesVersion: IMAGES_VERSION });
    // A payload without images is remembered as read (no --titles again).
    markTopic(state, 8, 'no-video', 0, RULES_VERSION, postInfo({ id: 8, title: 'Plain' }, { post_stream: { posts: [{ cooked: '<p>text</p>' }] } }));
    expect(state.topics[8].images).toEqual([]);
    expect(topicsMissingInfo(state, [7, 8])).toEqual([]);
  });

  describe('images from replies', () => {
    const up = (name, w = 690, h = 388) => `<img src="https://eroscripts-discourse.eroscripts.com/original/4X/a/b/c/${name}" width="${w}" height="${h}">`;
    const at = (name) => `https://eroscripts-discourse.eroscripts.com/original/4X/a/b/c/${name}`;
    const sha = (ch) => ch.repeat(40);
    const post = (username, cooked, n = 1) => ({ id: 100 + n, post_number: n, username, cooked });

    it('keeps the pictures replies show after the first post\'s, each with where it comes from', () => {
      const data = { image_url: at(`${sha('b')}.jpeg`), post_stream: { posts: [
        post('Mira', `<p>${up(`${sha('a')}.gif`)}${up(`${sha('b')}.jpeg`)}</p>`),
        post('Rook', `<p>my screenshot ${up(`${sha('c')}.png`)}</p>`, 2),
        post('Mira', `<p>another angle ${up(`${sha('d')}.jpeg`)} and the preview again ${up(`${sha('a')}.gif`)}</p>`, 3),
      ] } };
      expect(postInfo({ id: 7, title: 'Rooftop' }, data).images).toEqual([
        // The topic's own image leads; the author's reply before anyone else's; the first post's upload once, as the post's.
        { url: at(`${sha('b')}.jpeg`), from: 'post' },
        { url: at(`${sha('a')}.gif`), from: 'post' },
        { url: at(`${sha('d')}.jpeg`), from: 'reply' },
        { url: at(`${sha('c')}.png`), from: 'reply' },
      ]);
    });

    it('never avatars, profile pictures, emoji, the forum\'s own images or a quoted post\'s pictures', () => {
      const quote = '<aside class="quote no-group" data-username="Mira" data-post="1" data-topic="7"><div class="title">'
        + '<img alt="" width="24" height="24" src="https://eroscripts-discourse.eroscripts.com/user_avatar/discuss.eroscripts.com/mira/48/1_2.png" class="avatar"> Mira:</div>'
        + `<blockquote><p>${up(`${sha('e')}.jpeg`)}</p><aside class="onebox"><article>${up(`${sha('f')}.jpeg`)}</article></aside>${up(`${sha('9')}.jpeg`)}</blockquote></aside>`;
      const furniture = [
        '<img src="https://eroscripts-discourse.eroscripts.com/user_avatar/discuss.eroscripts.com/rook/288/9_2.png" width="288" height="288">',
        '<img src="https://discuss.eroscripts.com/letter_avatar_proxy/v4/letter/r/8c91d9/288.png" width="288" height="288">',
        '<img src="https://avatars.discourse-cdn.com/v4/letter/r/8c91d9/288.png" width="288" height="288">',
        '<img src="https://discuss.eroscripts.com/images/emoji/twitter/heart.png?v=12" title=":heart:" class="emoji" width="20" height="20">',
        `<img src="${at(`${sha('7')}.png`)}" class="emoji emoji-custom only-emoji" width="300" height="300">`,
        '<img src="https://discuss.eroscripts.com/images/discourse-logo-sketch.png" width="600" height="300">',
        '<img src="https://eroscripts-discourse.eroscripts.com/assets/banner.png" width="600" height="300">',
        '<img src="https://discuss.eroscripts.com/plugins/x/badge.png" class="badge-image" width="600" height="300">',
      ].join('');
      const data = { post_stream: { posts: [
        post('Mira', `<p>${up(`${sha('a')}.jpeg`)}</p>`),
        post('Rook', `${quote}<p>thanks! ${furniture}</p><p>${up(`${sha('c')}.jpeg`)}</p>`, 2),
      ] } };
      expect(postInfo(null, data).images).toEqual([{ url: at(`${sha('a')}.jpeg`), from: 'post' }, { url: at(`${sha('c')}.jpeg`), from: 'reply' }]);
    });

    it('reads the reply pages a scan loaded for video links, and makes no request of its own', async () => {
      const realFetch = globalThis.fetch;
      const asked = [];
      const all = [post('Mira', 'the script'), ...Array.from({ length: 24 }, (_, i) => post(i === 22 ? 'Mira' : 'Rook', i === 22 ? `late preview ${up(`${sha('d')}.jpeg`)}` : 'thanks', i + 2))];
      globalThis.fetch = vi.fn(async (url) => {
        const ids = [...decodeURIComponent(String(url)).matchAll(/post_ids\[\]=(\d+)/g)].map((m) => Number(m[1]));
        asked.push(ids);
        return { ok: true, status: 200, text: async () => JSON.stringify({ post_stream: { posts: all.filter((p) => ids.includes(p.id)) } }) };
      });
      try {
        const data = { post_stream: { posts: all.slice(0, 20), stream: all.map((p) => p.id) } };
        // The payload alone (--titles, a post judged without reading its replies): the first 20 posts.
        expect(postInfo(null, data).images).toEqual([]);
        expect(asked).toEqual([]);
        const { EroScriptsAPI } = await import('../../shared/eroscripts-api.js');
        const replies = await topicReplies(new EroScriptsAPI(), { wait: async () => {} }, 7, data);
        expect(asked).toHaveLength(1);
        expect(postInfo(null, data, replies).images).toEqual([{ url: at(`${sha('d')}.jpeg`), from: 'reply' }]);
        expect(asked).toHaveLength(1);
      } finally {
        globalThis.fetch = realFetch;
      }
    });

    it('a record from before images said where they come from reads as first-post images', () => {
      expect(imageUrl('https://cdn/a.jpg')).toBe('https://cdn/a.jpg');
      expect(imageFrom('https://cdn/a.jpg')).toBe('post');
      expect([imageUrl({ url: 'https://cdn/b.jpg', from: 'reply' }), imageFrom({ url: 'https://cdn/b.jpg', from: 'reply' })]).toEqual(['https://cdn/b.jpg', 'reply']);
      expect([imageUrl({ from: 'reply' }), imageUrl(null), imageFrom({ url: 'x', from: 'somewhere' })]).toEqual([null, null, 'post']);
    });
  });

  it('lists judged posts without a title or images, and waiting ones whose images are picked the old way, waiting ones first; fills them in without touching the verdict, and skips gone ones', () => {
    const state = emptyScoutState();
    markTopic(state, 5, 'excluded', 0);
    markTopic(state, 9, 'no-video', 0);
    markTopic(state, 7, 'candidate', 0, RULES_VERSION, { title: 'Has one' });
    markTopic(state, 8, 'candidate', 0, RULES_VERSION, { title: 'Has both', images: [], imagesVersion: IMAGES_VERSION });
    markTopic(state, 6, 'candidate', 0, RULES_VERSION, { title: 'Older pick', images: ['https://cdn/banner.png'], imagesVersion: IMAGES_VERSION - 1 });
    markTopic(state, 3, 'no-video', 0);
    state.topics[3].gone = true;
    // 6 has images, picked the old way: only a waiting post is read again for that (its pictures show).
    expect(topicsMissingInfo(state)).toEqual([9, 7, 5]);
    expect(topicsMissingInfo(state, [5, 99, 8, 3])).toEqual([5, 9, 7]);
    expect(topicsMissingInfo(state, [6, 8])).toEqual([6, 9, 7, 5]);
    addPostInfo(state, 9, { title: 'Kiriko', created_at: '2025-03-01T00:00:00Z', image_url: 'https://cdn/x.webp', post_stream: { posts: [{ username: 'Ent_Duke', cooked: '<p><img src="https://cdn/x.webp" width="640" height="360"></p>' }] } });
    addPostInfo(state, 7, { title: 'Has one', post_stream: { posts: [{ username: 'Croove', cooked: '<p>no images</p>' }] } });
    addPostInfo(state, 6, { title: 'Older pick', post_stream: { posts: [{ username: 'Croove', cooked: '<p><img src="https://cdn/banner.png" width="690" height="172"></p>' }] } });
    addPostInfo(state, 5, null);
    expect(state.topics[9]).toMatchObject({ verdict: 'no-video', at: new Date(0).toISOString(), title: 'Kiriko', author: 'Ent_Duke', image: 'https://cdn/x.webp', images: [{ url: 'https://cdn/x.webp', from: 'post' }] });
    expect(state.topics[7]).toMatchObject({ verdict: 'candidate', title: 'Has one', images: [] });
    expect(state.topics[6]).toMatchObject({ images: [], imagesVersion: IMAGES_VERSION });
    expect(state.topics[5].gone).toBe(true);
    expect(topicsMissingInfo(state, [6, 7, 8, 9])).toEqual([]);
  });

  // Like feed(), with post `id` last active `id - 100` days after 2025-01-01.
  const DAY = 864e5;
  const bumpedOf = (id) => new Date(Date.UTC(2025, 0, 1) + (id - 100) * DAY).toISOString();
  const datedFeed = (n) => {
    const f = feed(n);
    return { reads: f.reads, listPage: async (tag, page) => {
      const r = await f.listPage(tag, page);
      return { ...r, topics: r.topics.map((t) => ({ ...t, bumped: bumpedOf(t.id) })) };
    } };
  };

  it('keeps posts a stopped run listed but never judged, though the cursor moved past them', async () => {
    const state = emptyScoutState();
    const f = feed(300);
    const limited = async (tag, page) => { if (page === 3) throw new Error('Rate limited'); return f.listPage(tag, page); };
    await expect(listFeed(state, 'mmd', limited, { maxNew: 2, backfill: 3, keepPending: true })).rejects.toThrow('Rate limited');
    expect(state.feeds.mmd.backfillPage).toBe(3);
    const left = normalizeScoutState(JSON.parse(JSON.stringify(state))); // as the next run reads it
    expect(pendingTopics(left).map((t) => t.id)).toEqual(Array.from({ length: 90 }, (_, i) => 300 - i));
    markTopic(left, 300, 'candidate');
    markTopic(left, 299, 'no-video');
    expect(pendingTopics(left)).toHaveLength(88);
    expect(normalizeScoutState({ version: 1, feeds: {}, topics: {} }).pending).toEqual({});
  });

  it('backfills down to --since, skips older posts, and stays there until an earlier date', async () => {
    const state = emptyScoutState();
    const f = datedFeed(300); // ids 100 and up are active since 2025-01-01, page 7 (ids 90..61) is all older
    const r = await listFeed(state, 'multi-axis', f.listPage, { maxNew: 1, backfill: 50, since: '2025-01-01' });
    expect(f.reads).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(r.topics.map((t) => t.id)).toEqual(Array.from({ length: 201 }, (_, i) => 300 - i));
    expect(state.feeds['multi-axis']).toMatchObject({ backfillPage: 6, doneSince: '2025-01-01', exhausted: false }); // back on the first page with older posts
    markAll(state, r.topics);

    const plain = datedFeed(300);
    await listFeed(state, 'multi-axis', plain.listPage, { maxNew: 1, backfill: 2 });
    expect(plain.reads).toEqual([0]);
    const later = datedFeed(300);
    await listFeed(state, 'multi-axis', later.listPage, { maxNew: 1, backfill: 2, since: '2025-02-01' });
    expect(later.reads).toEqual([0]);

    const earlier = datedFeed(300);
    const more = await listFeed(state, 'multi-axis', earlier.listPage, { maxNew: 1, backfill: 2, since: '2024-12-01' });
    expect(earlier.reads).toEqual([0, 6, 7]);
    expect(more.topics.filter((t) => !seenTopic(state, t.id)).map((t) => t.id)).toEqual(Array.from({ length: 31 }, (_, i) => 99 - i)); // down to id 69 = 2024-12-01
  });

  it('judges a no-video post again after new activity, other verdicts never', async () => {
    const state = emptyScoutState();
    const at = Date.parse('2026-10-01T00:00:00Z');
    markTopic(state, 5, 'no-video', at);
    markTopic(state, 7, 'excluded', at);
    expect(needsJudging(state, { id: 5, bumped: '2026-10-02T00:00:00Z' })).toBe(true);
    expect(needsJudging(state, { id: 5, bumped: '2026-09-30T00:00:00Z' })).toBe(false);
    expect(needsJudging(state, { id: 5 })).toBe(false);
    expect(needsJudging(state, { id: 7, bumped: '2026-10-02T00:00:00Z' })).toBe(false);
    expect(needsJudging(state, { id: 8 })).toBe(true);

    // A bumped no-video post on the first page keeps the scan reading, and waits as pending.
    const seen = emptyScoutState();
    markAll(seen, (await listFeed(emptyScoutState(), 'mmd', datedFeed(300).listPage, { maxNew: 10, backfill: 0 })).topics);
    const quiet = datedFeed(300);
    await listFeed(seen, 'mmd', quiet.listPage, { maxNew: 3, backfill: 0, keepPending: true });
    expect(quiet.reads).toEqual([0]);
    markTopic(seen, 290, 'no-video', 0); // judged long before its last activity
    const bumped = datedFeed(300);
    await listFeed(seen, 'mmd', bumped.listPage, { maxNew: 3, backfill: 0, keepPending: true });
    expect(bumped.reads).toEqual([0, 1]);
    expect(pendingTopics(seen).map((t) => t.id)).toEqual([290]);
  });

  it("records how far back a feed's listing reached, not counting posts --since skipped", async () => {
    const state = emptyScoutState();
    await listFeed(state, 'animation', datedFeed(300).listPage, { maxNew: 1, backfill: 2 });
    expect(state.feeds.animation.reached).toBe(bumpedOf(211)); // pages 0-2: ids 300..211
    expect(feedProgress(state.feeds.animation)).toBe(`p3, back to ${bumpedOf(211).slice(0, 10)}`);
    await listFeed(state, 'animation', datedFeed(300).listPage, { maxNew: 1, backfill: 1 }); // top page again, then page 3
    expect(state.feeds.animation.reached).toBe(bumpedOf(181));

    const dated = emptyScoutState();
    await listFeed(dated, 'multi-axis', datedFeed(300).listPage, { maxNew: 1, backfill: 50, since: '2025-01-01' });
    expect(dated.feeds['multi-axis'].reached).toBe(bumpedOf(100));
  });

  it('lists the real feed by default and stops its backfill at its own date without --since', async () => {
    expect(FEED_TAGS).toContain('real');
    expect(feedSince('real')).toBe('2025-01-01');
    expect(feedSince('real', '2024-06-01')).toBe('2024-06-01'); // --since wins
    expect(feedSince('animation')).toBeNull();

    const state = emptyScoutState();
    expect(scoutStatus(state).find((l) => l.trim().startsWith('real'))).toMatch(/^\s+real\s+p0, stops at 2025-01-01$/);
    // Hourly runs, 2 backfill pages each: ids 100 and up are active since 2025-01-01, page 7 is all older.
    const reads = [];
    const listed = [];
    for (let run = 0; run < 6; run++) {
      const f = datedFeed(300);
      const r = await listFeed(state, 'real', f.listPage, { maxNew: 3, backfill: 2, since: feedSince('real') });
      reads.push(f.reads);
      listed.push(...r.topics.map((t) => t.id));
      markAll(state, r.topics);
    }
    expect(reads).toEqual([[0, 1, 2, 3, 4], [0, 5, 6], [0, 7], [0], [0], [0]]);
    expect(Math.min(...listed)).toBe(100); // nothing last active before the date
    expect(state.feeds.real).toMatchObject({ doneSince: '2025-01-01', exhausted: false });
    expect(scoutStatus(state).find((l) => l.trim().startsWith('real'))).toMatch(/real\s+done to 2025-01-01 \(p6\)$/);
  });

  it('finds posts with the given verdicts judged under older rules, newest first, leaving pending ones to the scan', () => {
    const state = emptyScoutState();
    markTopic(state, 10, 'no-video', 0, RULES_VERSION - 1);
    markTopic(state, 30, 'no-video', 0, RULES_VERSION - 2);
    markTopic(state, 20, 'no-video');
    markTopic(state, 40, 'excluded', 0, RULES_VERSION - 1);
    markTopic(state, 50, 'no-video', 0, RULES_VERSION - 1);
    state.pending[50] = { id: 50 };
    expect(staleTopicIds(state, ['no-video'])).toEqual([30, 10]);
    expect(staleTopicIds(state, ['no-video', 'excluded'])).toEqual([40, 30, 10]);
  });

  it('keeps earlier candidates until every scene is fetched, drops posts turned down or breaking the content rules, and ranks monsters lower', () => {
    const c = (id, likes, ...videos) => ({ id, likes, title: 'X', tags: ['vaginal'], scenes: videos.map((name) => ({ video: { name } })) });
    const done = new Set(['1|a.mp4', '2|b.mp4']);
    const merged = mergeCandidates([c(1, 5, 'a.mp4'), c(2, 3, 'b.mp4', 'c.mp4'), c(3, 9, 'd.mp4'), { ...c(5, 8, 'f.mp4'), tags: ['tentacle', 'vaginal'] }],
      [c(4, 7, 'e.mp4'), c(2, 4, 'b.mp4', 'c.mp4'), { ...c(6, 6, 'g.mp4'), title: '[AidenHet] Rio' }],
      (id, v) => done.has(`${id}|${v}`), new Set([3]));
    expect(merged.map((x) => x.id)).toEqual([4, 2, 5]);
  });

  describe('swipes (npm run scout:report deck)', () => {
    const single = { id: 343669, title: 'X', tags: ['vaginal'], likes: 0, scenes: [{ video: { name: 'a.mp4' } }] };
    const strong = { ...single, id: 2, tags: ['vaginal', 'x-tag', 'y-tag'], scenes: [{ axes: ['twist'], video: { name: 'a.mp4' } }] };
    const strongScoring = { tagScores: { 'x-tag': 10, 'y-tag': 10 } };
    const swipes = (dirs) => readSwipes({ version: 1, swipes: Object.fromEntries(Object.entries(dirs).map(([id, dir]) => [id, { dir, at: '2026-11-13T15:00:00.000Z' }])) });

    it('reads right swipes as wanted and left ones as hidden, ignoring anything else', () => {
      const s = readSwipes({ version: 1, swipes: { 1: { dir: 'right' }, 2: { dir: 'left' }, x: { dir: 'right' }, 3: { dir: 'up' }, 4: null, '-5': { dir: 'right' } } });
      expect([...s.wanted]).toEqual([1]);
      expect([...s.hidden]).toEqual([2]);
      for (const json of [null, {}, { swipes: 'x' }]) expect(readSwipes(json)).toEqual({ wanted: new Set(), hidden: new Set() });
    });

    it('auto-fetches a post swiped right though single-axis and scoring low', () => {
      expect(autoFetchPick(single)).toBe(false);
      expect(autoFetchPick(single, swipes({ 343669: 'right' }).wanted)).toBe(true);
    });

    it('never auto-fetches an unswiped post, however high it scores (no score threshold)', () => {
      expect(candidateScore(strong, strongScoring)).toBeGreaterThan(20);
      expect(autoFetchPick(strong)).toBe(false);
      expect(autoFetchPick(strong, swipes({ 2: 'left' }).wanted)).toBe(false);
      expect(autoFetchPick(single, swipes({ 343669: 'left' }).wanted)).toBe(false);
      expect(autoFetchPick(single, swipes({}).wanted)).toBe(false);
    });
  });

  it('scores a saved list again under the current weights', () => {
    const saved = { id: 1, title: 'X', tags: ['vaginal'], likes: 0, score: 1, scenes: [{ axes: ['twist'], video: { name: 'a.mp4' } }] };
    const [c] = mergeCandidates([saved], [], () => false);
    expect(c.score).toBe(scoreCandidate({ handmadeTwist: true }));
  });

  it('scores saved and fresh candidates with the user\'s tag scores', () => {
    const c = (id, tags) => ({ id, title: `Scene ${id}`, tags: ['vaginal', ...tags], likes: 0, score: 1, scenes: [{ video: { name: `${id}.mp4` } }] });
    const plain = mergeCandidates([c(1, ['pov']), c(2, ['ahegao'])], [c(3, [])], () => false);
    const scored = mergeCandidates([c(1, ['pov']), c(2, ['ahegao'])], [c(3, [])], () => false, new Set(), { tagScores: { ahegao: 3, POV: 1, pov: -2 } });
    const by = (list) => Object.fromEntries(list.map((x) => [x.id, x.score]));
    expect(by(scored)).toEqual({ 1: by(plain)[1] - D.pov - 2, 2: by(plain)[2] + 3, 3: by(plain)[3] });
    expect(scored.map((x) => x.id)).toEqual([2, 3, 1]);
  });

  it("saves each candidate's scoring tags and creampie flag, following the user's tag scores", () => {
    const c = (id, tags, title = `Scene ${id}`) => ({ id, title, tags, likes: 0, scenes: [{ video: { name: `${id}.mp4` } }] });
    const saved = [c(1, ['creampie', 'POV', 'vaginal']), c(2, ['anal-creampie', 'ahegao']), c(3, ['riding'], 'Creampie compilation'), c(4, ['tentacle'])];
    const byId = (list) => Object.fromEntries(list.map((x) => [x.id, x]));
    const plain = byId(mergeCandidates(saved, [], () => false));
    expect(plain[1]).toMatchObject({ tagScores: { creampie: D.creampie, pov: D.pov }, creampie: true });
    expect(plain[2]).toMatchObject({ tagScores: { 'anal-creampie': D['anal-creampie'] }, creampie: true });
    // The ranking counts the creampie group by its tags only: a title naming it isn't one.
    expect(plain[3]).toMatchObject({ tagScores: { riding: D.riding }, creampie: false });
    expect(plain[4]).toMatchObject({ tagScores: { tentacle: D.tentacle }, creampie: false });
    const changed = byId(mergeCandidates(saved, [], () => false, new Set(), { tagScores: { pov: 0, ahegao: 3, creampie: -1 } }));
    expect(changed[1]).toMatchObject({ tagScores: { creampie: -1 }, creampie: true });
    expect(changed[2].tagScores).toEqual({ 'anal-creampie': D['anal-creampie'], ahegao: 3 });
    expect(scoredCandidate(saved[0], { tagScores: { ahegao: 3 } })).toMatchObject({ score: candidateScore(saved[0]), tagScores: { creampie: D.creampie, pov: D.pov }, creampie: true });
  });

  it('re-ranks a saved list when a favourite is removed or added, matching title, tags and author', () => {
    const c = (id, extra) => ({ id, title: `Scene ${id}`, tags: ['vaginal'], likes: 0, scenes: [{ axes: ['twist'], video: { name: `${id}.mp4` } }], favourite: null, ...extra });
    const saved = [c(1, { favourite: 'ScyllaHMV', author: 'ScyllaHMV' }), c(2, { likes: 20 }), c(3, { tags: ['vaginal', 'candy-love'] }), c(4, { author: 'shayuki' })];
    const before = mergeCandidates(saved, [], () => false);
    expect(before.map((x) => x.id)).toEqual([1, 2, 3, 4]);
    const after = mergeCandidates(saved, [], () => false, new Set(), {}, ['Candy Love', 'Shayuki']);
    expect(after.map((x) => [x.id, x.favourite])).toEqual([[3, 'Candy Love'], [4, 'Shayuki'], [2, null], [1, null]]);
    expect(after.find((x) => x.id === 1).score).toBe(scoreCandidate({ handmadeTwist: true }));
    expect(after.find((x) => x.id === 3).score).toBe(scoreCandidate({ handmadeTwist: true, artistInLibrary: true, favourite: true }));
    // Without the favourites the saved ones stand.
    expect(mergeCandidates(saved, [], () => false, new Set(), { favouriteScore: 0 }).map((x) => x.favourite)).toEqual(['ScyllaHMV', null, null, null]);
  });
});

describe('search feeds (posts naming VRBangers)', () => {
  function fakeForum(pages) {
    const calls = [];
    const api = {
      async listFreeSearchTopics(q, page) { calls.push(['search', q, page]); return pages[page] || { topics: [], more: false }; },
      async listFreeTagTopics(tag, page) { calls.push(['tag', tag, page]); return { topics: [], more: false }; },
    };
    return { api, calls };
  }
  const listed = (id, bumped = '2026-09-01T00:00:00Z') => ({ id, title: `VRBangers - Scene ${id}`, tags: ['vr', 'real'], likes: 1, bumped });

  it('is a feed --feeds takes, listed by forum search, with its own backfill cursor', async () => {
    expect(ALL_FEEDS).toEqual([...FEED_TAGS, 'vrbangers', 'slr']);
    const { api, calls } = fakeForum({
      0: { topics: [listed(338156), listed(336077)], more: true },
      1: { topics: [listed(321639)], more: true },
      2: { topics: [listed(170767)], more: false },
    });
    const waits = { forum: 0, search: 0 };
    const listPage = feedPage(api, { pacer: { wait: async () => { waits.forum++; } }, searchPacer: { wait: async () => { waits.search++; } } });
    const state = emptyScoutState();
    state.feeds['multi-axis'] = { backfillPage: 7, exhausted: false };
    const r = await listFeed(state, 'vrbangers', listPage, { maxNew: 1, backfill: 1, keepPending: true });
    expect(r.topics.map((t) => t.id)).toEqual([338156, 336077, 321639]);
    expect(calls).toEqual([['search', 'vrbangers', 0], ['search', 'vrbangers', 1]]);
    expect(state.feeds.vrbangers).toMatchObject({ backfillPage: 2, exhausted: false });
    expect(state.feeds['multi-axis'].backfillPage).toBe(7);
    expect(Object.keys(state.pending).map(Number).sort()).toEqual([321639, 336077, 338156]);
    expect(waits).toEqual({ forum: 2, search: 2 });

    const next = await listFeed(state, 'vrbangers', listPage, { maxNew: 0, backfill: 2 });
    expect(next.topics.map((t) => t.id)).toEqual([170767]);
    expect(state.feeds.vrbangers.exhausted).toBe(true);
  });

  it('tag feeds still read their tag, without the search pace', async () => {
    const { api, calls } = fakeForum({});
    const searched = [];
    await feedPage(api, { pacer: { wait: async () => {} }, searchPacer: { wait: async () => { searched.push(1); } } })('multi-axis', 3);
    expect(calls).toEqual([['tag', 'multi-axis', 3]]);
    expect(searched).toEqual([]);
  });

  it('turns forum errors into the scout errors', async () => {
    const pacer = { wait: async () => {} };
    const answer = (r) => feedPage({ listFreeSearchTopics: async () => r }, { pacer, searchPacer: pacer });
    await expect(answer({ topics: [], rateLimited: true })('vrbangers', 0)).rejects.toBeInstanceOf(RateLimitedError);
    await expect(answer({ topics: [], authExpired: true })('vrbangers', 0)).rejects.toBeInstanceOf(SessionExpiredError);
    await expect(answer({ topics: [], error: 'boom' })('vrbangers', 0)).rejects.toThrow('boom');
  });
});

describe('addLibrarySource', () => {
  it("adds the scout's folder as a source once, a trailing slash counting as the same path", () => {
    let n = 0;
    const newId = () => `id${++n}`;
    const playlists = [{ id: 'p', name: 'Mine', videoPaths: ['/x.mp4'] }];
    const config = { settings: { library: { sources: [{ id: 's', name: 'Other', path: '/GVP/Other' }] } }, playlists: structuredClone(playlists) };
    const folder = { name: 'EroScripts', path: '/GVP/EroScripts' };
    expect(addLibrarySource(config, folder, { newId })).toBe(true);
    expect(addLibrarySource(config, { ...folder, path: '/GVP/EroScripts/' }, { newId })).toBe(false);
    expect(config.settings.library.sources).toEqual([
      { id: 's', name: 'Other', path: '/GVP/Other' },
      { id: 'id1', name: 'EroScripts', path: '/GVP/EroScripts', enabled: true },
    ]);
    expect(config.playlists).toEqual(playlists);
  });

  it('creates the library settings it needs and never adds playlists', () => {
    const config = {};
    expect(addLibrarySource(config, { name: 'FapTap', path: '/in' }, { newId: () => 'new' })).toBe(true);
    expect(config).toEqual({ settings: { library: { sources: [{ id: 'new', name: 'FapTap', path: '/in', enabled: true }] } } });
  });
});

describe('files downloaded by hand', () => {
  const pd = (name, id, size) => ({ name, host: 'pixeldrain', url: `https://pixeldrain.com/api/file/${id}?download`, ...(size ? { size } : {}) });
  const post = (id, scenes) => ({ id, title: `Post ${id}`, url: `https://discuss.eroscripts.com/t/${id}`, scenes });

  it('lists every pixeldrain script and video of a post once, with its viewer page, and skips fetched scenes and other hosts', () => {
    const queue = [
      post(1, [{ scripts: [pd('a.funscript', 'S1'), pd('a.roll.funscript', 'S2')], video: pd('a.mp4', 'V1', 5e8) }]),
      post(2, [{ scripts: files('b.funscript'), video: { name: 'b.mp4', host: 'mega', url: 'https://mega.nz/file/x' } }]),
      post(3, [
        { scripts: [pd('c.funscript', 'S3')], video: pd('c1.mp4', 'V2') },
        { scripts: [pd('c.funscript', 'S3')], video: pd('c2.mp4', 'V3') },
      ]),
    ];
    const r = manualDownloads(queue, (id, video) => id === 3 && video === 'c1.mp4');
    expect(r.map((p) => [p.id, p.files.map((f) => f.name)])).toEqual([
      [1, ['a.funscript', 'a.roll.funscript', 'a.mp4']],
      [3, ['c.funscript', 'c2.mp4']],
    ]);
    expect(r[0].files[2]).toEqual({ name: 'a.mp4', size: 5e8, page: 'https://pixeldrain.com/u/V1' });
    expect(manualListText(r, { folder: '/Users/x/Downloads/for-fs', generatedAt: 'now' })).toContain('--fetch --ids 1,3');
  });

  it('takes a saved file by name whatever its Unicode form, and only at the listed size', () => {
    const nfd = 'オーヴェルツィア.mp4'.normalize('NFD');
    const entries = [{ name: nfd, path: `/d/${nfd}`, size: 100 }, { name: 'other.mp4', path: '/d/other.mp4', size: 100 }];
    expect(findLocalCopy({ name: 'オーヴェルツィア.mp4'.normalize('NFC'), size: 100 }, entries)?.path).toBe(`/d/${nfd}`);
    expect(findLocalCopy({ name: 'オーヴェルツィア.mp4', size: 99 }, entries)).toBe(null);
    expect(findLocalCopy({ name: 'other.mp4' }, entries)?.path).toBe('/d/other.mp4');
    expect(findLocalCopy({ name: 'missing.mp4' }, entries)).toBe(null);
  });
});

describe('scenes packed in archives', () => {
  const rar = (name, size = 1e9) => ({ name, size, host: 'pixeldrain', url: `https://pixeldrain.com/api/file/${name}?download` });

  it('makes one packed scene per archive', () => {
    const scenes = archiveScenes([rar('lucyhowsthis.rar'), rar('lucyhowsthis.rar'), { name: 'notes.txt', host: 'forum' }, rar('b.zip')]);
    expect(scenes.map((s) => [s.base, s.packed, s.video.name])).toEqual([['lucyhowsthis', true, 'lucyhowsthis.rar'], ['b', true, 'b.zip']]);
    expect(isArchiveName('a.7z') && isArchiveName('A.RAR') && !isArchiveName('a.mp4')).toBe(true);
  });

  it('plans the unpacked files like a post: TCode channels become axes, single-axis scenes too', () => {
    const f = (name) => ({ name, path: `/x/${name}`, size: 10 });
    const files = [f('eve massage.funscript'), f('eve massage.L1.funscript'), f('eve massage.R2.funscript'), f('eve massage_8K_180_LR.mp4'), f('solo dance.funscript'), f('solo dance.mp4'), f('._eve massage.mp4')];
    const scenes = unpackedScenes(files, { vr: true });
    expect(scenes.map((s) => [s.video.name, s.axes]).sort()).toEqual([['eve massage_8K_180_LR.mp4', ['pitch', 'surge']], ['solo dance.mp4', []]]);
    const eve = scenes.find((s) => s.axes.length);
    expect(eve.scripts.map((s) => s.path).sort()).toEqual(['/x/eve massage.L1.funscript', '/x/eve massage.R2.funscript', '/x/eve massage.funscript']);
  });
});

describe('megaKeyOk', () => {
  it.each([
    ['https://mega.nz/folder/oQNGyIhS#vJHgymgVZaY-yh5iosOEAA', true],
    ['https://mega.nz/folder/ZJsyzS7C#jpNRRnpWZQifEG95MuEXWg4', false],
    ['https://mega.nz/file/jhNmXDIT#a0Z55-kDAyiD7fBXpBkRhASIcyaYeTUq1ast9XfJvA0', true],
    ['https://mega.nz/file/jhNmXDIT#a0Z55-kDAyiD7fBXpBkRhASIcyaYeTUq1ast9XfJvA', false],
    ['https://mega.nz/#F!abcdefgh!vJHgymgVZaY-yh5iosOEAA', true],
    ['https://mega.nz/folder/oQNGyIhS', false],
  ])('%s → %s', (url, ok) => {
    expect(megaKeyOk(url)).toBe(ok);
  });
});

describe('findLocalCopy with a browser copy suffix', () => {
  it('takes `name (1).ext` when the name itself isn\'t there, at the listed size', () => {
    const entries = [{ name: 'Kunoichi Queens (1).mp4', path: '/d/k1', size: 5 }];
    expect(findLocalCopy({ name: 'Kunoichi Queens.mp4', size: 5 }, entries)?.path).toBe('/d/k1');
    expect(findLocalCopy({ name: 'Kunoichi Queens.mp4', size: 6 }, entries)).toBe(null);
    expect(findLocalCopy({ name: 'Kunoichi Queens.mp4' }, [...entries, { name: 'Kunoichi Queens.mp4', path: '/d/k', size: 5 }])?.path).toBe('/d/k');
  });
});

describe('script previews for the swipe deck', () => {
  it('gives the length and the speed per bin in position units per second', () => {
    // 0→100 in 1 s (100 u/s), then rests at 100 for 1 s, out of order and with a junk action.
    const p = scriptPreview({ actions: [{ at: 2000, pos: 100 }, { at: 0, pos: 0 }, { at: 1000, pos: 100 }, { at: 'x', pos: 5 }] }, 2);
    expect(p).toEqual({ durationMs: 2000, heat: [100, 0] });
    expect(scriptPreview({ actions: [{ at: 0, pos: 0 }, { at: 9000, pos: 90 }] }).heat).toHaveLength(HEAT_BINS);
  });

  it('marks an unreadable or empty script as read, with nothing to show', () => {
    expect(scriptPreview(null)).toEqual({ durationMs: null, heat: [] });
    expect(scriptPreview({ actions: [{ at: 500, pos: 10 }] })).toEqual({ durationMs: 500, heat: [] });
  });

  it('reads the stroke script, not an axis script', () => {
    const roll = { url: 'r', axis: 'roll' }; const main = { url: 'm', axis: '' };
    expect(mainScriptOf({ scripts: [roll, main] })).toBe(main);
    expect(mainScriptOf({ scripts: [roll] })).toBe(roll);
    expect(mainScriptOf({ packed: { url: 'a.rar' }, scripts: [] })).toBeNull();
  });

  it('lists waiting posts whose first scene has no preview yet, best score first', () => {
    const sc = (extra = {}) => ({ scripts: [{ url: 'u', axis: '' }], ...extra });
    const list = [
      { id: 1, score: 3, scenes: [sc()] },
      { id: 2, score: 9, scenes: [sc()] },
      { id: 3, score: 20, scenes: [sc({ heat: [] })] },                   // read already (unreadable)
      { id: 4, score: 30, scenes: [{ packed: { url: 'a.zip' }, scripts: [] }] }, // nothing to read
      { id: 5, score: 9, scenes: [sc()] },
    ];
    expect(candidatesMissingPreview(list).map((c) => c.id)).toEqual([5, 2, 1]);
  });
});

describe('creatorWants', () => {
  it('takes the EroScripts posts wanted on the Creators site', () => {
    const json = {
      version: 1,
      creators: { 'eroscripts:9': { choice: 'want' } },
      posts: {
        'eroscripts:41415': { choice: 'want', at: 't', creator: 'sweetiefox' },
        'eroscripts:7': { choice: 'hide', at: 't', creator: 'ann' },
        'faptap:12': { choice: 'want', at: 't', creator: 'ann' },
        'eroscripts:abc': { choice: 'want' },
        'eroscripts:0': { choice: 'want' },
        'eroscripts:8': null,
      },
    };
    expect([...creatorWants(json)]).toEqual([41415]);
  });

  it('is empty without a file or posts', () => {
    expect(creatorWants(null).size).toBe(0);
    expect(creatorWants({ creators: {} }).size).toBe(0);
    expect(creatorWants({ posts: 'x' }).size).toBe(0);
  });

  it('adds to what --auto takes', () => {
    const wanted = new Set([...readSwipes({ swipes: { 5: { dir: 'right' } } }).wanted, ...creatorWants({ posts: { 'eroscripts:6': { choice: 'want' } } })]);
    expect([5, 6, 7].filter((id) => autoFetchPick({ id }, wanted))).toEqual([5, 6]);
  });
});

describe('smallestFirstOnHost', () => {
  const u = (name, host, size) => ({ name, sc: { video: { host, size } } });

  it('sorts one host\'s units by size in their own places; other hosts stay put, unknown sizes go last', () => {
    const pending = [u('a', 'pixeldrain', 7e9), u('m', 'mega', 9e9), u('b', 'pixeldrain'), u('c', 'pixeldrain', 1e8), u('f', 'forum', 1), u('d', 'pixeldrain', 2e8)];
    expect(smallestFirstOnHost(pending, 'pixeldrain').map((x) => x.name)).toEqual(['c', 'm', 'd', 'a', 'f', 'b']);
  });
});

describe('nextFetchUnit', () => {
  let n = 0;
  const u = (host, dir = `/lib/${host}/${n++}`) => ({ host, dir });

  it('caps each host so none takes every slot', () => {
    expect(HOST_SLOTS).toMatchObject({ slr: 1, mega: 2, pixeldrain: 2, rule34video: 2, pornhub: 2, pmvhaven: 3, forum: 4 });
    const running = [u('mega'), u('mega')];
    expect(nextFetchUnit([u('mega'), u('forum')], { running, parallel: 8 })).toBe(1);
    expect(nextFetchUnit([u('slr'), u('pixeldrain')], { running: [u('slr')], parallel: 8 })).toBe(1);
    expect(nextFetchUnit([u('pmvhaven')], { running: [u('pmvhaven'), u('pmvhaven')], parallel: 8 })).toBe(0);
    expect(nextFetchUnit([u('pmvhaven')], { running: [u('pmvhaven'), u('pmvhaven'), u('pmvhaven')], parallel: 8 })).toBe(-1);
  });

  it('takes the queue in order and stops at the parallel limit', () => {
    const pending = [u('forum'), u('mega')];
    expect(nextFetchUnit(pending, { running: [], parallel: 1 })).toBe(0);
    expect(nextFetchUnit(pending, { running: [u('pixeldrain')], parallel: 1 })).toBe(-1);
    expect(nextFetchUnit(pending, { running: [u('pixeldrain')], parallel: 2 })).toBe(0);
  });

  it('never starts a second unit on a folder a running one holds', () => {
    const pending = [u('forum', '/lib/a/Scene'), u('forum', '/lib/b/Other')];
    expect(nextFetchUnit(pending, { running: [u('mega', '/lib/a/Scene')], parallel: 4 })).toBe(1);
    expect(nextFetchUnit(pending.slice(0, 1), { running: [u('mega', '/lib/a/Scene')], parallel: 4 })).toBe(-1);
  });

  it('gives copies saved by hand no host limit, and an unknown host one slot', () => {
    expect(nextFetchUnit([u('local')], { running: [u('local'), u('local'), u('local'), u('local')], parallel: 8 })).toBe(0);
    expect(nextFetchUnit([u('other')], { running: [u('other')], parallel: 8 })).toBe(-1);
  });
});

describe('megaBandwidthUntil', () => {
  it('reads when MEGA\'s free bandwidth resets', () => {
    expect(megaBandwidthUntil('Bandwidth limit reached: 1520 seconds until it resets', Date.parse('2026-11-30T10:00:00Z'))).toBe('2026-11-30T10:25:20.000Z');
    expect(megaBandwidthUntil('mega: x.mp4 is gone')).toBeNull();
  });
});

describe('pixeldrain CAPTCHA record', () => {
  it('reads the file id of a download link or page', () => {
    expect(pixeldrainFileId('https://pixeldrain.com/api/file/AbC123?download')).toBe('AbC123');
    expect(pixeldrainFileId('https://pixeldrain.net/u/xY9')).toBe('xY9');
    expect(pixeldrainFileId('https://mega.nz/file/x')).toBeNull();
  });

  it('marks a file and clears it once downloaded, keeping the other hosts', () => {
    const hosts = { mega: { until: '2026-12-01T10:00:00Z' } };
    const marked = withPixeldrainCaptcha(hosts, 'AbC', '2026-12-01T09:00:00Z');
    expect(marked).toEqual({ mega: hosts.mega, pixeldrain: { captcha: { AbC: '2026-12-01T09:00:00Z' } } });
    expect(withPixeldrainCaptcha(marked, 'AbC', '2026-12-02T09:00:00Z')).toBeNull();
    expect(withPixeldrainCaptcha(marked, 'AbC', null)).toEqual({ mega: hosts.mega, pixeldrain: { captcha: {} } });
    expect(withPixeldrainCaptcha(hosts, 'AbC', null)).toBeNull();
    expect(withPixeldrainCaptcha(null, 'z', 'x')).toEqual({ pixeldrain: { captcha: { z: 'x' } } });
  });
});

describe('permanentFailure', () => {
  it('names the errors trying again won\'t fix', () => {
    expect(permanentFailure('ENOENT (-9): Object (typically, node or user) not found. Wrong password?')).toBe('gone');
    expect(permanentFailure('mega: Scene.mp4 is gone')).toBe('gone');
    expect(permanentFailure('pixeldrain: HTTP 404')).toBe('gone');
    expect(permanentFailure('MAC verification failed')).toBe('broken');
    expect(permanentFailure("can't unpack HGVR-PP-TBC.zip (unar: Archive parsing failed! (Data is corrupted.); bsdtar: Truncated input file); brew install unar")).toBe('broken');
    expect(permanentFailure("rule34video: downloaded video 3:15, script 2:36; not this scene's video")).toBe('wrong-video');
  });

  it('leaves the rest to be tried again', () => {
    expect(permanentFailure('Bandwidth limit reached: 1520 seconds until it resets')).toBeNull();
    expect(permanentFailure('pixeldrain: HTTP 403 (download it by hand: --manual-list)')).toBeNull();
    expect(permanentFailure("can't unpack a.rar (unar: not installed; bsdtar: Unrecognized archive format); brew install unar")).toBeNull();
    expect(permanentFailure('fetch failed')).toBeNull();
  });
});

describe('videos linked in replies', () => {
  const T = { id: 7, title: 'Mira - Rooftop Ride', tags: ['animation', 'riding'] };
  const link = (url) => `<a href="${url}">link</a>`;
  /** A link to a file on the fake file host. */
  const file = (name) => link(`https://files.test/${encodeURIComponent(name)}`);
  /** A link to a page of `seconds` on the fake streaming site. */
  const page = (seconds, title) => link(`https://tube.test/${seconds}/${encodeURIComponent(title)}`);
  const scriptPost = ['Mira', `My new script ${file('Rooftop Ride.funscript')}`];

  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  /** The faked forum: `posts` (`[username, html]`, the first post first) as a topic payload with its first 20, the rest served by id; `refuse`: every request answers that status. */
  function forum(posts, refuse) {
    const all = posts.map(([username, cooked], i) => ({ id: 500 + i, post_number: i + 1, username, cooked }));
    const asked = [];
    globalThis.fetch = vi.fn(async (url) => {
      const ids = [...decodeURIComponent(String(url)).matchAll(/post_ids\[\]=(\d+)/g)].map((m) => Number(m[1]));
      asked.push(ids);
      if (refuse) return { ok: false, status: refuse, text: async () => '' };
      return { ok: true, status: 200, text: async () => JSON.stringify({ post_stream: { posts: all.filter((p) => ids.includes(p.id)) } }) };
    });
    return { data: { post_stream: { posts: all.slice(0, 20), stream: all.map((p) => p.id) } }, asked };
  }

  /** judgePost over the faked forum and hosts. `read`: the posts whose links were looked up, in order; `asked`: the post ids of each forum request. */
  async function judge(posts, { topic = T, lengths = {}, libraryVideos = [], refuse = 0, pool = null } = {}) {
    const { data, asked } = forum(posts, refuse);
    const { EroScriptsAPI } = await import('../../shared/eroscripts-api.js');
    const pacer = { waits: 0, wait: async () => { pacer.waits += 1; } };
    const read = [];
    const post = await judgePost(topic, data, {
      libraryVideos,
      ...(pool ? { poolVideos: async () => { read.push('pool'); return pool.map((name) => ({ name, size: 1e9, host: 'gofile', url: `https://pool.test/${name}` })); } } : {}),
      loadReplies: () => topicReplies(new EroScriptsAPI(), pacer, topic.id, data),
      scriptMs: async (f) => lengths[f.name] ?? null,
      linkedFiles: async (html, reply) => {
        read.push(reply ? reply.number : 1);
        const files = [];
        for (const [, url] of html.matchAll(/href="(https:\/\/[^"]+)"/g)) {
          const onHost = url.match(/^https:\/\/files\.test\/(.+)$/);
          const onTube = url.match(/^https:\/\/tube\.test\/(\d+)\/(.+)$/);
          const onSlr = url.match(/^https:\/\/slr\.test\/(\d+)\/(.+)$/);
          if (onSlr) files.push({ name: `${decodeURIComponent(onSlr[2])}.mp4`, size: 0, host: 'slr', url, duration: Number(onSlr[1]) });
          if (onHost) files.push({ name: decodeURIComponent(onHost[1]), size: 1e8, host: 'mega', url });
          if (onTube) files.push({ name: `${decodeURIComponent(onTube[2])}.mp4`, size: 1e8, host: 'rule34video', url, duration: Number(onTube[1]) });
        }
        return { files, hosts: [], hostDown: html.includes('https://down.test/') };
      },
    });
    return { post, asked, read, waits: pacer.waits };
  }
  const scenesOf = (post) => post.scenes.map((sc) => [sc.base, sc.video.name, sc.fromReply]);

  it('takes a video naming the post from the video pools when neither the post nor its replies have one', async () => {
    const pool = ['Mira - POV - studio_rooftop-ride-7k_180x180_3dh_LR.mp4', 'Other Girl - studio_beach-day_180.mp4'];
    const { post, read } = await judge([scriptPost, ['Fan', '<p>thanks!</p>']], { pool });
    expect(scenesOf(post)).toEqual([['Rooftop Ride', pool[0], undefined]]);
    expect(post.scenes[0].video).toMatchObject({ host: 'gofile', fromPool: true });
    expect(post.hosts).toContain('gofile');
    expect(replyNote(post.scenes)).toBe('video from a video pool');
    expect(read).toEqual([1, 'pool']);
  });

  it('leaves the pools alone for a post with its video, and takes nothing from a pool that doesn\'t name the post', async () => {
    const own = await judge([['Mira', `${file('Rooftop Ride.funscript')} ${file('Rooftop Ride.mp4')}`]], { pool: ['Mira - rooftop-ride_180.mp4'] });
    expect(scenesOf(own.post)).toEqual([['Rooftop Ride', 'Rooftop Ride.mp4', undefined]]);
    expect(own.read).toEqual([1]);
    const reply = await judge([scriptPost, ['Mira', `the video ${file('final_export_v2.mp4')}`]], { pool: ['Mira - rooftop-ride_180.mp4'] });
    expect(scenesOf(reply.post)).toEqual([['Rooftop Ride', 'final_export_v2.mp4', 2]]);
    const none = await judge([scriptPost], { pool: ['Other Girl - studio_beach-day_180.mp4'] });
    expect(none.post.scenes).toEqual([]);
  });

  it('takes a pool file instead of a SexLikeReal video, and keeps the SexLikeReal one when no pool file fits', async () => {
    const slrPost = ['Mira', `${file('Rooftop Ride.funscript')} ${link(`https://slr.test/600/${encodeURIComponent('Rooftop Ride')}`)}`];
    const lengths = { 'Rooftop Ride.funscript': 600_000 };
    const swapped = await judge([slrPost], { lengths, pool: ['Mira - studio_rooftop-ride-7k_180.mp4'] });
    expect(swapped.post.scenes.map((sc) => [sc.video.host, sc.video.name])).toEqual([['gofile', 'Mira - studio_rooftop-ride-7k_180.mp4']]);
    const kept = await judge([slrPost], { lengths, pool: ['Other Girl - studio_beach-day_180.mp4'] });
    expect(kept.post.scenes.map((sc) => [sc.video.host, sc.video.name])).toEqual([['slr', 'Rooftop Ride.mp4']]);
  });

  it('takes a post\'s only video from its author\'s reply, as it would from the first post, and records the reply', async () => {
    const { post, asked } = await judge([scriptPost, ['Fan', '<p>thanks!</p>'], ['Mira', `forgot the video ${file('final_export_v2.mp4')}`]]);
    expect(scenesOf(post)).toEqual([['Rooftop Ride', 'final_export_v2.mp4', 3]]);
    expect(post.scenes[0].video).toMatchObject({ fromReply: 3, replyBy: 'Mira' });
    expect(replyNote(post.scenes)).toBe('video from reply #3 by Mira');
    expect(sceneSidecar({ id: 7, scenes: post.scenes }, post.scenes[0].video, 'Mira - Rooftop Ride.mp4', 'T')).toMatchObject({ fromReply: 3, replyBy: 'Mira' });
    // The topic payload already held every reply.
    expect(asked).toEqual([]);
  });

  it('takes a video someone else links when it names the script, and ignores one that doesn\'t without turning the post down', async () => {
    const named = await judge([scriptPost, ['Fan', `mirror ${file('Rooftop Ride 1080p.mp4')}`]]);
    expect(scenesOf(named.post)).toEqual([['Rooftop Ride', 'Rooftop Ride 1080p.mp4', 2]]);
    const other = await judge([scriptPost, ['Fan', `my favourite of hers ${file('Beach Day.mp4')}`]]);
    expect(other.post).toMatchObject({ ok: true, scenes: [], inLibrary: 0 });
  });

  it('pairs a lone script named by an id with someone else\'s video that names the post', async () => {
    const idPost = ['Mira', file('4696079.funscript')];
    expect(scenesOf((await judge([idPost, ['Fan', file('Rooftop Ride (Mira) 4K.mp4')]])).post)).toEqual([['4696079', 'Rooftop Ride (Mira) 4K.mp4', 2]]);
    expect((await judge([idPost, ['Fan', file('Beach Day (Mira) 4K.mp4')]])).post.scenes).toEqual([]);
  });

  it('takes a streaming page someone else links only when its length fits the script', async () => {
    const lengths = { 'Rooftop Ride.funscript': 300_000 };
    const fits = await judge([scriptPost, ['Fan', `source: ${page(302, 'Night on the roof')}`]], { lengths });
    expect(fits.post.scenes.map((sc) => [sc.video.host, sc.video.name, sc.fromReply])).toEqual([['rule34video', 'Night on the roof.mp4', 2]]);
    const teaser = await judge([scriptPost, ['Fan', page(95, 'Rooftop Ride')]], { lengths });
    expect(teaser.post.scenes).toEqual([]);
    expect(teaser.post.dropped).toEqual([{ url: 'https://tube.test/95/Rooftop%20Ride', durationSec: 95, scriptMs: 300_000 }]);
  });

  it('leaves the replies unread when the first post has the video', async () => {
    const mirrors = Array.from({ length: 60 }, (_, i) => ['Fan', file(`Rooftop Ride mirror ${i}.mp4`)]);
    const { post, asked, read } = await judge([['Mira', file('Rooftop Ride.funscript') + file('Rooftop Ride.mp4')], ...mirrors]);
    expect(scenesOf(post)).toEqual([['Rooftop Ride', 'Rooftop Ride.mp4', undefined]]);
    expect(replyNote(post.scenes)).toBe('');
    expect(asked).toEqual([]);
    expect(read).toEqual([1]);
  });

  it('leaves the replies unread while the first post offers archives or one of its video hosts is down', async () => {
    const reply = ['Fan', file('Rooftop Ride.mp4')];
    const packed = await judge([['Mira', file('Rooftop Ride.funscript') + file('Rooftop Ride pack.rar')], reply]);
    expect(packed.post.scenes).toMatchObject([{ packed: true, video: { name: 'Rooftop Ride pack.rar' } }]);
    expect(packed.read).toEqual([1]);
    const down = await judge([['Mira', file('Rooftop Ride.funscript') + link('https://down.test/video/1')], reply]);
    expect(down.post).toMatchObject({ scenes: [], hostDown: true });
    expect(down.read).toEqual([1]);
  });

  it('fills only the script sets the first post leaves without a video; scripts never come from replies', async () => {
    const first = ['Mira', file('Rooftop Ride.funscript') + file('Rooftop Ride.mp4') + file('Poolside Tease.funscript')];
    const reply = ['Fan', file('Rooftop Ride.mp4') + file('Poolside Tease.mp4') + file('Poolside Tease.twist.funscript') + file('Garden Party.funscript') + file('Garden Party.mp4')];
    const { post } = await judge([first, reply]);
    expect(scenesOf(post)).toEqual([['Rooftop Ride', 'Rooftop Ride.mp4', undefined], ['Poolside Tease', 'Poolside Tease.mp4', 2]]);
    expect(post.scenes[1].axes).toEqual([]);
  });

  it('leaves a script set alone once a first-post streaming page took it by length', async () => {
    const lengths = { 'Rooftop Ride.funscript': 300_000, 'Poolside Tease.funscript': 200_000 };
    const first = ['Mira', file('Rooftop Ride.funscript') + file('Poolside Tease.funscript') + page(301, 'Night on the roof')];
    const { post } = await judge([first, ['Fan', file('Rooftop Ride.mp4') + file('Poolside Tease.mp4')]], { lengths });
    expect(scenesOf(post)).toEqual([['Rooftop Ride', 'Night on the roof.mp4', undefined], ['Poolside Tease', 'Poolside Tease.mp4', 2]]);
  });

  it('takes no second video for a script the post offers again under another name', async () => {
    const first = ['Mira', file('Rooftop Ride.funscript') + file('Rooftop Ride.mp4') + file('night-on-the-roof-mira_1080p.funscript')];
    const reply = ['Fan', page(301, 'Night on the roof [mira]')];
    const twin = await judge([first, reply], { lengths: { 'Rooftop Ride.funscript': 300_000, 'night-on-the-roof-mira_1080p.funscript': 300_000 } });
    expect(scenesOf(twin.post)).toEqual([['Rooftop Ride', 'Rooftop Ride.mp4', undefined]]);
    const another = await judge([first, reply], { lengths: { 'Rooftop Ride.funscript': 250_000, 'night-on-the-roof-mira_1080p.funscript': 300_000 } });
    expect(scenesOf(another.post)).toEqual([['Rooftop Ride', 'Rooftop Ride.mp4', undefined], ['night-on-the-roof-mira_1080p', 'Night on the roof [mira].mp4', 2]]);
  });

  it('prefers the author\'s reply to an earlier one by someone else, and looks no further once every script has its video', async () => {
    const { post, read } = await judge([scriptPost, ['Fan', file('Rooftop Ride (fan upscale).mp4')], ['Mira', file('Rooftop Ride.mp4')]]);
    expect(scenesOf(post)).toEqual([['Rooftop Ride', 'Rooftop Ride.mp4', 3]]);
    expect(read).toEqual([1, 3]);
  });

  it('looks a link up once, however often the thread repeats it, and never in a quote', async () => {
    const quote = `<aside class="quote" data-username="Fan" data-post="2"><blockquote>${file('Rooftop Ride.mp4')}</blockquote></aside><p>dead link?</p>`;
    const { post, read } = await judge([scriptPost, ['Fan', file('Beach Day.mp4')], ['Bob', quote], ['Cat', `same as above ${file('Beach Day.mp4')}`]]);
    expect(read).toEqual([1, 2]);
    expect(post.scenes).toEqual([]);
  });

  it('counts a reply\'s video the library already has as in the library', async () => {
    const { post } = await judge([scriptPost, ['Fan', file('Rooftop Ride.mp4')]], { libraryVideos: [coreName('Rooftop Ride')] });
    expect(post).toMatchObject({ ok: true, scenes: [], inLibrary: 1 });
  });

  it('screens the first post only: an excluded word in a reply doesn\'t turn the post down', async () => {
    const reply = ['Fan', `<p>is this the loli edit?</p>${file('Rooftop Ride.mp4')}`];
    expect(scenesOf((await judge([scriptPost, reply])).post)).toEqual([['Rooftop Ride', 'Rooftop Ride.mp4', 2]]);
    expect((await judge([['Mira', `<p>the loli edit</p>${file('Rooftop Ride.funscript')}`], reply])).post).toEqual({ ok: false, reason: 'excluded' });
  });

  it('in a long thread reads the replies the topic came with and the newest ones, REPLY_CAP in all, one paced request per 20', async () => {
    const posts = [scriptPost, ...Array.from({ length: 249 }, () => ['Fan', '<p>nice</p>'])];
    posts[100] = ['Fan', file('Rooftop Ride (old mirror).mp4')];
    posts[249] = ['Fan', `reupload ${file('Rooftop Ride.mp4')}`];
    const { post, asked, waits } = await judge(posts);
    // 19 replies came with the topic; the newest 81 (posts 170 to 250) are fetched, so the reply that bumped the topic is read.
    expect(asked.map((ids) => ids.length)).toEqual([20, 20, 20, 20, 1]);
    expect(asked.flat()).toHaveLength(REPLY_CAP - 19);
    expect(Math.min(...asked.flat())).toBe(500 + 169);
    expect(waits).toBe(5);
    expect(scenesOf(post)).toEqual([['Rooftop Ride', 'Rooftop Ride.mp4', 250]]);
  });

  it('gives no verdict when the forum refuses a page of replies', async () => {
    const posts = [scriptPost, ...Array.from({ length: 30 }, () => ['Fan', '<p>nice</p>'])];
    await expect(judge(posts, { refuse: 429 })).rejects.toBeInstanceOf(RateLimitedError);
    await expect(judge(posts, { refuse: 502 })).rejects.toThrow('Failed to load replies (502)');
  });

  it('reports the subtitle languages the title and the first post name', async () => {
    const topic = { id: 7, title: 'Mira - Rooftop Ride [ENG Sub]', tags: ['real', 'vr'] };
    const { post } = await judge([['Mira', `Korean subtitles too ${file('Rooftop Ride.funscript')} ${file('Rooftop Ride.mp4')}`]], { topic });
    expect(post.subtitleLanguages).toEqual(['en', 'ko']);
    expect((await judge([['Mira', `${file('Rooftop Ride.funscript')} ${file('Rooftop Ride.mp4')}`]])).post.subtitleLanguages).toEqual([]);
  });
});
