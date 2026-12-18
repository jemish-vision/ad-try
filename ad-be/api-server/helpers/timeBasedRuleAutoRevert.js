const { isDeepStrictEqual } = require("node:util");

const BATCH_SIZE = 50;
const running = new Set();

function isExpiredAutoRevertRule(rule, currentDate) {
  return rule.ruleType === "T" && rule.autoRevertOnEnd === true &&
    /^\d{4}-\d{2}-\d{2}$/.test(rule.endDate || "") && currentDate > rule.endDate;
}

function value(valueToCompare) {
  const text = String(valueToCompare ?? "").trim();
  if (!text) return null;
  return /^-?\d+(?:\.\d+)?%?$/.test(text) ? Number(text.replace(/%$/, "")) : text.toUpperCase();
}

function field(change) {
  if (change.placement) return "placement";
  if (change.changed === "campaignState" || (change.changed === "state" && !change.targetId && !change.adGroupId)) return "campaignState";
  if (change.changed === "state") return change.targetId ? "targetState" : "adGroupState";
  return change.changed;
}

const rawTargetId = (id) => String(id ?? "").replace(/^[TK]-/i, "");
const compact = (name) => String(name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const changedAt = (change) => +new Date(change.createdAt);

function readValues(read, groups) {
  const updates = groups.map(({ change }) => change);
  return read.readBatch ? read.readBatch(updates) : Promise.allSettled(updates.map(read));
}

function hasExternalChange(change, current) {
  // On supported resources, the timestamp can catch an external edit even
  // when the field is later changed back to the rule's value.
  const lastUpdate = new Date(current.entity?.extendedData?.lastUpdateDateTime).getTime();
  return lastUpdate > changedAt(change) || value(current.value) !== value(change.newValue);
}

function biddingConfig(change, entity) {
  return change.type === "SP" ? entity?.dynamicBidding : entity?.bidding;
}

function entityKey(change) {
  const setting = field(change);
  const scope = [change.type, String(change.campaignId)];
  if (setting === "targetState" || setting === "bid") scope.push("target", String(change.targetId));
  if (setting === "adGroupState") scope.push("adGroup", String(change.adGroupId));
  if (setting === "placement") scope.push("placement", compact(change.placement));
  return JSON.stringify(scope);
}

function matchesHistory(change, event) {
  if ((event.type && event.type !== change.type) || String(event.changeLevel) !== String(change.campaignId)) return false;
  const setting = field(change);
  const title = String(event.changeType ?? "");
  const placementChange = event.placement || /placement|top of search|rest of search|product page/i.test(title);
  if (setting === "placement") {
    if (!placementChange) return false;
    const placement = event.placement || title.match(/top of search|rest of search|product pages?/i)?.[0];
    return !placement || compact(placement).replace(/pages$/, "page") === compact(change.placement).replace(/pages$/, "page");
  }
  if (setting === "bid" || setting === "targetState") {
    const sameTarget = event.targetId
      ? rawTargetId(event.targetId) === rawTargetId(change.targetId)
      : event.targeting && compact(event.targeting) === compact(change.targetName);
    return Boolean(sameTarget);
  }
  if (setting === "adGroupState") return String(event.adGroupId) === String(change.adGroupId) && !event.targetId && !event.targeting;
  return !event.adGroupId && !event.targetId && !event.targeting && !placementChange &&
    !/budget (?:status|availability)|targeting|ad.?group/i.test(title);
}

function isOwnHistory(event, rows, ruleId) {
  if (event.ruleId) return String(event.ruleId) === String(ruleId);
  // Legacy rule logs follow the affected-row write and lack a rule ID. Match
  // only the same value from the corresponding write, never manual history.
  return ["RULE", "DAYPARTING"].includes(event.source) && rows.some((row) => {
    const delay = changedAt(event) - changedAt(row);
    return delay >= 0 && delay <= 10000 && value(event.newValue) === value(row.newValue);
  });
}

function groupChanges(rows, activeIds) {
  const open = new Map();
  const reverted = [];
  const superseded = [];
  for (const row of rows) {
    const key = `${entityKey(row)}:${field(row)}`;
    if (row.isReverted || row.autoRevertSuperseded) {
      const timeline = open.get(key);
      if (timeline?.some((entry) => activeIds.has(String(entry._id)))) {
        (row.isReverted ? reverted : superseded).push({ timeline });
      }
      open.delete(key);
      continue;
    }
    if (!open.has(key)) open.set(key, []);
    open.get(key).push(row);
  }
  const groups = [...open.values()].flatMap((timeline) => {
    const pending = timeline.filter((row) => activeIds.has(String(row._id)));
    if (!pending.length) return [];
    const latest = pending.at(-1);
    const first = timeline[0];
    return [{ timeline, change: { ...latest, oldValue: first.oldValue }, since: first.createdAt }];
  });
  return { groups, reverted, superseded };
}

function indexBy(rows, keyFor) {
  const index = new Map();
  for (const row of rows) {
    const key = keyFor(row);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(row);
  }
  return index;
}

async function autoRevertExpiredTimeBasedRule({ rule, ruleSchema, profile, currentDate, getAccessToken, handlers, models, createLiveReader }) {
  if (!isExpiredAutoRevertRule(rule, currentDate)) return;
  const { changes, history } = models || {
    changes: require("../models/affectedCampaignByRule.model"),
    history: require("../models/campaignChangeHistory.model"),
  };
  const makeReader = createLiveReader || require("./timeBasedRuleLiveValue").createTimeBasedRuleLiveReader;
  const scope = { configId: rule.configId, profileId: rule.profileId ?? profile.profileId };
  const identity = { ...scope, ruleId: rule._id, ruleSchema };
  const activeFilter = { ...identity, isActive: true, isReverted: { $ne: true } };
  const key = `${scope.configId}:${scope.profileId}:${ruleSchema}:${rule._id}`;
  if (running.has(key)) return;
  running.add(key);
  try {
    const active = await changes.find(activeFilter).select("_id campaignId").lean();
    if (!active.length) return;
    const campaignIds = [...new Set(active.map((row) => row.campaignId))];
    const activeIds = new Set(active.map((row) => String(row._id)));
    const closeGroups = async (groups, reverted) => {
      if (!groups.length) return;
      await changes.updateMany(
        { ...identity, _id: { $in: groups.flatMap((group) => group.timeline.map((row) => row._id)) } },
        { $set: { isActive: false, isReverted: reverted, autoRevertSuperseded: !reverted, closedAt: new Date() } },
      );
    };
    let reader;
    let failed = 0;
    for (let offset = 0; offset < campaignIds.length; offset += BATCH_SIZE) {
      const campaigns = campaignIds.slice(offset, offset + BATCH_SIZE);
      const timeline = await changes.find({ ...identity, campaignId: { $in: campaigns } })
        .select("-metricsHistory -conditionSnapshot").sort({ createdAt: 1, _id: 1 }).lean();
      const { groups, reverted, superseded } = groupChanges(timeline, activeIds);
      await closeGroups(reverted, true);
      await closeGroups(superseded, false);
      if (!groups.length) continue;
      const since = groups.reduce((earliest, group) => group.since < earliest ? group.since : earliest, groups[0].since);
      const [otherChanges, events] = await Promise.all([
        changes.find({ ...scope, campaignId: { $in: campaigns }, ruleId: { $ne: rule._id }, $or: [
          { createdAt: { $gte: since } }, { isReverted: true, closedAt: { $gte: since } },
        ] }).select("campaignId adGroupId targetId placement changed type oldValue newValue createdAt closedAt isReverted").lean(),
        history.find({ ...scope, changeLevel: { $in: campaigns }, createdAt: { $gte: since } }).lean(),
      ]);
      const otherByEntity = indexBy(otherChanges, entityKey);
      const historyByCampaign = indexBy(events, (event) => String(event.changeLevel));

      const conflicts = [];
      const candidates = [];
      for (const group of groups) {
        const from = +new Date(group.since);
        const entity = entityKey(group.change);
        const conflict = (otherByEntity.get(entity) || []).some((row) => value(row.oldValue) !== value(row.newValue) &&
          (changedAt(row) >= from || (row.isReverted && +new Date(row.closedAt) >= from))) ||
          (historyByCampaign.get(String(group.change.campaignId)) || []).some((event) => changedAt(event) >= from && matchesHistory(group.change, event) &&
            value(event.oldValue) !== value(event.newValue) && !isOwnHistory(event, group.timeline, rule._id));
        (conflict ? conflicts : candidates).push(group);
      }
      await closeGroups(conflicts, false);
      if (!candidates.length) continue;

      if (!reader) {
        const accessToken = await getAccessToken(rule.configId);
        if (!accessToken?.adsAccessToken) throw new Error("Account disconnected during time-based rule auto-revert");
        reader = { accessToken, read: makeReader({ profile, accessToken, ruleSchema }) };
      }
      const writeBatchSize = candidates.some(({ change }) => change.type === "SB") ? 10 : BATCH_SIZE;
      for (let slot = 0; slot < candidates.length; slot += writeBatchSize) {
        const batch = candidates.slice(slot, slot + writeBatchSize);
        const live = await readValues(reader.read, batch);
        const overwritten = [];
        const eligible = new Map();
        for (const [index, group] of batch.entries()) {
          const { change } = group;
          const current = live[index];
          if (current?.status !== "fulfilled" || value(change.oldValue) == null || value(change.newValue) == null || !handlers[change.type]) {
            failed++;
            continue;
          }
          if (hasExternalChange(change, current)) {
            overwritten.push(group);
            continue;
          }
          change.liveEntity = current.entity;
          // Each group must use a single Amazon write. This lets the final
          // guard cancel it without leaving untracked writes in another request.
          const setting = field(change);
          const targetKind = setting === "bid" || setting === "targetState" ? String(change.targetId).slice(0, 2) : "";
          const family = `${change.type}:${setting}:${targetKind}`;
          if (!eligible.has(family)) eligible.set(family, []);
          eligible.get(family).push(group);
        }
        await closeGroups(overwritten, false);
        for (const accepted of eligible.values()) {
          const handler = handlers[accepted[0].change.type];
          const lateConflicts = new Set();
          const beforeRequest = async () => {
            // The Axios interceptor calls this after auth and rate-limit waits,
            // and again before every physical retry.
            const fresh = await readValues(reader.read, accepted);
            let incomplete = false;
            for (const [index, group] of accepted.entries()) {
              const { change } = group;
              const current = fresh[index];
              if (current?.status !== "fulfilled") {
                incomplete = true;
              } else if (hasExternalChange(change, current)) {
                lateConflicts.add(group);
              } else if (ruleSchema === "PlacementRule" && !isDeepStrictEqual(
                biddingConfig(change, current.entity), biddingConfig(change, change.liveEntity),
              )) {
                // The existing payload contains other placement values. Retry
                // from a new read so it cannot send a stale sibling setting.
                incomplete = true;
              }
            }
            if (lateConflicts.size || incomplete) throw new Error("Amazon settings changed or could not be verified before auto-revert");
          };
          let outcome;
          try {
            outcome = await handler(accepted.map((group) => group.change), rule, reader.accessToken, profile, { autoRevertOnEnd: true, beforeRequest });
          } finally {
            await closeGroups([...lateConflicts], false);
          }
          const succeeded = new Set((outcome?.succeeded ?? []).map((row) => String(row._id)));
          const confirmed = accepted.filter((group) => succeeded.has(String(group.change._id)));
          await closeGroups(confirmed, true);
          failed += accepted.length - confirmed.length - lateConflicts.size;
        }
      }
    }
    if (failed) throw new Error(`Time-based rule auto-revert could not verify or restore ${failed} setting(s)`);
  } finally {
    running.delete(key);
  }
}

module.exports = { isExpiredAutoRevertRule, autoRevertExpiredTimeBasedRule };
