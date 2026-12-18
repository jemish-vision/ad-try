

import { ROLES } from "../../common/constants";

const isViewAbleOnly = ["View Only", "Details View Only"];

export const getCurrentProfileType = () => {
    try {
        const profileObj = JSON.parse(localStorage.getItem("profile"));
        const pType = profileObj?.profile?.type || profileObj?.type;
        if (pType) return pType.toLowerCase().trim();
    } catch (e) {}
    return "seller";
};

export const isPageAllowedForUserType = (pageUserType, currentUserType) => {
    const pType = (pageUserType || "both").toLowerCase().trim();
    if (pType === "both") return true;
    const uType = (currentUserType || "seller").toLowerCase().trim();
    return pType === uType;
};

function PermissionCheck(page, type) {
    let pagePermission = [];
    try {
        const cached = localStorage.getItem("permission");
        if (cached) {
            pagePermission = JSON.parse(cached);
        }
    } catch (e) { }

    const role = localStorage.getItem("role");
    if (role === ROLES.SUPER_ADMIN) return true;

    const targetPage = pagePermission?.find(item => item.pageName === page);
    if (!targetPage) return false;
    if (targetPage.isActive === false) return false;

    const currentProfileType = getCurrentProfileType();
    if (!isPageAllowedForUserType(targetPage.userType, currentProfileType)) {
        return false;
    }

    const campaignsPage = targetPage?.allocatedActions;
    const subCondition = campaignsPage?.find(action => action.actionType === type)?.status;

    const loginUser = localStorage.getItem("loginUser") === "true";
    const isPlanActive = localStorage.getItem("isPlanActive") === "true";

    if (loginUser && !isPlanActive) return isViewAbleOnly?.includes(type);

    return !!subCondition;
}

export { PermissionCheck }