const normalizeConditionType = (value) => value === "Purchases" ? "Orders" : value;

export const cloneRuleConditions = (conditions) => structuredClone(conditions).map((condition) => ({
  ...condition,
  conditionType: normalizeConditionType(condition.conditionType),
}));

export const createBuiltInRuleFilters = (values) => values.map((value) => ({
  value,
  name: value === "Orders" ? "Purchases" : value,
  label: value === "Orders" ? "Purchases" : value,
  isDefault: true,
  isSPFilter: true,
  isSBFilter: true,
  isSDFilter: true,
}));

export function mergeRuleConditionFilters(filters, builtIns) {
  const options = new Map();
  for (const filter of [...(filters || []), ...builtIns]) {
    const value = filter.value || filter.name || filter._id;
    if (!value) continue;
    const key = String(filter.isDefault ? normalizeConditionType(value) : value);
    const existing = options.get(key);
    if (!existing || (!existing.isDefault && filter.isDefault)) {
      options.set(key, {
        ...filter,
        value: key,
        label: filter.name || filter.label || key,
      });
    }
  }
  return [...options.values()];
}
