/**
 * Read-only probe: does Vendor Central Catalog keyword search return results?
 *
 * It does NOT write to the database and does NOT change any account data.
 * It only reads the vendor credentials and one of the vendor's own ASINs,
 * then makes two GET calls to the Amazon Catalog Items API:
 *   1. get the item, to build a keyword from the title
 *   2. keyword search, to see if rivals come back
 *
 * Usage:
 *   node scripts/check-vendor-keyword-search.js
 *   node scripts/check-vendor-keyword-search.js --profile 123 --config 64b0... --asin B000XXXXXX
 *   node scripts/check-vendor-keyword-search.js --keyword "whey protein isolate"
 */

const path = require("path");
const axios = require("axios");
const mongoose = require("mongoose");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
const { decrypt } = require("../api-server/helper/crypto.helper");

const args = process.argv.slice(2);
const getArg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : null;
};

const cleanTitle = (title, brand) => {
  const brandName = String(brand || "").toLowerCase().trim();
  let out = String(title || "").toLowerCase();
  if (brandName) out = out.split(brandName).join(" ");
  return out.replace(/[|%]/g, "").replace(/\s+/g, " ").trim();
};

const safeDecrypt = (value) => {
  if (!value) return value;
  try {
    return decrypt(value);
  } catch (_) {
    return value;
  }
};

async function getVendorAccessToken(vendorConfig) {
  const clientId = safeDecrypt(vendorConfig.vendorClientId) || process.env.AMAZON_VENDOR_CLIENT_ID || process.env.AMAZON_SP_CLIENT_ID;
  const clientSecret = safeDecrypt(vendorConfig.vendorClientSecret) || process.env.AMAZON_VENDOR_CLIENT_SECRET || process.env.AMAZON_SP_CLIENT_SECRET;
  const refreshToken = safeDecrypt(vendorConfig.vendorRefreshToken);
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Vendor OAuth credentials are incomplete (client id / secret / refresh token).");
  }
  const res = await axios.post(
    "https://api.amazon.com/auth/o2/token",
    new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    }),
    { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 20000 }
  );
  return res.data.access_token;
}

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI is not set in .env");

  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  const profiles = db.collection("profiles");
  const vendorConfigs = db.collection("vendorconfigs");
  const productListings = db.collection("productlistings");
  const marketplaceConfigs = db.collection("marketplaceconfigs");

  const profileIdArg = getArg("profile");
  const configIdArg = getArg("config");
  const asinArg = getArg("asin");
  const keywordArg = getArg("keyword");

  const configFilter = { isActive: true };
  if (profileIdArg) configFilter.profileId = Number(profileIdArg);
  if (configIdArg) configFilter.configId = configIdArg;

  let candidates = await vendorConfigs.find(configFilter).limit(10).toArray();
  if (!candidates.length) throw new Error("No active vendorConfig found. Pass --profile and --config, or connect a Vendor Central account.");

  if (profileIdArg || configIdArg) {
    candidates = candidates.filter((c) =>
      (!profileIdArg || Number(c.profileId) === Number(profileIdArg)) &&
      (!configIdArg || String(c.configId) === String(configIdArg))
    );
  }

  let picked = null;
  for (const cfg of candidates) {
    const profile = await profiles.findOne({ configId: cfg.configId, profileId: Number(cfg.profileId) });
    if (profile) { picked = { cfg, profile }; break; }
  }
  if (!picked) throw new Error("No profile matches the active vendorConfig rows.");

  const { cfg, profile } = picked;
  console.log(`Vendor profile: profileId=${profile.profileId} configId=${profile.configId} marketplace=${profile.marketplaceStringId} vendorId=${cfg.vendorId}`);

  const marketplace = await marketplaceConfigs.findOne({
    $or: [{ marketPlaceId: profile.marketplaceStringId }, { marketplaceStringId: profile.marketplaceStringId }],
  });
  if (!marketplace?.endPoint || !marketplace?.marketPlaceId) throw new Error(`Marketplace config not found for ${profile.marketplaceStringId}`);

  const token = await getVendorAccessToken(cfg);
  console.log("Vendor access token: OK");

  let asin = asinArg;
  if (!asin) {
    const listing = await productListings.findOne({
      $or: [{ configId: String(profile.configId) }, { configId: profile.configId }],
      profileId: { $in: [Number(profile.profileId), String(profile.profileId)] },
    });
    asin = listing?.asin || null;
    console.log(`Listing ASIN from productlistings: ${asin || "none found"}`);
  }

  let keyword = keywordArg;
  if (!keyword && asin) {
    const itemUrl = `${marketplace.endPoint}/catalog/2022-04-01/items/${asin}?marketplaceIds=${marketplace.marketPlaceId}&includedData=summaries,attributes`;
    const itemRes = await axios.get(itemUrl, { headers: { "x-amz-access-token": token }, timeout: 30000 });
    const summary = itemRes.data?.summaries?.[0] || {};
    keyword = cleanTitle(summary.itemName, summary.brand);
    console.log(`Keyword built from ASIN ${asin}: "${keyword}"`);
  }

  if (!keyword) throw new Error("No keyword available. Pass --keyword or --asin.");

  const searchUrl = `${marketplace.endPoint}/catalog/2022-04-01/items?marketplaceIds=${marketplace.marketPlaceId}&includedData=summaries,salesRanks&keywords=${encodeURIComponent(keyword)}&pageSize=20`;
  const searchRes = await axios.get(searchUrl, { headers: { "x-amz-access-token": token }, timeout: 30000 });

  const items = searchRes.data?.items || [];
  console.log(`\nRESULT: status=${searchRes.status} items=${items.length} nextPage=${Boolean(searchRes.data?.pagination?.nextToken)}`);
  items.slice(0, 5).forEach((item, i) => {
    const s = item.summaries?.[0] || {};
    console.log(`  ${i + 1}. ${item.asin} | ${s.brand || "no brand"} | ${s.itemName || "no title"}`);
  });

  if (items.length === 0) {
    console.log("\nVendor keyword search returned NO results. Do not build the cron on this call.");
  } else {
    console.log("\nVendor keyword search WORKS. The vendor competitor cron can use it.");
  }

  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error("PROBE FAILED:", err?.response?.data ? JSON.stringify(err.response.data) : err.message);
  try { await mongoose.disconnect(); } catch (_) { }
  process.exit(1);
});
