import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { isBelowMarketplaceBid } from "../src/layout/views/recommandation/marketplaceBidFilter.mjs";

const currencyModule = await readFile(new URL("../src/helper/currencyCode/CurrencyCode.js", import.meta.url));
const { getMarketplaceMinBid } = await import(`data:text/javascript;base64,${currencyModule.toString("base64")}`);
const reduceBid = [{ actionName: "DecreaseBid", actionValue: 50, actionValueType: "Percentage" }];

test("the same proposed bid falls below India's floor and stays above the US floor", () => {
    const target = { targetingBid: 1 };
    assert.equal(isBelowMarketplaceBid(target, reduceBid, getMarketplaceMinBid("INR", "IN")), true);
    assert.equal(isBelowMarketplaceBid(target, reduceBid, getMarketplaceMinBid("USD", "US")), false);
});

test("a proposed bid exactly at the floor stays in the default view", () => {
    assert.equal(isBelowMarketplaceBid({ keywordBid: 0.04 }, reduceBid, getMarketplaceMinBid("USD", "US")), false);
    assert.equal(isBelowMarketplaceBid({ keywordBid: 0.02 }, reduceBid, getMarketplaceMinBid("USD", "US")), true);
    assert.equal(isBelowMarketplaceBid({ bid: 4 }, reduceBid, getMarketplaceMinBid("JPY", "JP")), false);
});

test("unsupported marketplace, missing bid, and status-only recommendations retain rows", () => {
    assert.equal(getMarketplaceMinBid("ZZZ", "ZZ", null), null);
    assert.equal(isBelowMarketplaceBid({ bid: 0.01 }, reduceBid, null), false);
    assert.equal(isBelowMarketplaceBid({}, reduceBid, 1), false);
    assert.equal(isBelowMarketplaceBid({ bid: 0.01 }, [{ actionName: "PauseTargeting" }], 1), false);
});
