import { getCurrentProfileType } from "../helper/permission/PermissionCheck";

/**
 * TourRegistry manages all tour configurations dynamically.
 * Tours can be registered at boot time or lazily loaded.
 */
class TourRegistry {
    constructor() {
        this.tours = new Map();
    }

    /**
     * Register a new tour configuration
     * @param {Object} config - The tour configuration object
     */
    register(config) {
        if (!config || !config.id) {
            console.warn("Tour registration failed: Invalid config or missing ID.");
            return;
        }
        this.tours.set(config.id, config);
    }

    /**
     * Register multiple tours at once
     * @param {Array<Object>} configs 
     */
    registerAll(configs) {
        configs.forEach(config => this.register(config));
    }

    /**
     * Get a tour configuration by ID
     * @param {string} id 
     * @returns {Object|undefined}
     */
    getTour(id) {
        const config = this.tours.get(id);
        if (!config) return undefined;

        const isVendor = getCurrentProfileType() === "vendor";
        const steps = Array.isArray(config.steps)
            ? config.steps
                .filter((step) => (isVendor ? !step.sellerOnly : !step.vendorOnly))
                .map((step) => ({
                    ...step,
                    title: (isVendor && step.vendorTitle) || step.title,
                    content: (isVendor && step.vendorContent) || step.content,
                }))
            : [];

        return {
            ...config,
            title: (isVendor && config.vendorTitle) || config.title,
            steps,
        };
    }

    /**
     * Get all registered tour IDs
     * @returns {Array<string>}
     */
    getAllTourIds() {
        return Array.from(this.tours.keys());
    }
}

export const tourRegistry = new TourRegistry();
