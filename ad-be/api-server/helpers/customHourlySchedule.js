const CUSTOM_SLOT_TYPE = "CUSTOM";

function minutes(time, end = false) {
  if (end && time === "24:00") return 1440;
  if (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return NaN;
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

function validateCustomHourlySchedule(config) {
  if (config?.slotType !== CUSTOM_SLOT_TYPE) return "";
  const slots = config.slots;
  if (!Array.isArray(slots) || slots.length > 48 || !slots.some((slot) => slot && slot.enabled !== false)) {
    return "At least one time slot must be enabled";
  }
  const ranges = slots.map((slot) => [minutes(slot?.startTime), minutes(slot?.endTime, true)]);
  if (ranges.some(([start, end]) => start % 30 !== 0 || end % 30 !== 0 || start >= end)) {
    return "Each time slot needs a start time before its end time";
  }
  ranges.sort(([startA], [startB]) => startA - startB);
  return ranges.some(([start], index) => index > 0 && start < ranges[index - 1][1])
    ? "Time slots cannot overlap"
    : "";
}

function findCustomHourlySlot(rule, now, intervalDue = false) {
  const config = rule.hourlyConfig;
  const date = now.format("YYYY-MM-DD");
  const day = now.format("dddd");
  const weekend = day === "Saturday" || day === "Sunday";
  if ((rule.ruleType === "T" && (date < rule.startDate || date > rule.endDate)) ||
      (rule.days?.length && !rule.days.includes(day) && !intervalDue) ||
      (config.frequency === "WEEKEND" && !weekend) ||
      (config.frequency === "WEEKDAY" && weekend)) return undefined;

  const current = minutes(now.format("HH:mm"));
  return config.slots?.find((slot) =>
    slot.enabled !== false && current >= minutes(slot.startTime) && current < minutes(slot.endTime, true),
  );
}

async function isHourlyIntervalDue(rule, now, history, ruleSchema) {
  if (rule.days?.includes(now.format("dddd"))) return false;
  const intervals = (rule.days || []).flatMap((day) => {
    const match = /^Every (7|10|15|30) Days$/.exec(day);
    return match ? [Number(match[1])] : [];
  });
  if (!intervals.length || !findCustomHourlySlot(rule, now, true)) return false;
  const previous = await history.findOne({
    configId: rule.configId, profileId: rule.profileId, ruleId: rule._id, ruleSchema,
    isRun: true, ruleDate: { $lt: now.format("YYYY-MM-DD") },
  }).sort({ ruleDate: -1 }).lean();
  return !previous || (Date.parse(now.format("YYYY-MM-DD")) - Date.parse(previous.ruleDate)) / 86400000 >= Math.min(...intervals);
}

function isBaselineWindow(rule, slot) {
  if (Array.isArray(rule.actionType)) {
    return slot?.actions?.length > 0 && slot.actions.every((action) => Number(action.actionValue) === 0);
  }
  if (!slot || !["Increase", "Decrease", "SetBid", "setBudget"].includes(rule.actionType?.actionName)) {
    return false;
  }
  const changesBudget = rule.isHourlyBudget === true;
  const value = rule.actionType?.actionValueType === "Number"
    ? slot.value ?? (changesBudget ? slot.budgetPercentage ?? slot.bidPercentage : slot.bidPercentage)
    : changesBudget ? slot.budgetPercentage ?? slot.bidPercentage ?? slot.value : slot.bidPercentage ?? slot.value;
  return Number(value) === 0;
}

function assertCustomWindowOpen(rule, now, date, startTime) {
  const slot = findCustomHourlySlot(rule, now, true);
  if (now.format("YYYY-MM-DD") !== date || slot?.startTime !== startTime) {
    throw new Error("The hourly time window has ended");
  }
}

async function restoreCustomHourlyChanges({ model, rule, ruleSchema, profile, getAccessToken, handlers, currentSlot }) {
  const query = {
    configId: rule.configId, profileId: rule.profileId, ruleSchema, ruleId: rule._id,
    isActive: true, isReverted: { $ne: true },
    ...(currentSlot && {
      $nor: [{ ruleDate: currentSlot.date, ruleTime: currentSlot.startTime }],
    }),
  };
  const changes = await model.find(query).lean();
  if (!changes.length) return;
  const credentials = await getAccessToken(rule.configId);
  if (!credentials?.adsAccessToken) throw new Error("Account disconnected during hourly schedule restoration");

  for (let offset = 0; offset < changes.length; offset += 50) {
    const batch = changes.slice(offset, offset + 50);
    const outcomes = await Promise.all(Object.entries(handlers).map(([type, restore]) =>
      restore(batch.filter((change) => change.type === type), rule, credentials, profile),
    ));
    const restored = outcomes.flatMap((result) => result?.succeeded ?? []);
    if (restored.length) {
      await model.updateMany(
        { ...query, _id: { $in: restored.map((change) => change._id) }, isReverted: true },
        { $set: { isActive: false, closedAt: new Date() } },
      );
    }
    if (restored.length !== batch.length || outcomes.some((result) => result?.failed?.length)) {
      throw new Error("Some hourly schedule changes could not be restored");
    }
  }
}

module.exports = {
  CUSTOM_SLOT_TYPE, validateCustomHourlySchedule, findCustomHourlySlot, isHourlyIntervalDue,
  isBaselineWindow, assertCustomWindowOpen, restoreCustomHourlyChanges,
};
