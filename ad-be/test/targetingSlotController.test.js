const customHourly = require("../api-server/helpers/customHourlySchedule");
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const moment = require('moment-timezone');
const { default: sift } = require('sift');
const { isNoConditionRule } = require('../api-server/helper/ruleNoCondition.helper');
const { settleTargetingItems } = require('../api-server/helpers/settleTargetingItems');
const source = fs.readFileSync(path.join(__dirname, '../api-server/controllers/targeting.controller.js'), 'utf8');
const extracted = source.slice(source.indexOf('const assertTargetingUpdateConfirmed ='), source.indexOf('exports.CronTargetingRule =')) + '\nexports.helpers={SP:runSponsoredProductRule,SB:runSponsoredBrandRule,SD:runSponsoredDisplayRule};';
const baseRule = { _id:'rule', configId:'config', profileId:1, userId:'user', ruleName:'hourly', isHourlyBid:true, days:['Sunday'], hourlyConfig:{slots:[{startTime:'00:00',endTime:'06:00',enabled:true,bidPercentage:0}]}, actionType:{actionName:'Increase',actionValue:0,actionValueType:'Percentage'}, ruleType:'A' };
const target = {targetId:'T-11',campaignId:22,adGroupId:33,keywordBid:3.95,status:'ENABLED',bidThreshold:{},targeting:'item'};
const profile={configId:'config',profileId:1,timezone:'Asia/Kolkata',countryCode:'IN',currencyCode:'INR',amazonUrl:'https://mock.invalid'};
function harness(options={}) {
 const calls={baseline:[],updates:[],history:[],bulk:[],claim:[],statuses:[]};
 const query = value => ({lean:async()=>value, sort(){return this;}});
 const model={findOne:()=>query(null),find:()=>query([]),findOneAndUpdate:(q,u)=>{calls.history.push({q,u});if(u?.$set?.status)calls.statuses.push(u.$set.status);return query({_id:'history'});},findByIdAndUpdate:()=>query({}),bulkWrite:async ops=>calls.bulk.push(...ops),updateMany:async()=>({}),updateOne:async()=>({})};
 const sandbox={...customHourly,exports:{},moment,settleTargetingItems,process:{env:{AUTOMATION_EXECUTION_MODE:'queue'}},global:{},console,
 cron_logs:()=>{},write_logs:()=>{},getActiveSlot:slots=>slots[0],getAccessToken:async()=>options.noToken?null:{adsAccessToken:'mock'},ruleLimit:fn=>fn(),hasRuleExecutedInSlotOrHour:()=>false,markRuleExecutedInSlotAndHour:()=>{},
 targetingRuleSchema:{...model,find:()=>query(options.rules||[structuredClone(baseRule)])},targetingRuleHistorySchema:model,ruleRunHistorySchema:{...model,find:()=>query(options.slotHistory||[])},cronJobHistorySchema:model,
 affectedCampaignByRuleSchema:{...model,findOne:()=>query(options.existingActive||null)},campaignProductEligibleStatusByRuleSchema:model,
 targetingSchema:model,sbTargetingSchema:model,sdTargetingSchema:model,campaignSchema:model,sbCampaignSchema:model,sdCampaignSchema:model,adGroupsSchema:model,sbAdGroupsSchema:model,sdAdGroupsSchema:model,
 getTypeBasedRuleData:async(rule,type)=>options.rows?.[type]||[],checkCampaignProductAvailability:async()=>({lowStockCampaigns:[]}),getRuleSettings:async()=>({}),getMarketplaceMinBid:()=>0.02,sendMinBidClampedNotification:async()=>{},
 updateSnapshotHistory:async()=>{},recordRuleExecutionChange:async input=>{calls.history.push(input);return options.lifecycleFailure?null:{_id:'lifecycle'};},createBidHistory:async()=>{},createStatusHistory:async()=>{},createCampaignHistory:async()=>{},createAdGroupHistory:async()=>{},checkIfTargetingLastOrNot:async()=>{},checkIfAdGroupLastOrNot:async()=>{},
 resolveHourlyTargetingBaseline:async args=>{calls.baseline.push(args.type);return 3.59;},
 runWithRuleSlot:async(identity,work)=>{calls.claim.push(identity);if(options.claimSkip)return {skipped:true,reason:options.claimSkip};if(options.claimFailure)throw new Error('recovery required');await work({assertActive:async()=>{if(options.ownershipLost)throw new Error('ownership lost');}});return {skipped:false};},
 processBatchUpdates:async args=>{await args.beforeRequest?.();calls.updates.push(args);return options.partial?{successfulItems:[args.updates[0]],failedCount:1,failedItems:[{}]}:{successfulItems:args.updates,failedCount:0,failedItems:[]};},
 retryWithBackoff:fn=>fn(),amazonAxios:async request=>{calls.updates.push(request);if(options.amazonFailure)throw new Error('Amazon unavailable');if(options.amazonDeferred)await options.amazonDeferred;const item=Array.isArray(request.data)?request.data[0]:Object.values(request.data).find(Array.isArray)[0];const idKey=['targetId','keywordId','adGroupId','campaignId'].find(k=>item[k]!==undefined);return {status:207,data:[{[idKey]:item[idKey],code:options.itemError?'INVALID_ARGUMENT':'SUCCESS'}]};}
 };
 vm.runInNewContext(extracted,sandbox);
 return {api:sandbox.exports,calls,sandbox};
}
for (const type of ['SP','SB','SD']) {
 test(type+' custom window stores the frozen bid as the restoration value',async()=>{
  const h=harness();
  const rule=structuredClone(baseRule);
  rule.hourlyConfig.slotType='CUSTOM';
  rule.actionType.actionValue=20;
  await h.api.helpers[type](rule,{},profile,'2026-10-18','00:30',[target]);
  const result=h.calls.history.find(row=>row.changed==='bid');
  assert.equal(Number(result?.oldValue),3.59);
  assert.equal(Number(result?.newValue),4.31);
 });
 test(type+' scheduled hourly freezes baseline while manual/nonhourly keep legacy arithmetic',async()=>{
  const h=harness();const rule=structuredClone(baseRule);await h.api.helpers[type](rule,{},profile,'2026-10-18','00:00',[target]);assert.deepEqual(h.calls.baseline,[type]);const out=h.calls.updates[0];if(type==='SP')assert.equal('existingActive' in out.updates[0].context,false);const bid=type==='SP'?out.updates[0].bid:Array.isArray(out.data)?out.data[0].bid:out.data.targets[0].bid;assert.equal(bid,3.59);
  const manual=harness();await manual.api.helpers[type](rule,{},profile,'2026-10-18','00:03:33',[target],true);assert.equal(manual.calls.baseline.length,0);const m=manual.calls.updates[0];assert.equal(type==='SP'?m.updates[0].bid:Array.isArray(m.data)?m.data[0].bid:m.data.targets[0].bid,3.95);
  const non=harness();await non.api.helpers[type]({...rule,isHourlyBid:false}, {},profile,'2026-10-18','00:00',[target]);assert.equal(non.calls.baseline.length,0);
 });
}
test('scheduled callback uses one slot guard for all ad types and completes only after confirmation',async()=>{const h=harness({rows:{SP:[target],SB:[target],SD:[target]}});const result=await h.api.executeTargetingRulesForProfile(profile,new Date('2026-10-17T18:30:00Z'));assert.equal(result.executedCount,1);assert.equal(h.calls.claim.length,1);assert.equal(h.calls.claim[0].scheduledTime,'00:00');assert.deepEqual(h.calls.baseline,['SP','SB','SD']);assert.equal(typeof h.calls.updates[0].beforeRequest,'function');assert.equal(typeof h.calls.updates[1].meta.beforeRequest,'function');assert.equal(typeof h.calls.updates[2].meta.beforeRequest,'function');assert.equal(h.calls.statuses.at(-2),'COMPLETED');});
for(const options of [{partial:true,rows:{SP:[target,{...target,targetId:'T-12'}]}},{itemError:true,rows:{SB:[target]}},{itemError:true,rows:{SD:[target]}},{amazonFailure:true,rows:{SB:[target]}},{amazonFailure:true,rows:{SD:[target]}},{noToken:true},{ownershipLost:true},{lifecycleFailure:true,rows:{SP:[target]}}])test('failed/unknown update blocks slot '+JSON.stringify(options),async()=>{const h=harness(options);await assert.rejects(h.api.executeTargetingRulesForProfile(profile,new Date('2026-10-17T18:30:00Z')));assert(h.calls.statuses.includes('FAILED'));assert(!h.calls.statuses.includes('COMPLETED'));});
for(const claimSkip of ['ACTIVE_CLAIM','ALREADY_COMPLETED'])test(claimSkip+' does not send/update history',async()=>{const h=harness({claimSkip,rows:{SP:[target]}});const result=await h.api.executeTargetingRulesForProfile(profile,new Date('2026-10-17T18:30:00Z'));assert.equal(result.executedCount,0);assert.equal(h.calls.updates.length,0);assert.equal(h.calls.statuses.includes('RUNNING'),false);});
test('RECOVERY_REQUIRED propagates and no Amazon send',async()=>{const h=harness({claimFailure:true});await assert.rejects(h.api.executeTargetingRulesForProfile(profile,new Date('2026-10-17T18:30:00Z')));assert.equal(h.calls.updates.length,0);});
test('known recovery slots stay blocked on every evaluation without preventing sibling execution', async () => {
    const blocked = { ...structuredClone(baseRule), _id: 'blocked' };
    const h = harness({
        rules: [blocked, structuredClone(baseRule)],
        slotHistory: [{ ruleId: blocked._id, ruleTime: '00:00', isRun: false, slotState: 'RECOVERY_REQUIRED' }],
        rows: { SP: [target] },
    });
    for (const time of ['18:30', '18:31']) {
        const result = await h.api.executeTargetingRulesForProfile(profile, new Date(`2026-10-17T${time}:00Z`));
        assert.equal(result.recoveryRequiredCount, 1);
        assert.equal(result.executedCount, 1);
    }
    assert.deepEqual(h.calls.claim.map(claim => claim.ruleId), [baseRule._id, baseRule._id]);
    assert.equal(h.calls.updates.length, 2);
    assert.equal(h.calls.history.filter(({ u }) => u?.$set?.['details.recoveryRequiredCount'] === 1).length, 2);
});
test('campaign metrics placeholders cannot mask the latest explicit targeting-rule campaign state', async () => {
    const snapshots = [
        { campaignId: 21, reportDate: '2026-12-10' },
        { campaignId: 21, reportDate: '2026-12-09', status: 'ENABLED' },
        { campaignId: 22, reportDate: '2026-12-10', status: null },
        { campaignId: 22, reportDate: '2026-12-09', status: 'ARCHIVED' },
        { campaignId: 22, reportDate: '2026-12-08', status: 'ENABLED' },
        { campaignId: 23, reportDate: '2026-12-10', status: 'PAUSED' },
        { campaignId: 24, reportDate: '2026-12-10', status: 'UNKNOWN' },
        { campaignId: 24, reportDate: '2026-12-09', status: 'ENABLED' },
        { campaignId: 25, reportDate: '2026-12-10', status: '' },
    ].map(row => ({ ...row, profileId: profile.profileId }));
    const campaignSchema = {
        async aggregate(pipeline) {
            let rows = snapshots;
            for (const stage of pipeline) {
                if (stage.$match) rows = rows.filter(sift(stage.$match));
                if (stage.$sort) rows = [...rows].sort((a, b) => b.reportDate.localeCompare(a.reportDate));
                if (stage.$group) {
                    rows = Object.values(Object.groupBy(rows, row => row.campaignId))
                        .map(([row]) => ({ _id: row.campaignId, status: row.status }));
                }
            }
            return rows;
        },
    };
    const sandbox = {
        campaignSchema, targetingRuleSchema: {}, moment, isNoConditionRule, getRuleDate() {}, getTargetingRuleDate: () => ({}),
        targetingPipeline: query => [{ $match: query }],
        getConditionRows: async ({ pipeline }) => pipeline[0].$match.campaignId.$in.map(campaignId => ({ campaignId })),
        checkCampaignProductAvailability: async () => ({ lowStockCampaigns: [] }),
    };
    const selectionSource = source.slice(source.indexOf('const getTypeBasedRuleData ='), source.indexOf('exports.ruleEffectedTargeting ='));
    vm.runInNewContext(`${selectionSource}\nglobalThis.selectTargets = getTypeBasedRuleData;`, sandbox);
    const rule = {
        profileId: profile.profileId, timezone: profile.timezone, reportDate: 'LIFETIME',
        conditions: [{ conditionType: 'Impressions' }],
        campaignIds: { SP: [21, 22, 23, 24, 25] },
    };
    const rows = await sandbox.selectTargets(rule, 'SP', {});
    assert.deepEqual(Array.from(rows, row => row.campaignId), [21, 23]);
});
test('SP partial failure persists confirmed local updates before throwing',async()=>{const h=harness({partial:true});await assert.rejects(h.api.helpers.SP(baseRule,{},profile,'2026-10-18','00:00',[target,{...target,targetId:'T-12'}]));assert(h.calls.bulk.length>0);});
test('SB/SD wait for all item callbacks before failure',async()=>{for(const type of ['SB','SD']){let release;const deferred=new Promise(r=>release=r);const h=harness();let sends=0,finished=false;h.sandbox.amazonAxios=async request=>{sends++;if(sends===1)throw new Error('failed');await deferred;return {status:207,data:[{targetId:12,code:'SUCCESS'}]};};const run=h.api.helpers[type](baseRule,{},profile,'2026-10-18','00:00',[target,{...target,targetId:'T-12'}]).finally(()=>{finished=true;});await new Promise(r=>setImmediate(r));assert.equal(finished,false);release();await assert.rejects(run);}});
test('scheduled waits for sibling slot work before throwing',async()=>{let release;const deferred=new Promise(r=>release=r);const rules=[{...structuredClone(baseRule),_id:'fail'},{...structuredClone(baseRule),_id:'slow'}];const h=harness({rules});let finished=false,slowDone=false;h.sandbox.runWithRuleSlot=async(identity,work)=>{if(identity.ruleId==='fail')throw new Error('failed');await deferred;slowDone=true;return {skipped:true};};const run=h.api.executeTargetingRulesForProfile(profile,new Date('2026-10-17T18:30:00Z')).finally(()=>finished=true);await new Promise(r=>setImmediate(r));assert.equal(finished,false);release();await assert.rejects(run);assert.equal(slowDone,true);});
for(const type of ['SB','SD'])test(type+' controller drains10000 items under real bounded pool with partial failures',async()=>{const h=harness();let inflight=0,maxInflight=0;const ids=new Set();h.sandbox.amazonAxios=async request=>{const item=Array.isArray(request.data)?request.data[0]:request.data.targets[0];assert(!ids.has(String(item.targetId)));ids.add(String(item.targetId));inflight++;maxInflight=Math.max(maxInflight,inflight);await new Promise(r=>setImmediate(r));inflight--;return {status:207,data:[{targetId:item.targetId,code:Number(item.targetId)%113===0?'INVALID_ARGUMENT':'SUCCESS'}]};};const rows=Array.from({length:10000},(_,i)=>({...target,targetId:'T-'+(i+1)}));await assert.rejects(h.api.helpers[type](baseRule,{},profile,'2026-10-18','00:00',rows));assert.equal(ids.size,10000);assert.equal(inflight,0);assert(maxInflight<=5);assert.equal(h.calls.baseline.length,10000);});
for(const type of ['SB','SD'])test(type+' loses ownership during in-flight request and cannot report success',async()=>{const h=harness();let checks=0;await assert.rejects(h.api.helpers[type](baseRule,{},profile,'2026-10-18','00:00',[target],false,{assertActive:async()=>{if(++checks===2)throw Error('ownership lost');}}));assert.equal(h.calls.updates.length,1);assert.equal(h.calls.history.filter(x=>x.ruleSchema==='TargetingRule').length,0);});
for(const type of ['SP','SB','SD'])test(type+' ten-percent and midnight baseline remain stable across stale source rows',async()=>{const h=harness();const rule={...baseRule,actionType:{actionName:'Increase',actionValue:10,actionValueType:'Percentage'}};await h.api.helpers[type](rule,{},profile,'2026-10-18','18:00',[{...target,keywordBid:3.59}]);await h.api.helpers[type](baseRule,{},profile,'2026-10-19','00:00',[target]);await h.api.helpers[type](baseRule,{},profile,'2026-10-19','00:00',[target]);const bids=h.calls.updates.map(out=>type==='SP'?out.updates[0].bid:Array.isArray(out.data)?out.data[0].bid:out.data.targets[0].bid);assert.deepEqual(bids,[3.95,3.59,3.59]);});
test('actual manual handler remains outside slot guard and accepts repeat requests',async()=>{const h=harness();const manualSource=source.slice(source.indexOf('exports.manualRunTargetingRule ='),source.indexOf('const assertTargetingUpdateConfirmed ='));h.sandbox.targetingRuleSchema.findById=()=>({lean:async()=>({...structuredClone(baseRule),campaignIds:{SP:[22]},timezone:profile.timezone})});h.sandbox.getProfile=async()=>profile;h.sandbox.captureManualSelection=async(rule,type,selection)=>selection;vm.runInNewContext(manualSource,h.sandbox);for(let i=0;i<2;i++){let status,payload;await h.api.manualRunTargetingRule({params:{ruleId:'rule'},user:{_id:'user'},body:{data:{SP:[target],SB:[],SD:[]}}},{status(n){status=n;return this;},send(p){payload=p;}});assert.equal(status,200);assert.equal(payload.isSuccess,true);}assert.equal(h.calls.claim.length,0);assert.equal(h.calls.baseline.length,0);assert.equal(h.calls.updates.length,2);});
