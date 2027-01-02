import { accountCharactersById, accountCostumesById, createScoringAccountScope, resolveBoardNodes, resolveBoardConnectEffect } from '../hololive/vendor/shared/account-data';
import { resolveChartTimeline, resolveExpectedScoreTimeline, TimelineNoteCache } from '../hololive/vendor/shared/chart-timeline';
import { boardRoleMatches, boardSongCondition, createFormationBoardCache, formationForSong, mandatoryBoardParameter, resolveRosterBonus, resolveTeamParameters, type TeamParameterReport } from '../hololive/vendor/shared/team-parameters';
import { expectedBoardSongBonus, singerBonus } from '../hololive/vendor/shared/recorded-score-trace';
import { resolveExpectedScoreTrace } from '../hololive/vendor/shared/expected-score-trace';
import { calculateExpectedScoreTotals, createMobileRangeScorer, prepareExpectedOrders } from '../hololive/vendor/shared/expected-score-totals';
import { decodeOptimizerChart, type OptimizerDecodedChart } from '../hololive/vendor/shared/optimizer-chart-pack';
import { progressionManifest } from '../hololive/vendor/shared/manifest';
import { minimumTrainingStage } from '../hololive/vendor/shared/planner';
import { createDefaultCardState, createDefaultProfile } from '../hololive/vendor/shared/profile';
import type { CardCatalogEntry } from '../hololive/vendor/shared/types';
import { compileExpectedScoreDistribution } from '../hololive/vendor/shared/score-distribution-plan';
import { simulateScoreRuns } from '../hololive/vendor/shared/score-distribution';
import { loadOptimizerResources, type MobileScoringSource } from './team-optimizer-resources';
import { formationActivationRates } from './formation-activation-rates';
import { estimatedModifierTypes, OPTIMIZER_MODIFIERS } from '../hololive/vendor/shared/static-skill-modifiers';
import { withCatalogConnects, type ConnectLinks, type SearchConnects } from './optimizer-connect-catalog';
import { matchesSongCharacters } from '../hololive/vendor/shared/song-singers';

type Entry = { level: number; bloom: number; sp?: number };
type CardRarity = Pick<CardCatalogEntry, 'id' | 'rarity'>;
type Board = { nodes: string[]; cards: Record<string, string> };
type Scenario = {
  account: { owned: Record<string, Entry>; boards: Record<string, Board>; ranks: Record<string, number> };
  options: { scoringMode: 'chart' | 'generic'; memories: number; powerUpOverride?: number; pc?: boolean;
    boardConnectEntries?: Record<string, Entry> };
};
type SelectedChart = { key: string; level: number; notes: number };
type Team = {
  order: string[];
  leaderChar: string;
  outfitId: string;
  lineup: Entry[];
  entries?: Record<string, Entry>;
  powerUpOverride?: number;
  boards?: Record<string, Board>;
  plan?: { saves?: Record<string, Board>; ranks?: Record<string, number> };
};

const decimal = ({ numerator, denominator }: { numerator: string; denominator: string }) =>
  Number(BigInt(numerator) * 1000n / BigInt(denominator)) / 1000;

// Signed chart geometry belongs to the immutable pack. Do not decode and
// validate every note again when a trial changes only the account.
const decodedPacks = new WeakMap<object, { notes: TimelineNoteCache, charts: Map<string, OptimizerDecodedChart> }>();

type Total = {
  low: number; high: number; average: number; maximum: number; overallPower: number;
  estimatedModifiers?: string[]; activationComparison: ReturnType<typeof formationActivationRates> | null; chartCount?: number;
};
type RangeSnapshot = {
  signature: string; nextLayout: number;
  layouts: Map<string, number>; scores: Map<string, Total>; orders: Map<string, Map<string, Total>>;
};
type RangeScores = Pick<RangeSnapshot, 'signature' | 'layouts' | 'scores'>;
const rangeMemos = new WeakMap<object, RangeSnapshot>();
function remember<T>(cache: Map<string, T>, key: string, value: T, limit: number) {
  if (!cache.delete(key) && cache.size >= limit) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}

/** Score each exact order, outfit and Board scenario using the recovered Mobile routines. */
export async function prepareReviewedOptimizer(scenario: Scenario, memoryPermil: number | undefined,
  selectedCharts: SelectedChart[], source?: MobileScoringSource, cards: CardRarity[] = progressionManifest.cards,
  connectCards?: ConnectLinks, connects?: SearchConnects) {
  const { pack, data, denominators, account: reviewedAccount, releaseId } = await loadOptimizerResources(source);
  const connectLevel2BloomByGroup = Object.fromEntries(Object.entries(data.bloomEffects).map(([id, rows]) => {
    const upgrades = rows.filter(row => row.type === 'SKILL_TREE_CONNECT_EFFECT_LEVEL_UP');
    if (upgrades.length > 1 || upgrades.some(row => row.value !== 2)) throw Error(`Unsupported Connect upgrade in ${id}`);
    return [id, upgrades[0]?.bloomStage ?? null];
  }));
  const scoped = createScoringAccountScope(reviewedAccount && withCatalogConnects(
    { ...reviewedAccount, connectLevel2BloomByGroup }, connectCards, connects));
  const withAccount = <Args extends unknown[], Result>(run: (...args: Args) => Result) =>
    (...args: Args) => scoped(() => run(...args));
  const { account, options } = scenario;
  if (!selectedCharts.length || selectedCharts.some(({ key, level, notes }) => {
    const row = pack.rowsByKey.get(key);
    return !row || row[2] !== level || row[5] !== notes || !denominators.get(key);
  })) return null;
  let decoded = decodedPacks.get(pack);
  if (!decoded) decodedPacks.set(pack, decoded = { notes: new TimelineNoteCache(), charts: new Map() });
  const noteCache = decoded.notes;
  const charts = selectedCharts.map(({ key }) => {
    const id = (options.pc ? 'pc:' : 'mobile:') + key;
    let chart = decoded.charts.get(id);
    if (!chart) decoded.charts.set(id, chart = decodeOptimizerChart(pack, key, options.pc ? 'pc' : 'mobile'));
    return chart;
  });
  const chartsByKey = new Map(charts.map(chart => [chart.key, chart]));
  // The coordinator survives repeat searches, but postMessage recreates the
  // Connect catalog each time. Use the same content signature for warm runs
  // and helper handoffs. The pack scopes immutable skills and chart data.
  function rangeMemo() {
    if (!reviewedAccount || options.scoringMode !== 'generic' || charts.length < 2) return;
    const signature = JSON.stringify([options.pc, options.memories, memoryPermil, charts.map(chart => chart.key),
      releaseId ?? 'bundled', pack.index.metadata.integrity, cards.map(card => [card.id, card.rarity]), connectCards, connects]);
    let memo = rangeMemos.get(pack);
    if (memo?.signature !== signature)
      rangeMemos.set(pack, memo = { signature,
        nextLayout: 0, layouts: new Map(), scores: new Map(), orders: new Map() });
    return memo;
  }
  const memo = rangeMemo();
  // The coordinator can transfer its baseline once. Do not send decoded
  // notes, the roster or the static catalog to every helper with each trial.
  function snapshotRange(scoresOnly = false): RangeSnapshot | undefined {
    if (scoresOnly && !memo?.scores.size) return;
    if (memo) return { signature: memo.signature, nextLayout: memo.nextLayout,
      layouts: new Map(memo.layouts), scores: new Map(memo.scores), orders: scoresOnly ? new Map() : new Map(memo.orders) };
  }
  function seedRange(seed?: RangeSnapshot) {
    if (!memo || !seed || memo.nextLayout || memo.scores.size || memo.orders.size || seed.signature !== memo.signature) return false;
    memo.nextLayout = seed.nextLayout;
    memo.layouts = new Map(seed.layouts);
    memo.scores = new Map(seed.scores);
    memo.orders = new Map(seed.orders);
    return true;
  }
  const cardRarities = new Map(cards.map(card => [card.id, card]));
  function cardState(id: string, entry: Entry) {
    const state = createDefaultCardState(id, id);
    state.level = entry.level;
    state.bloomStage = entry.bloom as typeof state.bloomStage;
    const card = cardRarities.get(id);
    if (card && entry.level <= progressionManifest.rarities[card.rarity].maxLevel) {
      const rules=progressionManifest.rarities[card.rarity];
      state.trainingStage = Math.min(rules.trainingStages.length,Math.max(entry.sp??0,
        minimumTrainingStage(card, entry.level, progressionManifest))) as typeof state.trainingStage;
    }
    return state;
  }
  const base = createDefaultProfile(data.metadata.catalogVersion);
  base.account.memoriesCollected = options.memories;
  base.account.unlockedCharacterIds = scoped(() => Object.keys(account.ranks).filter(id => accountCharactersById.has(id)));
  for (const [id, entry] of Object.entries({...options.boardConnectEntries,...account.owned})) {
    base.cards[id] = cardState(id, entry);
  }
  const scoringOptions = { modifierPolicy: OPTIMIZER_MODIFIERS, boardEffects: createFormationBoardCache(), noteCache,
    omitInactiveBoardEffects: true,
    roster: {
      cards: base.cards,
      blooms: new Map(Object.values(base.cards).map(card => [card.cardId, card.bloomStage])),
      bonus: options.powerUpOverride === undefined ? resolveRosterBonus(base, data) : undefined,
    },
  };
  const observed = { memoryPermil, upgradePermyriad: options.powerUpOverride };
  const reviewedBoards = new WeakSet<Scenario['account']['boards']>();
  const nodesByMember = new Map<string, Map<string, ReturnType<typeof resolveBoardNodes>[number]>>();

  function verifyBoards(boards: Scenario['account']['boards'], entries?: Team['entries']) {
    if (!entries && reviewedBoards.has(boards)) return;
    for (const [member, board] of Object.entries(boards)) {
      if (!board.nodes.length && !Object.keys(board.cards).length) continue;
      let nodes = nodesByMember.get(member);
      if (!nodes) {
        nodes = new Map(resolveBoardNodes(member).map(node => [node.groupId, node]));
        nodesByMember.set(member, nodes);
      }
      if (board.nodes.some(id => !nodes.has(id))) throw Error('An unlocked node is outside the reviewed Mobile Board catalog.');
      for (const [slot, card] of Object.entries(board.cards)) {
        const entry = entries?.[card] ?? account.owned[card] ?? options.boardConnectEntries?.[card];
        if (!nodes.has(slot) || !entry || !resolveBoardConnectEffect(card, entry.bloom))
          throw Error('A Connect assignment is outside the reviewed Mobile Board catalog.');
      }
    }
    if (!entries) reviewedBoards.add(boards);
  }

  // Index the connected starting nodes once per engine, including when
  // several leaders share the same roster. A planned layout is scored again.
  function startingSources() {
    const sources = [];
    for (const [owner, board] of Object.entries(account.boards)) {
      if (!board.nodes.length) continue;
      const state = { characterId: owner, characterLevel: account.ranks[owner] ?? 1,
        unlockedNodeIds: board.nodes, connectAssignments: board.cards };
      for (const {node, effect, type, value, connectBonusPermil} of scoringOptions.boardEffects(state, scoringOptions.roster.blooms)) {
        const parameter = !options.pc && mandatoryBoardParameter(node.type, effect, type);
        if (!parameter && (node.type === 'leader' || node.type === 'card' || !type.startsWith('LIVE_SCORE_BONUS_') ||
          !effect.characterTriggerType.endsWith('_ALWAYS') || effect.target && effect.target.kind !== 'all')) continue;
        sources.push({owner, node, effect, type, value, connectBonusPermil, parameter});
      }
    }
    return sources;
  }
  const startingCoverage = new Map<string, string | null>();
  let sources: ReturnType<typeof startingSources> | undefined;
  function startingBoardIssue(keys?: string[], leader?: string) {
    const selected = keys ? keys.map(requireChart) : charts;
    sources ??= startingSources();
    for (const { music_id: songId } of selected) {
      const song = data.songs[songId];
      if (!song) continue;
      const key = JSON.stringify([leader, songId]);
      if (!startingCoverage.has(key)) {
        const effects = [];
        let issue = null;
        for (const {owner, node, effect, type, value, connectBonusPermil, parameter} of sources) {
          if (parameter === 'leader' && owner !== leader) continue;
          const active = boardSongCondition(effect, owner, song, data);
          if (parameter) {
            if (active === null) { issue = `board:${owner}:${node.groupId}`; break; }
          } else if (active) {
            effects.push({type,value,status:'active' as const,system:'board' as const,originalValue:effect.value,connectBonusPermil});
          }
        }
        const bonus = expectedBoardSongBonus(effects, options.pc ? 'pc' : 'mobile', OPTIMIZER_MODIFIERS);
        startingCoverage.set(key,issue ?? (bonus.status === 'unresolved' ? bonus.reasons.join('; ') : null));
      }
      if (startingCoverage.get(key)) return startingCoverage.get(key);
    }
    return null;
  }

  function profileFor(team: Team) {
    const outfit = accountCostumesById.get(team.outfitId);
    if (!outfit || !accountCharactersById.has(team.leaderChar))
      throw Error('Leader or outfit is outside the reviewed scoring catalog.');
    const ranks = team.plan?.ranks ?? account.ranks;
    const boards = team.plan?.saves ?? team.boards ?? account.boards;
    verifyBoards(boards, team.entries);
    // Most trials just reorder cards. Only copy the roster for an actual
    // progression override, including changes to a Connect outside the team.
    let cards = base.cards;
    function apply(id: string, entry: Entry) {
      if (entry && entry === account.owned[id] && cards === base.cards) return;
      if (cards === base.cards) cards = { ...base.cards };
      cards[id] = cardState(id, entry);
    }
    for (const [id, entry] of Object.entries(team.entries ?? {})) apply(id, entry);
    for (const [index, id] of team.order.entries()) apply(id, team.lineup[index]);
    const profile = {
      ...base,
      cards,
      account: {
        ...base.account,
        unlockedCharacterIds: [...new Set([...base.account.unlockedCharacterIds, team.leaderChar])],
        ownedCostumeIds: [team.outfitId],
        boards: Object.fromEntries(Object.entries(boards).filter(([, board]) => board.nodes.length || Object.keys(board.cards).length)
          .map(([id, board]) => [id, { characterId: id, characterLevel: ranks[id] ?? 1,
            unlockedNodeIds: board.nodes, connectAssignments: board.cards }])),
      },
    };
    return profile;
  }

  function layoutId(table: RangeSnapshot, key: string) {
    let id = table.layouts.get(key);
    if (id === undefined) id = table.nextLayout++;
    else table.layouts.delete(key);
    remember(table.layouts, key, id, 4096);
    return id;
  }
  // Reuse scoring only after profileFor verifies the current lineup and
  // Board inputs. Off-team cards matter through Power-Up and Connects.
  function teamKey(team: Team, profile: ReturnType<typeof profileFor>, composition = false) {
    if (!memo) return;
    const explicit = team.powerUpOverride === undefined ? observed.upgradePermyriad : team.powerUpOverride;
    const bonus = explicit === undefined ? (profile.cards === base.cards ? scoringOptions.roster.bonus :
      resolveRosterBonus(profile, data))?.permyriad.value : explicit;
    if (!Number.isFinite(bonus)) return;
    // One changed owner should not evict an entire roster's layout. IDs
    // are never recycled, so eviction can only cause a cache miss.
    const layout = Object.values(profile.account.boards).map(board => {
      const key = JSON.stringify([board.characterId, board.characterLevel, board.unlockedNodeIds,
        Object.entries(board.connectAssignments).map(([slot, id]) => {
          const effect = id && resolveBoardConnectEffect(id, profile.cards[id]?.bloomStage ?? 0);
          return effect ? [slot, effect.extentGroupId, effect.effectPermilUp] : [slot, id];
        })]);
      return layoutId(memo, key);
    });
    const lineup = composition ? team.order.slice().sort() : team.order;
    return JSON.stringify([layout, bonus, team.leaderChar, team.outfitId, lineup.map(id => {
      const state = profile.cards[id];
      return [id, state.level, state.bloomStage, state.trainingStage];
    })]);
  }

  function timelineFor(team: Team, profile: ReturnType<typeof profileFor>, chart: OptimizerDecodedChart) {
    const bonuses=team.powerUpOverride===undefined?observed:{...observed,upgradePermyriad:team.powerUpOverride};
    return resolveChartTimeline(profile, {
      memberCardIds: team.order, leaderCharacterId: team.leaderChar, outfitId: team.outfitId, songId: chart.music_id,
    }, chart, data, null, bonuses, scoringOptions);
  }

  function evaluate(team: Team, profile: ReturnType<typeof profileFor>, chart: OptimizerDecodedChart) {
    const timeline = timelineFor(team, profile, chart);
    const trace = resolveExpectedScoreTrace(timeline, chart, data, denominators, OPTIMIZER_MODIFIERS, noteCache);
    const points = trace.expectedScenarioTotal;
    if (!points || trace.power.status !== 'resolved') {
      const error = Error(trace.reasons.join('; ') || 'Some score effects are outside the reviewed model.');
      Object.assign(error, { activationComparison: formationActivationRates(timeline.team, !options.pc) });
      throw error;
    }
    return { timeline, trace, low: decimal(points.lower), high: decimal(points.upper), overallPower: trace.power.value };
  }

  function distribution(evaluation: ReturnType<typeof evaluate>, chart: OptimizerDecodedChart) {
    return compileExpectedScoreDistribution(evaluation.trace, chart, evaluation.timeline.team.song.scoreCoefficientPermil);
  }

  function formationFor(team: Team, profile: ReturnType<typeof profileFor>, chart: OptimizerDecodedChart,
    onSlotCutoff?: (ids: string[], count: number) => void) {
    const bonuses = team.powerUpOverride === undefined ? observed : { ...observed, upgradePermyriad: team.powerUpOverride };
    return resolveTeamParameters(profile, {
      memberCardIds: team.order, leaderCharacterId: team.leaderChar, outfitId: team.outfitId, songId: chart.music_id,
    }, data, bonuses, chart.platform, onSlotCutoff ? { ...scoringOptions, onSlotCutoff } : scoringOptions);
  }

  function scoreChart(team: Team, profile: ReturnType<typeof profileFor>, chart: OptimizerDecodedChart, averageOnly = false, compareRates = false,
    formation = formationFor(team, profile, chart)) {
    // The decoded chart selects the platform's note arithmetic. Search only
    // needs the totals. Build the full trace on demand in details/preview.
    const timeline = resolveExpectedScoreTimeline(formation, chart, data, noteCache, team.order);
    const activationComparison = compareRates ? formationActivationRates(timeline.team, !options.pc) : null;
    try {
      const totals = calculateExpectedScoreTotals(timeline, chart, data, denominators, OPTIMIZER_MODIFIERS, noteCache);
      return { ...totals, average: (totals.low + totals.high) / 2, maximum: averageOnly ? null : totals.maximum, activationComparison };
    } catch (error) {
      if (error instanceof Error && (activationComparison || options.pc))
        Object.assign(error, { activationComparison: activationComparison ?? formationActivationRates(timeline.team, false) });
      throw error;
    }
  }

  function requireChart(key: string) {
    const chart = chartsByKey.get(key);
    if (!chart) throw Error('This chart is outside the reviewed Mobile chart pack.');
    return chart;
  }

  // Parameter evaluation reads song identity only through Board song
  // conditions and MUSIC_CHARACTER branches. Classify those predicates once
  // per setup. Timing, coefficient, note weights and LIFE remain chart-local.
  function songGroups(seed: Team, profile: ReturnType<typeof profileFor>) {
    if (charts.length < 8) return (chart: OptimizerDecodedChart) => chart.music_id;
    type Song = (typeof data.songs)[string];
    const conditions = new Map<string, (song: Song) => boolean | null>();
    const skill = (definition: (typeof data.passiveSkills)[string] | undefined) => {
      for (const level of definition?.levels ?? []) for (const branch of level.branches) {
        const id = branch.triggerGroupId;
        if (!id) continue;
        for (const trigger of data.triggers[id] ?? []) if (trigger.type === 'MUSIC_CHARACTER') {
          conditions.set(JSON.stringify(trigger.characterIds),
            song => matchesSongCharacters(song, trigger.characterIds));
        }
      }
    };
    const outfit = accountCostumesById.get(seed.outfitId);
    if (outfit?.leaderSkillId) skill(data.leaderSkills[outfit.leaderSkillId]);
    for (const id of seed.order) {
      const card = data.cards[id];
      if (!card) throw Error(`Missing scoring metadata for lineup card ${id}`);
      skill(data.activeSkills[card.activeSkillId]);
      skill(data.specialSkills[card.specialSkillId]);
      skill(data.passiveSkills[card.passiveSkillId]);
    }
    const blooms = profile.cards === base.cards ? scoringOptions.roster.blooms :
      new Map(Object.values(profile.cards).map(card => [card.cardId, card.bloomStage]));
    // Yellow all-target sources enter the note calculation only through
    // their ordered base values and Connect boosts. Two different singers
    // can have identical inputs. Keep the actual formation addition order.
    const members = new Set(seed.order.map(id => data.cards[id].characterId));
    const bonuses: Array<(song: Song) => string> = [];
    for (const board of Object.values(profile.account.boards).sort((a,b) => a.characterId.localeCompare(b.characterId))) {
      for (const { node, effect, type, connectBonusPermil } of scoringOptions.boardEffects(board, blooms)) {
        if (!boardRoleMatches(node.type, board.characterId, seed.leaderChar, members)) continue;
        if (type === singerBonus && !effect.liveActiveSkillId && effect.characterTriggerType.endsWith('_ALWAYS') &&
            (!effect.target || effect.target.kind === 'all') && effect.passiveCondition?.kind === 'owner-singer-type') {
          const suffix = '/' + effect.value + ':' + connectBonusPermil;
          bonuses.push(song => boardSongCondition(effect, board.characterId, song, data) ? suffix : '');
          continue;
        }
        if (effect.liveActiveSkillId) skill(data.activeSkills[effect.liveActiveSkillId]);
        if (effect.passiveCondition) conditions.set(JSON.stringify([board.characterId, effect.passiveCondition]),
          song => boardSongCondition(effect, board.characterId, song, data));
      }
    }
    const groups = new Map<string, string>();
    return ({ music_id: id }: OptimizerDecodedChart) => {
      const hit = groups.get(id);
      if (hit !== undefined) return hit;
      const song = data.songs[id];
      if (!song) throw Error(`Unknown song ${id}`);
      let key = '';
      for (const test of conditions.values()) {
        const result = test(song);
        key += result === null ? '?' : result ? '1' : '0';
      }
      for (const bonus of bonuses) key += bonus(song);
      groups.set(id, key);
      return key;
    };
  }

  function formationReader(team: Team, profile: ReturnType<typeof profileFor>) {
    const group = songGroups(team, profile), formations = new Map<string, TeamParameterReport>();
    return (chart: OptimizerDecodedChart) => {
      const key = group(chart);
      let result = formations.get(key);
      if (!result) formations.set(key, result = formationFor(team, profile, chart));
      return result;
    };
  }

  const scoreBoardRange = !options.pc && options.scoringMode === 'generic' && charts.length >= 8
    ? createMobileRangeScorer(data, denominators, noteCache) : undefined;

  // The lifetime of a formation is one finalist's 120 permutations on
  // identical song conditions. Each chart gets its own compiled timeline.
  function prepareOrders(seed: Team, profile: ReturnType<typeof profileFor>) {
    const bits = new Map(seed.order.map((id, index) => [id, 1 << index]));
    const group = songGroups(seed, profile);
    function build(chart: OptimizerDecodedChart) {
      const cutoffs: { mask: number; take: number }[] = [];
      const initial = formationFor(seed, profile, chart, (ids, take) => {
        const mask = ids.reduce((m, id) => m | bits.get(id)!, 0);
        if (!cutoffs.some(c => c.mask === mask && c.take === take)) cutoffs.push({ mask, take });
      });
      // A limited passive can select different recipients after a swap.
      // Use a five-bit set per cutoff. Each set fits in one character.
      function recipients(order: string[]) {
        let key = '';
        for (const cutoff of cutoffs) {
          let chosen = 0, left = cutoff.take;
          for (const id of order) {
            const bit = bits.get(id)!;
            if (!(cutoff.mask & bit)) continue;
            chosen |= bit;
            if (!--left) break;
          }
          key += String.fromCharCode(chosen);
        }
        return key;
      }
      const formations = new Map<string, TeamParameterReport>([[recipients(seed.order), initial]]);
      // Only SP timing changes within a recipient set. Identical SP effects
      // in exchanged slots have identical windows, including conditional gates.
      const groups = new Map<string, number>();
      const special = new Map(initial.skills.filter(s => s.kind === 'special').map(skill => {
        const key = JSON.stringify([skill.definition.durationMilliseconds, skill.branches.map(branch =>
          [branch.status, branch.triggerGroupId, data.activeEffects[branch.effectGroupId].map(e => [e.type, e.value])])]);
        if (!groups.has(key)) groups.set(key, groups.size + 1);
        return [skill.ownerId, groups.get(key)!] as const;
      }));
      function signature(order: string[], mask: number) {
        const selected = recipients(order);
        let slots = 0;
        for (let i = 0; i < 5; i++) if (mask & (1 << i))
          slots = slots * 6 + special.get(order[i])!;
        return selected + String.fromCharCode(slots);
      }
      return { signature, formations, sweeps: new Map<number, { selected: string; indices: number[] }[]>() };
    }
    const models = new Map<string, ReturnType<typeof build>>();
    function schedule(chart: OptimizerDecodedChart) {
      const id = group(chart);
      let model = models.get(id);
      if (!model) models.set(id, model = build(chart));
      let mask = 0;
      for (let i = 0; i < 5; i++) if (chart.specialPointsMicroseconds[i] !== null) mask |= 1 << i;
      const { formations } = model;
      const byRecipient = new Map<string, ReturnType<typeof prepareExpectedOrders>>();
      function compute(order: string[], selected: string) {
        let evaluate = byRecipient.get(selected);
        if (!evaluate) {
          let candidate = formations.get(selected);
          if (!candidate) formations.set(selected, candidate = formationFor({ ...seed, order }, profile, chart));
          evaluate = prepareExpectedOrders(formationForSong(candidate, chart.music_id, data), chart, data, denominators, noteCache);
          byRecipient.set(selected, evaluate);
        }
        const totals = evaluate(order);
        return { ...totals, average: (totals.low + totals.high) / 2, activationComparison: null };
      }
      return { model, mask, compute };
    }
    function scoreOrder(chart: OptimizerDecodedChart) {
      const { model, mask, compute } = schedule(chart);
      const results = new Map<string, ReturnType<typeof scoreChart>>();
      return (order: string[]) => {
        const key = model.signature(order, mask);
        const cached = results.get(key);
        if (cached) return cached;
        const score = compute(order, key.slice(0, -1));
        results.set(key, score);
        return score;
      };
    }
    // The same set of submitted permutations is used for the full sweep.
    // Cache only equivalent slot indices per singer condition and SP mask.
    // Recompile each chart and add its exact result in catalog order.
    function sweep(orders: string[][], totals: ReturnType<typeof accumulator>[]) {
      for (const chart of charts) {
        const { model, mask, compute } = schedule(chart);
        let classes = model.sweeps.get(mask);
        if (!classes) {
          const grouped = new Map<string, number[]>();
          for (let i = 0; i < orders.length; i++) {
            const key = model.signature(orders[i], mask);
            const indices = grouped.get(key);
            if (indices) indices.push(i);
            else grouped.set(key, [i]);
          }
          classes = Array.from(grouped, ([key, indices]) => ({ selected: key.slice(0, -1), indices }));
          model.sweeps.set(mask, classes);
        }
        for (const { selected, indices } of classes) {
          const result = compute(orders[indices[0]], selected);
          for (const i of indices) totals[i].add(result);
        }
      }
    }
    function validate(order: string[]) {
      if (order.length !== 5 || new Set(order).size !== 5 || order.some(id => !bits.has(id)))
        throw Error('Invalid slot permutation for this lineup.');
    }
    return { scoreOrder, sweep, validate };
  }

  function orderScorer(seed: Team, keys: string[]) {
    const { scoreOrder, validate } = prepareOrders(seed, profileFor(seed));
    const perChart = keys.map(key => scoreOrder(requireChart(key)));
    return withAccount((order: string[]) => {
      validate(order);
      return perChart.map(score => score(order));
    });
  }

  type ChartScore = ReturnType<typeof scoreChart>;
  function accumulator() {
    let low = 0, high = 0, maximum = 0, overallPower = 0;
    const estimates = new Set<string>();
    let activationComparison: ChartScore['activationComparison'] = null;
    return {
      add(score: ChartScore) {
        activationComparison = score.activationComparison;
        score.estimatedModifiers?.forEach(type => estimates.add(type));
        low += score.low;
        high += score.high;
        maximum += score.maximum!;
        overallPower += score.overallPower;
      },
      result() {
        const count = charts.length;
        return { low: low / count, high: high / count, average: (low + high) / (2 * count), activationComparison,
          ...(estimates.size ? { estimatedModifiers: [...estimates] } : {}),
          maximum: maximum / count, overallPower: overallPower / count,
          ...(options.scoringMode === 'generic' ? { chartCount: count } : {}) };
      },
    };
  }

  // Store only the exact per-order totals. Shards disappear when a search
  // finishes, so the coordinator also uses this table for remote sweeps.
  function readScore(key?: string) {
    const hit = key && memo?.scores.get(key);
    return hit ? structuredClone(hit) : undefined;
  }
  let newScores: Map<string, Total> | undefined;
  function writeScore(result: Total, key?: string) {
    if (!memo || !key || result.chartCount !== charts.length) return;
    const copy = structuredClone(result);
    remember(memo.scores, key, copy, 3072);
    if (newScores) remember(newScores, key, copy, 3072);
  }
  // Collect only newly priced trials during one synchronous Board refinement.
  // Never transfer candidate plans, spending decisions or chart timelines.
  function withRangeScores<T>(work: () => T): {row: T; updates?: RangeScores} {
    if (!memo) return {row: work()};
    const scores = newScores = new Map<string, Total>();
    try {
      const row = work();
      if (!scores.size) return {row};
      const used = new Set<number>();
      for (const key of scores.keys()) for (const id of JSON.parse(key)[0]) used.add(id);
      const layouts = new Map<string, number>();
      for (const [key, id] of memo.layouts) if (used.has(id)) layouts.set(key, id);
      return {row, updates: {signature: memo.signature, layouts, scores}};
    } finally { newScores = undefined; }
  }
  function mergeRangeScores(updates?: RangeScores & Partial<Pick<RangeSnapshot,'orders'>>) {
    if (!memo || !updates || updates.signature !== memo.signature) return;
    // Workers number layouts independently. Bind them by full Board state
    // before storing any totals. An evicted layout can only cause a miss.
    const ids = new Map<number, number>();
    for (const [key, id] of updates.layouts) ids.set(id, layoutId(memo, key));
    function remap(key: string) {
      const parts = JSON.parse(key);
      if (!(parts[0] as number[]).every(id => ids.has(id))) return;
      parts[0] = (parts[0] as number[]).map(id => ids.get(id));
      return JSON.stringify(parts);
    }
    for (const [key, total] of updates.scores) {
      const local = remap(key);
      if (local && !memo.scores.has(local)) writeScore(total, local);
    }
    // A helper that assisted the initial sweep already has some scores.
    // It must still receive the other helpers' completed permutations.
    for (const [key, orders] of updates.orders ?? []) {
      const local = remap(key);
      if (local && !memo.orders.has(local)) remember(memo.orders, local, structuredClone(orders), 64);
    }
  }
  const seededKey = (key: string, seed: Team) => key.slice(0,-1) + ',' + JSON.stringify(seed.order) + ']';
  function readOrders(seed: Team, orders: string[][], key?: string) {
    if (!memo || !key) return;
    const hit = memo.orders.get(key) ?? memo.orders.get(seededKey(key, seed));
    if (!hit) return;
    const result = new Map<string[], Total>();
    for (const order of orders) {
      const score = hit.get(JSON.stringify(order));
      if (!score) return;
      result.set(order, structuredClone(score));
    }
    return result;
  }
  function writeOrders(seed: Team, orders: string[][], scores: Map<string[], Total>, key?: string) {
    if (!memo || !key || !orders.length || orders.length > 120) return;
    // Multiple modifier labels can depend on the seed's discovery order.
    const exact = [...scores.values()].some(row => (row.estimatedModifiers?.length ?? 0) > 1);
    const entries = new Map<string, Total>();
    for (const order of orders) {
      const score = scores.get(order);
      if (score?.chartCount !== charts.length) return;
      entries.set(JSON.stringify(order), structuredClone(score));
    }
    remember(memo.orders, exact ? seededKey(key, seed) : key, entries, 64);
  }

  return {
    snapshotRange, seedRange, withRangeScores, mergeRangeScores,
    getCachedScore: withAccount((team: Team) => readScore(teamKey(team, profileFor(team)))),
    rememberScore: withAccount((team: Team, result: Total) => writeScore(result, teamKey(team, profileFor(team)))),
    getCachedOrders: withAccount((seed: Team, orders: string[][]) =>
      readOrders(seed, orders, teamKey(seed, profileFor(seed), true))),
    rememberOrders: withAccount((seed: Team, orders: string[][], scores: Map<string[], Total>) =>
      writeOrders(seed, orders, scores, teamKey(seed, profileFor(seed), true))),
    orderScorer: withAccount(orderScorer),
    // Run Any Song chart-first so only one chart's compiled formations
    // need to stay resident, even across a full catalog of difficulties.
    scoreOrders: withAccount((seed: Team, orders: string[][]) => {
      const profile = profileFor(seed);
      // Any seed order can reach the same 120 permutations. Keep the
      // resulting totals indexed by exact slot order within that composition.
      const key = teamKey(seed, profile, true);
      const hit = readOrders(seed, orders, key);
      if (hit) return hit;
      const { sweep, validate } = prepareOrders(seed, profile);
      orders.forEach(validate);
      const totals = orders.map(accumulator);
      sweep(orders, totals);
      const result = new Map(orders.map((order, i) => [order, totals[i].result()]));
      writeOrders(seed, orders, result, key);
      return result;
    }),
    startingBoardIssue: withAccount(startingBoardIssue),
    previewSimulation: withAccount((team: Team, key: string) => {
      const chart = requireChart(key);
      const evaluation = evaluate(team, profileFor(team), chart);
      const plan = distribution(evaluation, chart);
      if (!plan) return null;
      const stride = Math.max(1, Math.ceil(evaluation.trace.groups.length / 60));
      const timeline = evaluation.trace.groups.flatMap((group, index, groups) =>
        (index % stride === 0 || index === groups.length - 1) && group.cumulativeExpectedPoints ? [{
          seconds: group.timeMicroseconds / 1_000_000,
          score: (decimal(group.cumulativeExpectedPoints.lower) + decimal(group.cumulativeExpectedPoints.upper)) / 2,
        }] : []);
      const fraction = (value: { numerator: string; denominator: string }) => Number(value.numerator) / Number(value.denominator);
      const seconds = (time: Parameters<typeof fraction>[0]) => Math.min(chart.durationMicroseconds, fraction(time)) / 1_000_000;
      const { attempts, specialWindows } = evaluation.trace.skills;
      const active = attempts.flatMap(attempt => {
        const { probability, rawScoreUpPermil, staticSupportPermil } = attempt;
        if (probability.status !== 'resolved' || rawScoreUpPermil.status !== 'resolved' || staticSupportPermil.status !== 'resolved') return [];
        const slot = team.order.indexOf(attempt.ownerId);
        return [{ slot: slot < 0 ? team.order.length : slot, skillId: attempt.skillId,
          s: seconds(attempt.startMicroseconds), e: seconds(attempt.endMicroseconds),
          raw: fraction(rawScoreUpPermil.value) / 10, eff: fraction(staticSupportPermil.value) / 1000, p: fraction(probability.value) }];
      });
      const special = specialWindows.map(({ ownerId, start, end, support, rate }) => ({
        slot: team.order.indexOf(ownerId), s: seconds(start), e: seconds(end),
        sup: support.status === 'resolved' ? fraction(support.value) / 1000 : null,
        sar: rate.status === 'resolved' ? fraction(rate.value) / 1000 : null,
      }));
      return {
        low: evaluation.low, high: evaluation.high,
        estimatedModifiers: estimatedModifierTypes(evaluation.trace.skills.modifierReports, evaluation.timeline.team, evaluation.trace.boardSongBonus.projected),
        average: (evaluation.low + evaluation.high) / 2,
        activationComparison: formationActivationRates(evaluation.timeline.team, !options.pc),
        minimum: plan.bounds.minimum.score,
        maximum: plan.bounds.maximum.score,
        timeline, windows: { active, special, seconds: chart.durationMicroseconds / 1_000_000,
          slots: chart.specialPointsMicroseconds.map(time => time === null ? null : time / 1_000_000) },
        sample: (runs: number, seed: number) => simulateScoreRuns(plan, { seed, runs }).scoreCounts,
      };
    }),
    scoreCharts: withAccount((team: Team, keys: string[], averageOnly: boolean = false, compareRates: boolean = false) => {
      const profile = profileFor(team);
      const formation = keys.length > 1 ? formationReader(team, profile) : undefined;
      return keys.map(key => {
        const chart = requireChart(key);
        return scoreChart(team, profile, chart, averageOnly, compareRates, formation && formationForSong(formation(chart), chart.music_id, data));
      });
    }),
    score: withAccount((team: Team, compareRates: boolean = false) => {
      const profile = profileFor(team);
      const key = teamKey(team, profile);
      const hit = readScore(key);
      if (hit) return hit;
      const total = accumulator();
      const formation = charts.length > 1 ? formationReader(team, profile) : undefined;
      for (const chart of charts) {
        const group = formation?.(chart);
        if (team.plan && scoreBoardRange && group) {
          const score = scoreBoardRange(chart, group);
          total.add({ ...score, average: (score.low + score.high) / 2, activationComparison: null });
        } else total.add(scoreChart(team, profile, chart, false, compareRates && charts.length === 1,
          group && formationForSong(group, chart.music_id, data)));
      }
      const result = total.result();
      writeScore(result, key);
      return result;
    }),
    details: withAccount((team: Team, key?: string) => {
      if (options.scoringMode !== 'chart') return null;
      const chart = key ? requireChart(key) : charts[0];
      const evaluation = evaluate(team, profileFor(team), chart);
      const plan = distribution(evaluation, chart);
      if (!plan) return null;
      const stride = Math.max(1, Math.ceil(evaluation.trace.groups.length / 60));
      const groups = evaluation.trace.groups.filter((_, index, rows) => index % stride === 0 || index === rows.length - 1);
      return {
        minimum: plan.bounds.minimum.score, maximum: plan.bounds.maximum.score,
        average: (evaluation.low + evaluation.high) / 2, runs: 0,
        timeline: groups.flatMap(group => group.cumulativeExpectedPoints ? [{
          seconds: group.timeMicroseconds / 1_000_000,
          score: (decimal(group.cumulativeExpectedPoints.lower) + decimal(group.cumulativeExpectedPoints.upper)) / 2,
        }] : []),
      };
    }),
  };
}

