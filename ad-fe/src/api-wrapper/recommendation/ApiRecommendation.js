import axios from "axios";
import { getMarketplaceMinBid } from "../../helper/currencyCode/CurrencyCode";

const api = `${process.env.REACT_APP_API_BASE}/api/recommendation/`
const authToken = localStorage.getItem('sellerToken')
const headers = {
    Authorization: `Bearer ${authToken}`,
    'Content-Type': 'application/json'
};

const ApiGetRules = (data) => {
    return axios.post(`${api}getRules`, data, { headers, skipLoader: true })
        .then(res => res.data).catch(res => res.data)
}

const ApiGetRuleById = (id, data) => {
    return axios.post(`${api}getRuleById/${id}`, data, { headers })
        .then(res => res.data).catch(res => res.data)
}

const ApiUpdateRules = (id, data) => {
    return axios.post(`${api}updateRules/${id}`, data, { headers })
        .then(res => res.data).catch(res => res.data)
}

const ApiAddRules = (data) => {
    return axios.post(`${api}addRules`, data, { headers })
        .then(res => res.data).catch(res => res.data)
}

const ApiStatusChange = (data) => {
    return axios.post(`${api}statusChange`, data, { headers })
        .then(res => res.data).catch(res => res.data)
}

const ApiDeleteRule = (id) => {
    return axios.post(`${api}deleteRule/${id}`, {}, { headers })
        .then(res => res.data).catch(res => res.data)
}

const ApiGetRecommendation = (data) => {
    return axios.post(`${api}getRecommendation`, data, { headers })
        .then(res => res.data).catch(res => res.data)
}

const ApiReorderRecommendations = (data) => {
    return axios.post(`${api}reorderRecommendations`, data, { headers, skipLoader: true })
        .then(res => res.data).catch(res => res.data)
}

const ApiGetTotalRecommendationCount = (data) => {
    return axios.post(`${api}getTotalRecommendationCount`, data, { headers: { ...headers, 'x-skip-loader': true }, skipLoader: true })
        .then(res => res.data).catch(res => res.data)
}

const ApiGetRecommendationData = (id, data) => {
    return axios.post(`${api}getRecommendationData/${id}`, data, { headers })
        .then(res => res.data).catch(res => res.data)
}

export function getInitialRecommendationDetailParams(gridName, currencyCode, countryCode) {
    return {
        page: 1,
        perPage: 25,
        ...(gridName === "Targeting" && {
            targetingModal: true,
            filterType: "all",
            minimumBid: getMarketplaceMinBid(currencyCode, countryCode, null),
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
    };
}

const ApiDeleteRecommendation = (id, data) => {
    return axios.post(`${api}deleteRecommendation/${id}`, data, { headers, timeout: 120000 })
        .then(res => res.data).catch(res => res.data)
}

const ApiApplyRuleRecommendation = (id, data, options = {}) => {
    return axios.post(`${api}applyRuleRecommendation/${id}`, data, {
        headers: { ...headers, ...(options.headers || {}) },
        timeout: 180000,
    })
        .then(res => res.data).catch(res => res.data)
}

const ApiBulkUpdateRuleDateFilter = (data) => {
    return axios.post(`${api}bulkUpdateRuleDateFilter`, data, { headers })
        .then(res => res.data).catch(res => res.data);
};

const ApiCopyRulesToProfiles = (data) => {
    return axios.post(`${api}copyRulesToProfiles`, data, { headers })
        .then(res => res.data).catch(res => res.data);
};

const ApiExportRecommandationRule = (data) => {
    return axios.post(`${api}exportRecommandationRule`, data, { headers, responseType: "blob" })
    // .then(res => res.data).catch(res => res.data)
}

const ApiImportRecommandationRule = (data) => {
    return axios.post(`${api}importRecommandationRule`, data, { headers: { ...headers, "Content-Type": "multipart/form-data" } })
        .then(res => res.data).catch(res => res.data)
}

const ApiGetRecommendationsHub = (data) => {
    const dashboardApi = `${process.env.REACT_APP_API_BASE}/api/dashboard/`;
    return axios.post(`${dashboardApi}recommendations-hub`, data, { headers: { ...headers, 'x-skip-loader': true }, skipLoader: true })
        .then(res => res.data).catch(res => res.data);
};

// Tags for recommendation configurations
const ApiGetRecommendationTags = (data) => {
    return axios.post(`${api}tags`, data, { headers: { ...headers, 'x-skip-loader': true }, skipLoader: true })
        .then(res => res.data).catch(res => res?.response?.data || res?.data)
}

const ApiCreateRecommendationTag = (data) => {
    return axios.post(`${api}tags/create`, data, { headers: { ...headers, 'x-skip-loader': true }, skipLoader: true })
        .then(res => res.data).catch(res => res?.response?.data || res?.data)
}

const ApiRenameRecommendationTag = (data) => {
    return axios.post(`${api}tags/rename`, data, { headers })
        .then(res => res.data).catch(res => res?.response?.data || res?.data)
}

const ApiDeleteRecommendationTag = (data) => {
    return axios.post(`${api}tags/delete`, data, { headers })
        .then(res => res.data).catch(res => res?.response?.data || res?.data)
}

export {
    ApiGetRecommendationTags,
    ApiCreateRecommendationTag,
    ApiRenameRecommendationTag,
    ApiDeleteRecommendationTag,
    ApiGetRules,
    ApiGetRuleById,
    ApiUpdateRules,
    ApiAddRules,
    ApiStatusChange,
    ApiDeleteRule,

    ApiGetRecommendation,
    ApiReorderRecommendations,
    ApiGetTotalRecommendationCount,
    ApiGetRecommendationData,
    ApiDeleteRecommendation,

    ApiApplyRuleRecommendation,

    ApiBulkUpdateRuleDateFilter,
    ApiCopyRulesToProfiles,
    ApiExportRecommandationRule,
    ApiImportRecommandationRule,
    ApiGetRecommendationsHub,
};

