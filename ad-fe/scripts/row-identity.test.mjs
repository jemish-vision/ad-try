import assert from 'node:assert/strict';
import { createRowIdentityMap } from '../src/common/grid/rowIdentity.mjs';
const scenarios = {
  targets: Array.from({length:25}, (_,i)=>({campaignId:1,targetId:i,targeting:'target'+i})),
  placements: ['Top of Search','Rest of Search','Product Pages'].map(placement=>({campaignId:1,placement})),
  products: Array.from({length:12}, (_,i)=>({campaignId:1,adId:i,sku:'shared'})),
  duplicates: Array.from({length:4},()=>({_id:'shared',campaignId:1})),
  noIdentity: [{name:'one'},{name:'two'},{name:'three'}],
  zero: [{id:0},{id:1}],
};
for(const [name,rows] of Object.entries(scenarios)){
 const ids=createRowIdentityMap(rows);
 assert.equal(new Set(rows.map(row=>ids.get(row))).size,rows.length,name);
}
const rows=scenarios.targets;
const ids=createRowIdentityMap(rows);
const refreshed=rows.map(row=>({...row,spend:15})).reverse();
const updated=createRowIdentityMap(refreshed);
for(const row of refreshed) assert.equal(updated.get(row),ids.get(rows.find(r=>r.targetId===row.targetId)));
assert.notEqual(createRowIdentityMap([rows[0]],'pinned').get(rows[0]),ids.get(rows[0]));
console.log('8 row identity scenarios passed');
