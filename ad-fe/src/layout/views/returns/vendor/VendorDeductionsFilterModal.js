import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Dialog, DialogContent, DialogHeader, DialogFooter, DialogTitle } from "../../../../components/ui/dialog";
import { MdFilterAlt } from "react-icons/md";

const getColors = (isDark) => ({
  primary: "#1A9FD4",
  primaryRgb: "26, 159, 212",
  primaryLight: isDark ? "rgba(26, 159, 212, 0.15)" : "#E0F4FD",
  neutral50: isDark ? "rgba(255, 255, 255, 0.05)" : "#F8FAFC",
  neutral100: isDark ? "rgba(255, 255, 255, 0.08)" : "#F1F5F9",
  neutral200: isDark ? "rgba(255, 255, 255, 0.1)" : "#E2E8F0",
  neutral400: isDark ? "rgba(255, 255, 255, 0.4)" : "#94A3B8",
  neutral600: isDark ? "rgba(255, 255, 255, 0.6)" : "#475569",
  neutral700: isDark ? "rgba(255, 255, 255, 0.8)" : "#334155",
  neutral800: isDark ? "rgba(255, 255, 255, 0.9)" : "#1E293B",
  danger: "#E74C3C",
});

/* ── Reusable sub-components ─────────────────────────────────────────────── */

const SectionLabel = ({ children, P }) => (
    <div
        style={{
            fontSize: 10.5,
            fontWeight: 700,
            color: P.neutral400,
            textTransform: "uppercase",
            letterSpacing: "0.8px",
            marginBottom: 10,
            paddingBottom: 6,
            borderBottom: `1px solid ${P.neutral100}`,
        }}
    >
        {children}
    </div>
);

const CheckItem = ({ checked, onChange, label, meta, P }) => (
    <label
        style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "9px 12px",
            borderRadius: 8,
            cursor: "pointer",
            fontSize: 13.5,
            fontWeight: 500,
            color: checked ? P.primary : P.neutral800,
            transition: "all 0.15s",
            border: `1px solid ${checked ? `rgba(${P.primaryRgb}, 0.2)` : "transparent"}`,
            background: checked ? P.primaryLight : "transparent",
        }}
        onMouseEnter={(e) => { if (!checked) e.currentTarget.style.background = P.neutral50; }}
        onMouseLeave={(e) => { if (!checked) e.currentTarget.style.background = "transparent"; }}
    >
        <input
            type="checkbox"
            checked={checked}
            onChange={onChange}
            style={{ accentColor: P.primary, width: 15, height: 15, flexShrink: 0 }}
        />
        <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {label}
        </span>
        {meta ? <span style={{ fontSize: 11, fontWeight: 600, color: P.neutral400 }}>{meta}</span> : null}
    </label>
);

/* ── Main component ─────────────────────────────────────────────────────── */

const VendorDeductionsFilterModal = ({
    open,
    showFilterModal,
    onClose,
    handleModalClose,
    categories = [],
    invoiceTypes = [],
    currencies = [],
    selectedCategories = [],
    setSelectedCategories,
    selectedInvoiceTypes = [],
    setSelectedInvoiceTypes,
    selectedCurrencies = [],
    setSelectedCurrencies,
    onApply,
    onClear,
    isDark,
}) => {
    const { t } = useTranslation();
    const P = getColors(isDark);

    // Accept either prop name so the modal works from any parent wiring.
    const isOpen = open ?? showFilterModal ?? false;
    const closeModal = onClose || handleModalClose || (() => {});

    // Drafts — nothing is committed until "Apply" so a toggle never refetches.
    const [draftCategories, setDraftCategories] = useState([]);
    const [draftInvoiceTypes, setDraftInvoiceTypes] = useState([]);
    const [draftCurrencies, setDraftCurrencies] = useState([]);

    useEffect(() => {
        if (!isOpen) return;
        setDraftCategories(selectedCategories || []);
        setDraftInvoiceTypes(selectedInvoiceTypes || []);
        setDraftCurrencies(selectedCurrencies || []);
    }, [isOpen, selectedCategories, selectedInvoiceTypes, selectedCurrencies]);

    const toggleValue = (value, current, setter) => {
        setter(current.includes(value) ? current.filter((item) => item !== value) : [...current, value]);
    };

    const handleApply = () => {
        if (setSelectedCategories) setSelectedCategories(draftCategories);
        if (setSelectedInvoiceTypes) setSelectedInvoiceTypes(draftInvoiceTypes);
        if (setSelectedCurrencies) setSelectedCurrencies(draftCurrencies);
        if (onApply) onApply();
        else closeModal();
    };

    const handleClearAll = () => {
        setDraftCategories([]);
        setDraftInvoiceTypes([]);
        setDraftCurrencies([]);
        if (onClear) onClear();
        else {
            if (setSelectedCategories) setSelectedCategories([]);
            if (setSelectedInvoiceTypes) setSelectedInvoiceTypes([]);
            if (setSelectedCurrencies) setSelectedCurrencies([]);
        }
    };

    const renderSection = ({ title, allLabel, options, draft, setDraft, getLabel }) => (
        <div style={{ marginBottom: 22 }}>
            <SectionLabel P={P}>{title}</SectionLabel>
            <CheckItem
                checked={draft.length === 0}
                onChange={() => setDraft([])}
                label={allLabel}
                P={P}
            />
            {options.length === 0 ? (
                <p style={{ color: P.neutral400, fontSize: 13, padding: "6px 12px", margin: 0 }}>
                    {t("No options available")}
                </p>
            ) : (
                options.map((option) => (
                    <CheckItem
                        key={option.value}
                        checked={draft.includes(option.value)}
                        onChange={() => toggleValue(option.value, draft, setDraft)}
                        label={getLabel(option)}
                        meta={option.lines ? `${option.lines} ${t("Lines")}` : ""}
                        P={P}
                    />
                ))
            )}
        </div>
    );

    return (
        <Dialog open={isOpen} onOpenChange={(nextOpen) => { if (!nextOpen) closeModal(); }}>
            <DialogContent className="sm:max-w-[720px] p-0 overflow-hidden" hideCloseButton={false}>
                <DialogHeader
                    className="p-5 border-b"
                    style={{
                        borderBottom: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid #f1f5f9",
                        background: isDark ? "transparent" : "#fff",
                    }}
                >
                    <DialogTitle asChild>
                        <div className="w-full flex justify-between items-center">
                            <div className="flex items-center gap-2">
                                <div
                                    style={{
                                        width: 36,
                                        height: 36,
                                        borderRadius: 10,
                                        background: isDark ? "rgba(26, 159, 212, 0.15)" : "#E0F4FD",
                                        color: "#1A9FD4",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "center",
                                        flexShrink: 0,
                                    }}
                                >
                                    <MdFilterAlt size={20} style={{ display: "inline-block" }} />
                                </div>
                                <div>
                                    <span
                                        className="font-bold"
                                        style={{ fontSize: 16, color: isDark ? "rgba(255, 255, 255, 0.92)" : "#0f172a" }}
                                    >
                                        {t("Filters")}
                                    </span>
                                </div>
                            </div>
                        </div>
                    </DialogTitle>
                </DialogHeader>

                <div style={{ padding: 24, maxHeight: 460, overflowY: "auto", background: isDark ? "transparent" : "#fff" }}>
                    {renderSection({
                        title: t("Category"),
                        allLabel: t("All Categories"),
                        options: categories,
                        draft: draftCategories,
                        setDraft: setDraftCategories,
                        getLabel: (option) => t(option.label || option.value),
                    })}
                    {renderSection({
                        title: t("Invoice Type"),
                        allLabel: t("All Invoice Types"),
                        options: invoiceTypes,
                        draft: draftInvoiceTypes,
                        setDraft: setDraftInvoiceTypes,
                        getLabel: (option) => option.value,
                    })}
                    {renderSection({
                        title: t("Currency"),
                        allLabel: t("All Currencies"),
                        options: currencies,
                        draft: draftCurrencies,
                        setDraft: setDraftCurrencies,
                        getLabel: (option) => option.value,
                    })}
                </div>

                <DialogFooter
                    className="p-4 border-t"
                    style={{
                        borderTop: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid #f1f5f9",
                        background: isDark ? "transparent" : "#fff",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        width: "100%",
                    }}
                >
                    <button
                        style={{
                            background: "transparent",
                            color: P.danger,
                            fontWeight: 700,
                            borderRadius: 8,
                            padding: "8px 12px",
                            border: "none",
                            cursor: "pointer",
                            fontSize: 13,
                        }}
                        onClick={handleClearAll}
                    >
                        {t("Clear All")}
                    </button>

                    <div className="flex items-center" style={{ gap: 8 }}>
                        <button
                            style={{
                                background: isDark ? "transparent" : "#fff",
                                color: P.neutral700,
                                fontWeight: 600,
                                borderRadius: 8,
                                padding: "8px 16px",
                                border: isDark ? "1px solid rgba(255, 255, 255, 0.15)" : `1.5px solid ${P.neutral200}`,
                                cursor: "pointer",
                                fontSize: 13,
                                transition: "all 0.15s",
                            }}
                            onClick={closeModal}
                        >
                            {t("Cancel")}
                        </button>
                        <button
                            style={{
                                background: "linear-gradient(135deg, #1A9FD4 0%, #2374F2 100%)",
                                border: "none",
                                borderRadius: 8,
                                padding: "8px 24px",
                                fontWeight: 600,
                                fontSize: 14,
                                color: "#fff",
                                boxShadow: "0 4px 12px rgba(2, 70, 139, 0.15)",
                                cursor: "pointer",
                            }}
                            onClick={handleApply}
                        >
                            {t("Apply")}
                        </button>
                    </div>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export default VendorDeductionsFilterModal;
