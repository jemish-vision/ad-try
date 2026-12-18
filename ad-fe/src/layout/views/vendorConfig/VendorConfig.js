import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";
import moment from "moment";
import axios from "axios";
import AgTable from "../../../common/grid/AgTable";
import Filter from "../../../helper/filter/Filter";
import { Toast } from "../../../helper/links/Link";
import { AppTooltip } from "../../../components/ui/AppTooltip";
import { CustomModal } from "../../../helper/modal/CustomModal";
import AddVendorAccountModal from "./AddVendorAccountModal";
import {
  ApiVendorConfigList,
  ApiDisconnectVendorConfig,
} from "../../../api-wrapper/ApiAdsConfig";

const formatDate = (date) => (date ? moment(date).format("DD/MM/YYYY hh:mm:ss A") : "--");

const VendorConfig = () => {
  const { t } = useTranslation();
  const location = useLocation();
  const handledQueryRef = useRef(false);
  const [configList, setConfigList] = useState([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [isDark, setIsDark] = useState(document.documentElement.getAttribute("data-theme") === "dark");
  const [loadingGrid, setLoadingGrid] = useState(false);
  const [connectingProfileId, setConnectingProfileId] = useState(null);
  const [addModalRow, setAddModalRow] = useState(null);
  const [disconnectConfirm, setDisconnectConfirm] = useState(null);
  const [selectedConfigId, setSelectedConfigId] = useState("all");

  useEffect(() => {
    const handle = () => setIsDark(document.documentElement.getAttribute("data-theme") === "dark");
    const observer = new MutationObserver(handle);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const status = params.get("status");
    const message = params.get("message");

    if (!handledQueryRef.current) {
      if (status === "success") {
        handledQueryRef.current = true;
        Toast.success(t("Amazon Vendor Central Connected Successfully!"));
        window.history.replaceState({}, "", window.location.pathname + "?tab=vendor-config");
      } else if (status === "error" && message) {
        handledQueryRef.current = true;
        Toast.error(decodeURIComponent(message));
        window.history.replaceState({}, "", window.location.pathname + "?tab=vendor-config");
      }
    }
  }, [location.search, t]);

  const ApiListing = async (skip = false) => {
    setLoadingGrid(true);
    try {
      const res = await ApiVendorConfigList(undefined, skip);
      if (res?.isSuccess) {
        const listData = (res?.data || []).filter(r => (r?.type || "").toLowerCase() === "vendor");
        listData.sort((a, b) => {
          const nameA = (a?.configId?.companyName || "").toLowerCase();
          const nameB = (b?.configId?.companyName || "").toLowerCase();
          if (nameA !== nameB) return nameA.localeCompare(nameB);
          const profA = (a?.name || "").toLowerCase();
          const profB = (b?.name || "").toLowerCase();
          return profA.localeCompare(profB);
        });
        setConfigList(listData);
      } else {
        Toast.error(res?.message ? t(res.message) : t("Failed to fetch vendor config"));
      }
    } catch {
      Toast.error(t("Something went wrong"));
    } finally {
      setLoadingGrid(false);
    }
  };

  useEffect(() => {
    ApiListing();
  }, []);

  const handleConnectVendor = useCallback(async (profileId) => {
    const newTab = window.open("", "_blank");
    if (newTab) {
      newTab.document.write(`<!DOCTYPE html><html><head><title>Redirecting…</title>
        <style>
          *{margin:0;padding:0;box-sizing:border-box}
          body{display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;background:#fff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif}
          .ring{width:36px;height:36px;border:3px solid #e5e7eb;border-top-color:#d97706;border-radius:50%;animation:spin .7s linear infinite;margin-bottom:24px}
          @keyframes spin{to{transform:rotate(360deg)}}
          p{color:#111827;font-size:15px;font-weight:500;margin-bottom:6px}
          span{color:#9ca3af;font-size:13px}
        </style></head>
        <body><div class="ring"></div><p>${t("Connecting to Amazon Vendor Central")}</p><span>${t("You'll be redirected automatically to Vendor Central")}</span></body></html>`);
      newTab.document.close();
    }

    setConnectingProfileId(profileId);
    try {
      const response = await axios.post(`${process.env.REACT_APP_API_BASE}/api/config/amazonVendorRedirect`, {
        profileId,
        reconnect: false,
      });

      if (response.data && response.data.isSuccess && response.data.data.authUrl) {
        newTab.location.href = response.data.data.authUrl;
      } else {
        if (newTab) newTab.close();
        Toast.error(t("Failed to initiate connection:") + " " + (response.data.message || t("Unknown error")));
      }
    } catch (error) {
      if (newTab) newTab.close();
      console.error("Error connecting vendor central:", error);
      Toast.error(t("An error occurred while connecting to Vendor Central."));
    } finally {
      setConnectingProfileId(null);
    }
  }, [t]);

  const executeDisconnect = async () => {
    if (!disconnectConfirm) return;
    try {
      const res = await ApiDisconnectVendorConfig({ vendorConfigId: disconnectConfirm?.vendorConfig?._id });
      if (res.isSuccess) {
        Toast.success(t("Vendor account disconnected successfully"));
        ApiListing();
      } else {
        Toast.error(res.message || t("Failed to disconnect"));
      }
    } catch {
      Toast.error(t("Something went wrong while disconnecting"));
    } finally {
      setDisconnectConfirm(null);
    }
  };

  const columns = useMemo(
    () => [
      {
        headerName: t("Action"),
        field: "action",
        title: "Action",
        minWidth: 160,
        sortable: false,
        resizable: false,
        cellRenderer: (params) => {
          const row = params.data;
          if (!row) return null;
          const isConnected = Boolean(row?.vendorConfig?.isActive);

          return (
            <div className="action_container gap-2 flex items-center pr-3" style={{ height: "100%", paddingTop: "6px" }}>
              {isConnected ? (
                <AppTooltip text={t("Disconnect Vendor Account")}>
                  <button
                    onClick={() => setDisconnectConfirm(row)}
                    style={{
                      background: isDark ? "rgba(239, 68, 68, 0.1)" : "#fef2f2",
                      border: isDark ? "1px solid rgba(239, 68, 68, 0.2)" : "1px solid #fee2e2",
                      borderRadius: "100px",
                      color: isDark ? "#f87171" : "#ef4444",
                      width: "32px",
                      height: "32px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: "pointer",
                      transition: "all 0.15s ease",
                    }}
                  >
                    <i className="fa fa-unlink" />
                  </button>
                </AppTooltip>
              ) : connectingProfileId === row?.profileId ? (
                <div
                  style={{
                    width: "32px",
                    height: "32px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: isDark ? "#fbbf24" : "#d97706",
                  }}
                >
                  <i className="fa fa-spinner fa-spin" />
                </div>
              ) : (
                <AppTooltip text={row?.vendorConfig?.disconnectedAt ? t("Reconnect Vendor Central") : t("Connect with Vendor Central OAuth")}>
                  <button
                    onClick={() => handleConnectVendor(row?.profileId)}
                    style={{
                      background: isDark ? "rgba(245, 158, 11, 0.1)" : "#fffbeb",
                      border: isDark ? "1px solid rgba(245, 158, 11, 0.2)" : "1px solid #fde68a",
                      borderRadius: "100px",
                      color: isDark ? "#fbbf24" : "#d97706",
                      width: "32px",
                      height: "32px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: "pointer",
                      transition: "all 0.15s ease",
                    }}
                  >
                    <i className="fa fa-link" />
                  </button>
                </AppTooltip>
              )}

              {/* Enter Refresh Token manually */}
              <AppTooltip text={t("Enter Vendor Refresh Token Manually")}>
                <button
                  onClick={() => setAddModalRow(row)}
                  style={{
                    background: isDark ? "rgba(59, 130, 246, 0.1)" : "#eff6ff",
                    border: isDark ? "1px solid rgba(59, 130, 246, 0.2)" : "1px solid #dbeafe",
                    borderRadius: "100px",
                    color: isDark ? "#60a5fa" : "#2563eb",
                    width: "32px",
                    height: "32px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: "pointer",
                    transition: "all 0.15s ease",
                  }}
                >
                  <i className="fa fa-key" />
                </button>
              </AppTooltip>
            </div>
          );
        },
      },
      {
        headerName: t("Profile Name"),
        field: "name",
        title: "Profile Name",
        minWidth: 200,
        sortable: true,
        resizable: true,
        wrapText: true,
        autoHeight: true,
        cellRenderer: (params) => {
          const row = params.data;
          if (!row) return null;
          return (
            <div className="flex items-center gap-2" style={{ height: "100%" }}>
              <span className="font-semibold text-slate-900 dark:text-white">
                {row?.countryCode} | {row?.name}
              </span>
            </div>
          );
        },
      },
      {
        headerName: t("Marketplace ID"),
        field: "marketplaceStringId",
        title: "Marketplace ID",
        minWidth: 160,
        sortable: false,
        resizable: true,
        wrapText: true,
        autoHeight: true,
        cellRenderer: (params) => <p className="text-slate-600 dark:text-slate-300">{params.value || "--"}</p>,
      },
      {
        headerName: t("Vendor ID / Code"),
        field: "vendorConfig.vendorId",
        title: "Vendor ID / Code",
        minWidth: 150,
        sortable: false,
        resizable: true,
        wrapText: true,
        autoHeight: true,
        cellRenderer: (params) => {
          const row = params.data;
          return <span className="font-mono text-sm">{row?.vendorConfig?.vendorId || "--"}</span>;
        },
      },
      {
        headerName: t("Token Updated At"),
        field: "vendorConfig.updatedAt",
        title: "Token Updated At",
        minWidth: 190,
        sortable: false,
        resizable: true,
        wrapText: true,
        autoHeight: true,
        cellRenderer: (params) => {
          const row = params.data;
          return <span>{formatDate(row?.vendorConfig?.updatedAt)}</span>;
        },
      },
      {
        headerName: t("Status"),
        field: "status",
        title: "Status",
        minWidth: 140,
        sortable: false,
        resizable: true,
        wrapText: true,
        autoHeight: true,
        cellRenderer: (params) => {
          const row = params.data;
          if (!row) return null;
          const isConnected = Boolean(row?.vendorConfig?.isActive);
          const isDisconnected = Boolean(!row?.vendorConfig?.isActive && row?.vendorConfig?.disconnectedAt);

          if (isConnected) {
            return (
              <div className="flex items-center" style={{ height: "100%" }}>
                <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">
                  <i className="fa fa-check mr-1" /> {t("Connected")}
                </span>
              </div>
            );
          }
          if (isDisconnected) {
            return (
              <div className="flex items-center" style={{ height: "100%" }}>
                <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-800">
                  <i className="fa fa-exclamation-triangle mr-1" /> {t("Disconnected")}
                </span>
              </div>
            );
          }
          return (
            <div className="flex items-center" style={{ height: "100%" }}>
              <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-slate-100 dark:bg-slate-800 text-slate-500">
                {t("Not Connected")}
              </span>
            </div>
          );
        },
      },
    ],
    [isDark, connectingProfileId, t, handleConnectVendor]
  );

  const groupedConfigs = useMemo(() => {
    const groups = {};
    configList.forEach((row) => {
      const configIdVal = row?.configId?._id || row?.vendorConfig?.configId || "unconfigured";
      const companyName = row?.configId?.companyName || "Unconfigured";
      if (!groups[configIdVal]) {
        groups[configIdVal] = {
          configId: configIdVal,
          companyName,
          profiles: [],
        };
      }
      groups[configIdVal].profiles.push(row);
    });
    return Object.values(groups).sort((a, b) => a.companyName.localeCompare(b.companyName));
  }, [configList]);

  const filteredGroups = useMemo(() => {
    if (!searchQuery) return groupedConfigs;
    const query = searchQuery.toLowerCase().trim();
    return groupedConfigs
      .map((group) => {
        const matchesCompany = group.companyName.toLowerCase().includes(query);
        const matchedProfiles = group.profiles.filter(
          (p) =>
            (p?.name || "").toLowerCase().includes(query) ||
            (p?.countryCode || "").toLowerCase().includes(query) ||
            (p?.vendorConfig?.vendorId || "").toLowerCase().includes(query)
        );
        if (matchesCompany) return group;
        if (matchedProfiles.length > 0) return { ...group, profiles: matchedProfiles };
        return null;
      })
      .filter(Boolean);
  }, [groupedConfigs, searchQuery]);


  const displayedProfiles = useMemo(() => {
    if (selectedConfigId === "all") {
      return filteredGroups.reduce((acc, curr) => [...acc, ...curr.profiles], []);
    }
    const found = filteredGroups.find((g) => g.configId === selectedConfigId);
    return found ? found.profiles : [];
  }, [filteredGroups, selectedConfigId]);

  return (
    <div className="middle_container vendor-config-container" style={{ padding: "0 24px 24px 24px" }}>
      <Filter
        isSearch
        searchPlaceholder={t("Search vendor profiles...")}
        onSearchChange={(val) => setSearchQuery(val)}
        isReload
        onReload={ApiListing}
      />

      {/* Tabs for Groups if multiple */}
      <div className="flex items-center gap-2 my-4 flex-wrap">
        <button
          onClick={() => setSelectedConfigId("all")}
          className={`px-4 py-2 rounded-xl text-xs font-semibold transition-all ${
            selectedConfigId === "all"
              ? "bg-amber-500 text-white shadow-md shadow-amber-500/20"
              : "bg-slate-100 hover:bg-slate-200 text-slate-700 dark:bg-white/5 dark:text-slate-300 dark:hover:bg-white/10"
          }`}
        >
          {t("All Accounts")} ({configList.length})
        </button>
        {groupedConfigs.map((group) => (
          <button
            key={group.configId}
            onClick={() => setSelectedConfigId(group.configId)}
            className={`px-4 py-2 rounded-xl text-xs font-semibold transition-all ${
              selectedConfigId === group.configId
                ? "bg-amber-500 text-white shadow-md shadow-amber-500/20"
                : "bg-slate-100 hover:bg-slate-200 text-slate-700 dark:bg-white/5 dark:text-slate-300 dark:hover:bg-white/10"
            }`}
          >
            {group.companyName} ({group.profiles.length})
          </button>
        ))}
      </div>

      {/* Grid Display */}
      <div className="data_table position-relative rounded-2xl border border-slate-200/80 dark:border-white/10 overflow-hidden bg-white dark:bg-[#0c1222]/90 shadow-sm" style={{ height: "calc(100vh - 310px)", minHeight: "350px" }}>
        <AgTable
          tableId={`vendorConfig-${selectedConfigId}`}
          onRefresh={() => ApiListing(true)}
          loading={loadingGrid}
          rowData={displayedProfiles}
          columnDefs={columns}
          totalRecords={displayedProfiles.length}
          perPage={displayedProfiles.length || 25}
          rowHeight={60}
          currentPage={1}
          onPageChange={() => {}}
          onPerPageChange={() => {}}
          onSortChanged={() => {}}
          showPagination={false}
          height="100%"
          minHeight="270px"
        />
      </div>

      {/* Add / Edit Vendor Token Modal */}
      {addModalRow && (
        <AddVendorAccountModal
          show={Boolean(addModalRow)}
          onHide={() => setAddModalRow(null)}
          rowData={addModalRow}
          refreshGrid={ApiListing}
        />
      )}

      {/* Disconnect Confirmation Modal */}
      {disconnectConfirm && (
        <CustomModal
          showModal={Boolean(disconnectConfirm)}
          handleCloseModal={() => setDisconnectConfirm(null)}
          title={t("Disconnect Vendor Account")}
          modalBody={
            <div className="text-sm text-slate-600 dark:text-slate-300 py-2">
              <p>
                {t("Are you sure you want to disconnect Vendor Central for profile")}{" "}
                <strong>
                  {disconnectConfirm?.countryCode} | {disconnectConfirm?.name}
                </strong>
                ?
              </p>
              <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                {t("This will stop automated token refreshes and data synchronization for this vendor profile.")}
              </p>
            </div>
          }
          btnName={t("Disconnect")}
          btnColor="btn-danger"
          handleBtnClick={executeDisconnect}
        />
      )}
    </div>
  );
};

export default VendorConfig;
