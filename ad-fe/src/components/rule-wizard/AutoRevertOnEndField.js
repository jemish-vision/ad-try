import React from "react";
import { useTranslation } from "react-i18next";
import { Checkbox } from "../ui/checkbox";

export function AutoRevertOnEndField({ id, className, checked, onCheckedChange }) {
  const { t } = useTranslation();

  return (
    <div className={className}>
      <label htmlFor={id} className="m-0 flex w-fit cursor-pointer items-center gap-2 text-sm font-medium text-slate-700 dark:text-slate-300">
        <Checkbox
          id={id}
          checked={checked}
          onCheckedChange={onCheckedChange}
          aria-describedby={id + "-description"}
        />
        {t("Auto-revert changes after End Date")}
      </label>
      <p id={id + "-description"} className="mb-0 mt-1 pl-6 text-xs text-slate-500 dark:text-slate-400">
        {t("Restores initial values unless someone or another rule changed them in the meantime.")}
      </p>
    </div>
  );
}
