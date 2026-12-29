import type { AccountManifestShape as Account } from '../hololive/vendor/shared/account-data';

export type ConnectLinks = Record<string, {
  profile: Account['cardParameterProfiles'][string];
  effectId: string;
  level2Bloom: number | null | undefined;
  levels: number[];
  extent: {x: number; y: number}[];
}>;
export type SearchConnects = Record<string, {
  level2Bloom: number;
  levels: {permil: number}[];
  extent: number[][];
}>;

const footprint = (points: {x: number; y: number}[]) => points.map(({x,y}) => x+','+y).sort().join('|');

// An assigned card can arrive before its full skill data. Only link an
// existing reviewed effect when the game and search agree at every Bloom.
// Never replace existing records or supply missing lineup skills.
export function withCatalogConnects(account: Account, links?: ConnectLinks, connects?: SearchConnects): Account {
  if (!links || !connects) return account;
  let result = account;
  for (const [id, link] of Object.entries(links)) {
    const {profile, effectId, level2Bloom, extent, levels} = link;
    const effect = account.connectEffects[effectId], search = connects[id];
    if (account.cardParameterProfiles[id] || account.cardConnectEffectIds[id] || profile.cardId !== id ||
        !effect || !search || level2Bloom === undefined ||
        account.connectLevel2BloomByGroup?.[profile.potentialGroupId] !== level2Bloom ||
        search.level2Bloom !== (level2Bloom ?? 0)) continue;
    const offsets = account.connectExtents[effect.extentGroupId];
    if (!offsets?.length || footprint(extent) !== footprint(offsets) ||
        footprint(search.extent.map(([x,y]) => ({x,y}))) !== footprint(offsets) ||
        levels.length !== effect.levels.length || levels.length !== search.levels.length ||
        effect.levels.some(({level,effectPermilUp}, i) => level !== i+1 || levels[i] !== effectPermilUp ||
          search.levels[i].permil !== effectPermilUp)) continue;
    if (result === account) result = {...account, cardParameterProfiles: {...account.cardParameterProfiles},
      cardConnectEffectIds: {...account.cardConnectEffectIds}};
    result.cardParameterProfiles[id] = profile;
    result.cardConnectEffectIds[id] = effectId;
  }
  return result;
}
