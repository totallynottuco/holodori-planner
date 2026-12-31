import { accountCharactersById, accountCostumesById, createScoringAccountScope, resolveBoardNodes, resolveBoardConnectEffect } from '../hololive/vendor/shared/account-data';
import { resolveChartTimeline, resolveExpectedScoreTimeline, TimelineNoteCache } from '../hololive/vendor/shared/chart-timeline';
import { boardSongCondition, createFormationBoardCache, resolveRosterBonus, resolveTeamParameters, type TeamParameterReport } from '../hololive/vendor/shared/team-parameters';
import { expectedBoardSongBonus } from '../hololive/vendor/shared/recorded-score-trace';
import { resolveExpectedScoreTrace } from '../hololive/vendor/shared/expected-score-trace';
import { calculateExpectedScoreTotals, createOrderScoreCache } from '../hololive/vendor/shared/expected-score-totals';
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

/** Score each exact order, outfit and Board scenario using the recovered Mobile routines. */
export async function prepareReviewedOptimizer(scenario: Scenario, memoryPermil: number | undefined,
  selectedCharts: SelectedChart[], source?: MobileScoringSource, cards: CardRarity[] = progressionManifest.cards,
  connectCards?: ConnectLinks, connects?: SearchConnects) {
  const { pack, data, denominators, account: reviewedAccount } = await loadOptimizerResources(source);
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
  const charts = selectedCharts.map(({ key }) => decodeOptimizerChart(pack, key, options.pc ? 'pc' : 'mobile'));
  const chartsByKey = new Map(charts.map(chart => [chart.key, chart]));
  const noteCache = new TimelineNoteCache();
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

  // Test only mandatory effects of the actual starting Boards. If one needs
  // a server value regardless of the team, avoid running the entire team
  // search twice. Leave all conditional and planned layouts to the scorer.
  const startingCoverage = new Map<string, string | null>();
  function startingBoardIssue(keys?: string[]) {
    const selected = keys ? keys.map(requireChart) : charts;
    for (const { music_id: songId } of selected) {
      const song = data.songs[songId];
      if (!song) continue;
      if (!startingCoverage.has(songId)) {
        const effects = [];
        for (const [owner, board] of Object.entries(account.boards)) {
          if (!board.nodes.length) continue;
          const state = { characterId: owner, characterLevel: account.ranks[owner] ?? 1,
            unlockedNodeIds: board.nodes, connectAssignments: board.cards };
          for (const {node, effect, type, value, connectBonusPermil} of scoringOptions.boardEffects(state, scoringOptions.roster.blooms)) {
            if (node.type === 'leader' || node.type === 'card' || !type.startsWith('LIVE_SCORE_BONUS_') ||
              !effect.characterTriggerType.endsWith('_ALWAYS') || effect.target && effect.target.kind !== 'all') continue;
            if (boardSongCondition(effect, owner, song, data) === true) effects.push({type,value,status:'active' as const,
              system:'board' as const, originalValue:effect.value, connectBonusPermil});
          }
        }
        const bonus = expectedBoardSongBonus(effects, options.pc ? 'pc' : 'mobile', OPTIMIZER_MODIFIERS);
        startingCoverage.set(songId,bonus.status === 'unresolved' ? bonus.reasons.join('; ') : null);
      }
      if (startingCoverage.get(songId)) return startingCoverage.get(songId);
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
    formation = formationFor(team, profile, chart), cache?: ReturnType<typeof createOrderScoreCache>) {
    // The decoded chart selects the platform's note arithmetic. Search only
    // needs the totals. Build the full trace on demand in details/preview.
    const timeline = resolveExpectedScoreTimeline(formation, chart, data, noteCache, team.order);
    const activationComparison = compareRates ? formationActivationRates(timeline.team, !options.pc) : null;
    try {
      const totals = calculateExpectedScoreTotals(timeline, chart, data, denominators, OPTIMIZER_MODIFIERS, noteCache, cache);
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

  // The lifetime of this scorer is one finalist's 120 permutations. Never
  // share it between different layouts, outfits, progression or acquisitions.
  function orderScorer(seed: Team, keys: string[]) {
    const profile = profileFor(seed);
    const bits = new Map(seed.order.map((id, index) => [id, 1 << index]));
    const perChart = keys.map(key => {
      const chart = requireChart(key);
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
      const cache = createOrderScoreCache();
      // Only SP timing changes within a recipient set. Identical SP effects
      // in exchanged slots have identical windows, including conditional gates.
      const groups = new Map<string, number>();
      const special = new Map(initial.skills.filter(s => s.kind === 'special').map(skill => {
        const key = JSON.stringify([skill.definition.durationMilliseconds, skill.branches.map(branch =>
          [branch.status, branch.triggerGroupId, data.activeEffects[branch.effectGroupId].map(e => [e.type, e.value])])]);
        if (!groups.has(key)) groups.set(key, groups.size + 1);
        return [skill.ownerId, groups.get(key)!] as const;
      }));
      const results = new Map<string, ReturnType<typeof scoreChart>>();
      return (order: string[]) => {
        const selected = recipients(order);
        let slots = 0;
        for (let i = 0; i < 5; i++) if (chart.specialPointsMicroseconds[i] !== null)
          slots = slots * 6 + special.get(order[i])!;
        const signature = selected + String.fromCharCode(slots);
        const cached = results.get(signature);
        if (cached) return cached;
        const team = { ...seed, order };
        let formation = formations.get(selected);
        if (!formation) {
          formation = formationFor(team, profile, chart);
          formations.set(selected, formation);
        }
        const score = scoreChart(team, profile, chart, false, false, formation, cache);
        results.set(signature, score);
        return score;
      };
    });
    return withAccount((order: string[]) => {
      if (order.length !== 5 || new Set(order).size !== 5 || order.some(id => !bits.has(id)))
        throw Error('Invalid slot permutation for this lineup.');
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

  return {
    orderScorer: withAccount(orderScorer),
    // Run Any Song chart-first so only one chart's compiled formations
    // need to stay resident, even across a full catalog of difficulties.
    scoreOrders: withAccount((seed: Team, orders: string[][]) => {
      const totals = orders.map(accumulator);
      for (const chart of charts) {
        const score = orderScorer(seed, [chart.key]);
        for (let i = 0; i < orders.length; i++) totals[i].add(score(orders[i])[0]);
      }
      return new Map(orders.map((order, i) => [order, totals[i].result()]));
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
      return keys.map(key => scoreChart(team, profile, requireChart(key), averageOnly, compareRates));
    }),
    score: withAccount((team: Team, compareRates: boolean = false) => {
      const profile = profileFor(team);
      const total = accumulator();
      for (const chart of charts) {
        total.add(scoreChart(team, profile, chart, false, compareRates && charts.length === 1));
      }
      return total.result();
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

