import axios from "axios";

const api = `${process.env.REACT_APP_API_BASE}/api/seller/order/`
const authToken = localStorage.getItem('sellerToken')
const headers = {
    Authorization: `Bearer ${authToken}`,
    'Content-Type': 'application/json'
};

const ApiVendorReturnsFilterDropdowns = (data) => {
    return axios.post(`${api}vendor-returns-filter-dropdowns`, data, { headers: { ...headers, 'x-skip-loader': true }, skipLoader: true })
        .then(res => res.data).catch(res => res.data)
}

const ApiVendorReturnsGraph = (data) => {
    return axios.post(`${api}vendor-returns-graph`, data, { headers: { ...headers, 'x-skip-loader': true }, skipLoader: true })
        .then(res => res.data).catch(res => res.data)
}

const ApiVendorReturnsGrid = (data) => {
    return axios.post(`${api}vendor-returns-grid`, data, { headers: { ...headers, 'x-skip-loader': true }, skipLoader: true })
        .then(res => res.data).catch(res => res.data)
}

const ApiVendorDeductionsFilterDropdowns = (data) => {
    return axios.post(`${api}vendor-deductions-filter-dropdowns`, data, { headers: { ...headers, 'x-skip-loader': true }, skipLoader: true })
        .then(res => res.data).catch(res => res.data)
}

const ApiVendorDeductionsGraph = (data) => {
    return axios.post(`${api}vendor-deductions-graph`, data, { headers: { ...headers, 'x-skip-loader': true }, skipLoader: true })
        .then(res => res.data).catch(res => res.data)
}

const ApiVendorDeductionsGrid = (data) => {
    return axios.post(`${api}vendor-deductions-grid`, data, { headers: { ...headers, 'x-skip-loader': true }, skipLoader: true })
        .then(res => res.data).catch(res => res.data)
}

const ApiSyncVendorReturns = (data) => {
    return axios.post(`${api}syncVendorReturns`, data, { headers: { ...headers, 'x-skip-loader': true }, skipLoader: true })
        .then(res => res.data).catch(res => res.data)
}

export {
    ApiVendorReturnsFilterDropdowns,
    ApiVendorReturnsGraph,
    ApiVendorReturnsGrid,
    ApiVendorDeductionsFilterDropdowns,
    ApiVendorDeductionsGraph,
    ApiVendorDeductionsGrid,
    ApiSyncVendorReturns
}
