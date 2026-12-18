import React, { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import useSpConnection from "../../../helper/hooks/useSpConnection";
import SpAccountNotConnected from "../../../common/components/SpAccountNotConnected";

const SellerWarehouseDetails = lazy(() => import("./WarehouseDetails"));
const VendorWarehouseInventory = lazy(() => import("../inventoryManagement/WarehouseInventory"));

const LoadingWarehouseInventory = () => {
    const { t } = useTranslation();
    return (
        <div className="flex min-h-[240px] items-center justify-center" role="status">
            <span className="text-sm text-slate-500">{t("Loading warehouse inventory...")}</span>
        </div>
    );
};

export default function WarehouseInventoryRoute() {
    const { t } = useTranslation();
    const { isConnected, isLoaded, isVendor } = useSpConnection();

    if (!isLoaded) {
        return <LoadingWarehouseInventory />;
    }

    if (isVendor) {
        if (!isConnected) {
            return <SpAccountNotConnected feature={t("Vendor warehouse inventory")} />;
        }

        return (
            <Suspense fallback={<LoadingWarehouseInventory />}>
                <VendorWarehouseInventory />
            </Suspense>
        );
    }

    return (
        <Suspense fallback={<LoadingWarehouseInventory />}>
            <SellerWarehouseDetails />
        </Suspense>
    );
}
