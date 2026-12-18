import { useContext, useMemo } from "react";
import { ProfileContext } from "../usecontext/useContext";

/**
 * Hook to determine if the currently active Amazon profile has its
 * Selling Partner (SP) API account connected (isSpSyncEnabled === true).
 *
 * @returns {{
 *   isConnected: boolean,
 *   isLoaded: boolean,
 *   profile: object | null,
 *   profileId: number | string | null
 * }}
 */
export const useSpConnection = () => {
    const { selectedConfig, profileData, profileId, loginUser } = useContext(ProfileContext);

    const result = useMemo(() => {
        const isMockUser = Boolean(loginUser?.isMockUser || localStorage.getItem("isMockUser") === "true");

        // 1. Context selectedConfig profile
        const contextProfile = selectedConfig?.profile;

        // 2. localStorage fallback
        let storedProfile = null;
        try {
            const raw = localStorage.getItem("profile");
            if (raw) {
                const parsed = JSON.parse(raw);
                storedProfile = parsed?.profile || null;
            }
        } catch (e) { }

        // 3. Match from profileData list if available
        const currentProfileId = profileId?.value || contextProfile?.profileId || storedProfile?.profileId;
        const listMatch = profileData?.profiles?.find(
            (p) => String(p.profileId) === String(currentProfileId)
        );

        const activeProfile = listMatch || contextProfile || storedProfile;
        const isLoaded = Boolean(isMockUser || activeProfile && currentProfileId);
        const isVendor = String(activeProfile?.type || "").toLowerCase() === "vendor";
        const isConnected = Boolean(isMockUser ||
            activeProfile?.isSpSyncEnabled === true ||
            (isVendor && (
                activeProfile?.isVendorSyncEnabled === true ||
                activeProfile?.isVendorActive === true ||
                activeProfile?.vendorConfig?.isActive === true
            ))
        );

        return {
            isConnected,
            isLoaded,
            isVendor,
            profile: activeProfile,
            profileId: currentProfileId || (isMockUser ? 99999901 : null),
        };
    }, [selectedConfig, profileData, profileId, loginUser]);

    return result;
};

export default useSpConnection;
