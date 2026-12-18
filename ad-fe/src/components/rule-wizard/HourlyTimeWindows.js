import React from "react";
import { FiAlertCircle, FiPlus, FiTrash2 } from "react-icons/fi";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";

const times = Array.from({ length: 49 }, (_, i) =>
  `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`,
);
const startTimes = times.slice(0, -1);
const endTimes = times.slice(1);
const hasValidTimes = ({ startTime, endTime }) =>
  startTimes.includes(startTime) && endTimes.includes(endTime) && startTime < endTime;
const hasOverlap = (slot, slots) => hasValidTimes(slot) && slots.some((other) =>
  other !== slot && hasValidTimes(other) && slot.startTime < other.endTime && other.startTime < slot.endTime,
);

export function validateHourlyTimeWindows(slots) {
  if (!slots?.some((slot) => slot.enabled !== false)) return "At least one time slot must be enabled";
  if (slots.some((slot) => !hasValidTimes(slot))) {
    return "Each time slot needs a start time before its end time";
  }
  return slots.some((slot) => hasOverlap(slot, slots))
    ? "Time slots cannot overlap"
    : "";
}

export function loadHourlyTimeWindows(config) {
  const slots = config?.slots || [];
  if (config?.slotType === "CUSTOM") return slots;
  return slots.filter((slot) => slot.enabled !== false).map((slot) => ({
    ...slot, endTime: slot.endTime === "00:00" ? "24:00" : slot.endTime,
  }));
}

export function createHourlyTimeWindow(slots, values) {
  return {
    ...values, slotIndex: Math.max(-1, ...slots.map((slot) => slot.slotIndex ?? -1)) + 1,
    startTime: "", endTime: "", enabled: true,
  };
}

export function AddHourlyTimeWindow({ slots, onChange, newSlot }) {
  const { t } = useTranslation();
  return (
    <Button type="button" variant="outline" size="sm" disabled={slots.length >= 48}
      onClick={() => onChange([...slots, createHourlyTimeWindow(slots, newSlot)])}>
      <FiPlus /> {t("Add time slot")}
    </Button>
  );
}

export function HourlyTimeWindowNotice({ slots, error, id }) {
  const { t } = useTranslation();
  const overlapping = slots.some((slot) => hasOverlap(slot, slots));
  const invalidRange = slots.some((slot) => slot.startTime && slot.endTime && !hasValidTimes(slot));
  const message = overlapping ? t("Time slots cannot overlap")
    : error || (invalidRange && t("Each time slot needs a start time before its end time"));
  if (!message) return null;

  return (
    <div id={id} role="alert" className="mt-3 flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-800 dark:border-red-500/30 dark:bg-red-950/30 dark:text-red-200">
      <FiAlertCircle className="mt-px h-4 w-4 shrink-0" aria-hidden="true" />
      <div>
        <p className="font-semibold">{message}</p>
        {overlapping && (
          <p className="mt-0.5">{t("Change the start or end times in the highlighted slots.")}</p>
        )}
      </div>
    </div>
  );
}

export function HourlyTimeWindowFields({ slot, index, slots, onChange, error, errorId }) {
  const { t, i18n } = useTranslation();
  const orderedOptions = [
    { field: "startTime", label: t("Start Time"), options: startTimes },
    { field: "endTime", label: t("End Time"), options: endTimes },
  ];
  const formatter = new Intl.DateTimeFormat(i18n.resolvedLanguage || "en", {
    hour: "numeric", minute: "2-digit", timeZone: "UTC",
  });
  const formatTime = (time) => {
    if (time === "24:00") return t("Midnight (end of day)");
    const [hours, minutes] = time.split(":").map(Number);
    return formatter.format(new Date(Date.UTC(2000, 0, 1, hours, minutes)));
  };
  const conflicting = hasOverlap(slot, slots) || (slot.startTime && slot.endTime && !hasValidTimes(slot));
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-end gap-2">
      {orderedOptions.map(({ field, label, options }) => (
        <div key={field} className="min-w-0">
          <span className="block text-xs font-medium text-slate-600 dark:text-slate-300">{label}</span>
          <Select value={slot[field] || ""} onValueChange={(value) => {
            onChange(slots.map((item, i) => i === index ? { ...item, [field]: value } : item));
          }}>
            <SelectTrigger
              className="h-8 text-xs aria-[invalid=true]:border-red-500 dark:aria-[invalid=true]:border-red-400"
              aria-label={`${label} ${index + 1}`}
              aria-invalid={Boolean(conflicting || (error && !slot[field]))}
              aria-describedby={conflicting || (error && !slot[field]) ? errorId : undefined}
            >
              <SelectValue placeholder={t("Select")} />
            </SelectTrigger>
            <SelectContent>
              {options.map((time) => <SelectItem key={time} value={time}>{formatTime(time)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      ))}
      <Button type="button" variant="ghost" size="sm" className="px-2" aria-label={`${t("Remove")} ${index + 1}`}
        onClick={() => onChange(slots.filter((_, i) => i !== index))}>
        <FiTrash2 />
      </Button>
    </div>
  );
}
