import React from "react";
import { useTranslation } from "react-i18next";

const DAYS_OF_WEEK = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const INTERVALS = ["Every 10 Days", "Every 15 Days", "Every 30 Days"];

export default function RuleDaysPicker({ selectedDays, onChange, hasError, className = "" }) {
  const { t } = useTranslation();
  const weekdays = selectedDays.filter((day) => DAYS_OF_WEEK.includes(day));
  const allSelected = selectedDays.length === DAYS_OF_WEEK.length &&
    DAYS_OF_WEEK.every((day) => weekdays.includes(day));

  const renderButton = (day, selected, onClick) => (
    <button
      key={day}
      type="button"
      aria-pressed={selected}
      className={`day-btn ${selected ? "active" : ""}`}
      onClick={onClick}
    >
      {t(day)}
    </button>
  );

  return (
    <div className={`days-container flex flex-col gap-2 ${className} ${hasError ? "has-error" : ""}`}>
      <div className="flex flex-wrap gap-2">
        {renderButton("All", allSelected, () => onChange(allSelected ? [] : DAYS_OF_WEEK))}
      </div>
      <div className="flex flex-wrap gap-2">
        {DAYS_OF_WEEK.map((day) => {
          const selected = weekdays.includes(day);
          return renderButton(day, selected, () => {
            onChange(selected ? weekdays.filter((weekday) => weekday !== day) : [...weekdays, day]);
          });
        })}
      </div>
      <div className="flex flex-wrap gap-2">
        {INTERVALS.map((day) => {
          const selected = selectedDays.includes(day);
          return renderButton(day, selected, () => onChange(selected && selectedDays.length === 1 ? [] : [day]));
        })}
      </div>
    </div>
  );
}
