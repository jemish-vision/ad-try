export const NO_CONDITION_VALUE = "NO_CONDITION";
export const MAX_NO_CONDITION_SEARCH_TERM_CAMPAIGNS = 25;

export const createNoConditionRow = (extra = {}) => ({
  conditionType: NO_CONDITION_VALUE,
  conditionOperator: "",
  conditionValue: "",
  conditionMaxValue: "",
  conditionStringValue: "",
  conditionStatus: "",
  conditionValueType: "",
  ...extra,
});

export const isNoConditionSelected = (conditions = []) =>
  Array.isArray(conditions) && conditions.some((c) => c?.conditionType === NO_CONDITION_VALUE);

export const withNoConditionOption = (filters = []) => {
  const list = Array.isArray(filters) ? [...filters] : [];
  if (!list.some((el) => el?.value === NO_CONDITION_VALUE)) {
    list.unshift({
      name: "No Condition",
      value: NO_CONDITION_VALUE,
      label: "No Condition",
      isDefault: true,
      isSPFilter: true,
      isSBFilter: true,
      isSDFilter: true,
    });
  }
  return list;
};

export const collapseToNoCondition = (extra = {}) => [createNoConditionRow(extra)];

export const normalizeSubmittedConditions = (conditions = []) =>
  isNoConditionSelected(conditions) ? [] : conditions;

export const hydrateConditionsForEdit = (conditions = [], fallbackRow = {}) => {
  if (!Array.isArray(conditions) || conditions.length === 0) {
    return [createNoConditionRow(fallbackRow)];
  }
  return conditions;
};
