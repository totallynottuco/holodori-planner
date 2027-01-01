import {expect, it} from 'vitest';
import data from '../hololive/scoring-reviewed/compact/solver-data.json';
import {createUnitScreenCache} from './gpu-unit-screen';
import {updateReferenceCardEntry} from './reference-rating-math';
import {evaluateUnitScore, evaluateUnitScoreValue, unitScoreContext} from './unit-score-search';

const cards = ['Couch Potato Gamer', 'Floatie Float Time', 'Sowing Hope', 'Royal Peafowl Brew', 'My Absolute Fav!']
  .map(name => data.cards.find(card => card.name === name)!);
const outfitId = 'cos-00006-uniq-0074-00';
const leader = data.costumes[outfitId].characterId;
const account = {
  boards: {}, dreamRank: 48,
  owned: Object.fromEntries(cards.map(({id}, i) => [id, {owned: true, level: 80, bloom: [3, 3, 2, 2, 0][i]}])),
  ranks: Object.fromEntries(Object.keys(data.boards).map(owner => [owner, 30])),
};
const options = {cardPool: 'owned', powerUpOverride: 390, memories: 48};

it('screens every outfit at the exact displayed Unit Score, including leader and targeted Board skills', () => {
  for (const pc of [false, true]) {
    const context = unitScoreContext(data, {account, options: {...options, pc}});
    Object.assign(context.globalBoard, {eff: 260, chance: 85, freq: 25});
    context.globalBoard.targeted.push({kind: 'activeFreq', targetType: 'ATTRIBUTE', targetAttr: cards[1].attribute, value: 175});
    for (const [i, owner] of Object.keys(account.ranks).entries()) {
      const effect = context.boardLeader.get(owner);
      Object.assign(effect, {activeEffectAll: (i % 3) * 50, activeChance: 150, paramAll: i * 42});
      effect.targeted.push({kind: 'activeChance', targetType: 'CHARACTER', targetCharacter: cards[i % cards.length].characterId, value: 90});
    }
    const score = createUnitScreenCache(100)(context, evaluateUnitScoreValue);
    for (const order of [cards, cards.slice().reverse()]) {
      for (const [id, outfit] of Object.entries(data.costumes)) {
        const expected = evaluateUnitScore(context, order, id, outfit.characterId).displayUnitScore;
        expect(score(order, id, outfit.characterId), id).toBe(expected);
      }
    }
  }
});

it('rechecks the same order after Board, power and Bloom changes', () => {
  const context = unitScoreContext(data, {account, options});
  const score = () => evaluateUnitScoreValue(context, cards, outfitId, leader);
  const check = () => expect(score()).toBe(evaluateUnitScore(context, cards, outfitId, leader).displayUnitScore);
  expect(score()).toBe(1090523);
  for (const freq of [0, 25, 250, 3500, 25]) {
    Object.assign(context.globalBoard, {freq, eff: 470, chance: 220});
    check();
  }
  context.powerUp = 900;
  check();
  const previous = score();
  updateReferenceCardEntry(context, cards[1], {level: 80, bloom: 4});
  check();
  expect(score()).not.toBe(previous);
});

it('keeps passive chance separate from fractional Board projections on a shared lineup', () => {
  const princess = data.cards.find(card => card.name === 'Resplendent Princess Symphony')!;
  const order = [...cards.slice(0, 4), princess];
  const owned = {...account.owned, [princess.id]: {owned: true, level: 80, bloom: 4}};
  const base = unitScoreContext(data, {account: {...account, owned}, options});
  const board = new Map(base.board);
  board.set(princess.characterId, {...board.get(princess.characterId), activeChance: 112.5, activeFreq: 56.25});
  const projected = {...base, board};
  const scores = [base, projected, base].map(context => {
    const score = evaluateUnitScoreValue(context, order, outfitId, leader);
    expect(score).toBe(evaluateUnitScore(context, order, outfitId, leader).displayUnitScore);
    return score;
  });
  expect(scores[0]).toBe(scores[2]);
  expect(scores[1]).not.toBe(scores[0]);
});

it('preserves the separate outfit trigger rules for incomplete teams', () => {
  const order = cards.slice(0, 4);
  const costumes = {...data.costumes, [outfitId]: {characterId: leader,
    triggers: [{type: 'DECK_CARD_ATTRIBUTE', attr: order[0].attribute,
      count: order.filter(card => card.attribute === order[0].attribute).length + 1}],
    effects: [{type: 'LIVE_ACTIVE_SKILL_EFFECT_UP_PERMIL_UP', targetType: 'ALL', permil: 500}]}};
  const context = unitScoreContext({...data, costumes}, {account, options});
  expect(evaluateUnitScoreValue(context, order, outfitId, leader))
    .toBe(evaluateUnitScore(context, order, outfitId, leader).displayUnitScore);
});
