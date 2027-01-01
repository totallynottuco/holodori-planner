import {eligibleTeamOutfits} from './team-card-pool';

// Keep the full output of the initial worker searches. Merging by song
// score first would discard outfits, orders and lower-ranked teams that can
// have a better Unit Score. Retain no scores or mutable account state.
export function collectPrioritySeeds(responses){
  const unique=new Map();
  for(const response of responses)for(const {order,outfitId} of response.results??[]){
    const key=outfitId+'|'+order.join('|');
    if(!unique.has(key))unique.set(key,{order,outfitId});
  }
  return [...unique.values()];
}

// Native generic-score teams are just starting points for the Unit search.
// Share their identities, never scores or plans. Explore the changed card in
// every legal slot and pair it with its new outfits before normal refinement.
export function priorityUnitSeeds(data,payload,seeds,reward){
  const byId=new Map(data.cards.map(card=>[card.id,card.characterId]));
  const owner=byId.get(reward.id);
  const locked=new Set(payload.options.focusCardIds);
  const unlocked=reward.isNew?eligibleTeamOutfits(data,payload).filter(([,outfit])=>outfit.cardId===reward.id):[];
  const proposals=seeds.slice();
  for(const {order,outfitId} of seeds){
    for(const [id] of unlocked)proposals.push({order,outfitId:id});
    if(order.includes(reward.id))continue;
    const existing=order.findIndex(id=>byId.get(id)===owner);
    for(const [slot,id] of order.entries()){
      if(locked.has(id)||existing!==-1&&slot!==existing)continue;
      const variant=order.slice();
      variant[slot]=reward.id;
      proposals.push({order:variant,outfitId});
      for(const [id] of unlocked)proposals.push({order:variant,outfitId:id});
    }
  }
  return proposals;
}
