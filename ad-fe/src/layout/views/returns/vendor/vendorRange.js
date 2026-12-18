import moment from "moment";

/**
 * Shared date-range helpers for the Vendor Returns screens.
 * Both tabs must clamp the picked range the same way so the page never asks
 * the API for a window it would silently shorten.
 */

/** Clamp a picked range to `maxDays`, keep the end date, return YYYY-MM-DD. */
export const clampRangeToDays = (dateRange, { defaultDays = 30, maxDays = 400 } = {}) => {
  let end = dateRange?.[1] ? moment(dateRange[1]) : moment().subtract(1, "days");
  if (!end.isValid()) end = moment().subtract(1, "days");

  let start = dateRange?.[0] ? moment(dateRange[0]) : end.clone().subtract(defaultDays - 1, "days");
  if (!start.isValid() || start.isAfter(end)) start = end.clone().subtract(defaultDays - 1, "days");

  const minStart = end.clone().subtract(maxDays - 1, "days");
  if (start.isBefore(minStart)) start = minStart;

  return {
    startDate: start.format("YYYY-MM-DD"),
    endDate: end.format("YYYY-MM-DD"),
  };
};

/** Grid sort direction sent to the API: -1 desc, 1 asc, undefined none. */
export const toSortType = (order) =>
  order === "desc" ? -1 : order === "asc" ? 1 : undefined;
