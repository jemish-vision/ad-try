import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import AmsV2StatusPanel, { overallState, relativeAge } from "./AmsV2StatusPanel";
import { ApiGetAmsV2Status } from "../../../api-wrapper/ApiAdsConfig";

jest.mock("react-dom/test-utils", () => ({ ...jest.requireActual("react-dom/test-utils"), act: require("react").act }));
jest.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (text, vars) => String(text).replace(/\{\{(\w+)\}\}/g, (_, k) => (vars?.[k] ?? `{{${k}}}`)),
  }),
}));
jest.mock("../../../api-wrapper/ApiAdsConfig", () => ({ ApiGetAmsV2Status: jest.fn() }));

const t = (text, vars) => String(text).replace(/\{\{(\w+)\}\}/g, (_, k) => (vars?.[k] ?? `{{${k}}}`));

const status = (overrides = {}) => ({
  enabled: true,
  mode: "shadow",
  accounts: [{ advertiserAccountId: "amzn1.ads-account.g.abc", realm: "EU", v2Allowed: true }],
  subscriptions: [{ advertiserAccountId: "amzn1.ads-account.g.abc", realm: "EU", datasetId: "ads-performance-v1", localState: "ACTIVE" }],
  lastDataAt: new Date(Date.now() - 5 * 60000).toISOString(),
  latestPublishedDate: "2026-12-01",
  sources: [
    { adProduct: "SP", performance: "V1", management: "V1" },
    { adProduct: "SB", performance: "V1", management: "V1" },
    { adProduct: "SD", performance: "V1", management: "V1" },
  ],
  ...overrides,
});

beforeEach(() => ApiGetAmsV2Status.mockReset());

test("shows shadow mode with account, subscription, last data and V1 sources", async () => {
  ApiGetAmsV2Status.mockResolvedValue({ isSuccess: true, data: status() });
  render(<AmsV2StatusPanel show configId="cfg1" profileId={7} />);
  expect(ApiGetAmsV2Status).toHaveBeenCalledWith({ configId: "cfg1", profileId: 7 });
  await waitFor(() => expect(screen.getByTestId("ams-v2-state")).toHaveTextContent("Collecting in shadow mode (reports still use V1)"));
  expect(screen.getByTestId("ams-v2-account")).toHaveTextContent("amzn1.ads-account.g.abc (EU)");
  expect(screen.getByTestId("ams-v2-subscription")).toHaveTextContent("ACTIVE");
  expect(screen.getByTestId("ams-v2-last-data")).toHaveTextContent("5 min ago");
  expect(screen.getByTestId("ams-v2-sources")).toHaveTextContent("SP V1 · SB V1 · SD V1");
});

test("shows live when any ad product reads V2", async () => {
  const data = status({ sources: [{ adProduct: "SP", performance: "V2", management: "V1" }] });
  ApiGetAmsV2Status.mockResolvedValue({ isSuccess: true, data });
  render(<AmsV2StatusPanel show configId="cfg1" profileId={7} />);
  await waitFor(() => expect(screen.getByTestId("ams-v2-state")).toHaveTextContent("Live: some reports come from V2"));
});

test("shows not connected, switched off, and a load failure", async () => {
  ApiGetAmsV2Status.mockResolvedValue({ isSuccess: true, data: status({ subscriptions: [] }) });
  const { unmount } = render(<AmsV2StatusPanel show configId="cfg1" profileId={7} />);
  await waitFor(() => expect(screen.getByTestId("ams-v2-state")).toHaveTextContent("Not connected to V2 yet"));
  expect(screen.getByTestId("ams-v2-subscription")).toHaveTextContent("No V2 subscription");
  unmount();

  ApiGetAmsV2Status.mockResolvedValue({ isSuccess: false, message: "denied" });
  render(<AmsV2StatusPanel show configId="cfg1" profileId={7} />);
  await waitFor(() => expect(screen.getByTestId("ams-v2-state")).toHaveTextContent("V2 status could not be loaded"));
  expect(screen.queryByTestId("ams-v2-account")).toBeNull();
});

test("budget tracking alone on V2 is not shown as reports from V2", async () => {
    const data = status({ sources: [{ adProduct: "SP", performance: "V1", management: "V2" }, { adProduct: "SB", performance: "V1", management: "V1" }] });
    expect(overallState(data)).toBe("budget-v2");
    ApiGetAmsV2Status.mockResolvedValue({ isSuccess: true, data });
    render(<AmsV2StatusPanel show configId="cfg1" profileId={7} />);
    await waitFor(() => expect(screen.getByTestId("ams-v2-state")).toHaveTextContent("Budget tracking from V2 (reports still use V1)"));
    expect(screen.getByTestId("ams-v2-sources")).toHaveTextContent("SP V1 · SB V1");
});

test("does not call the API while the modal is closed", () => {
  render(<AmsV2StatusPanel show={false} configId="cfg1" profileId={7} />);
  expect(ApiGetAmsV2Status).not.toHaveBeenCalled();
});

test("state and age helpers", () => {
  expect(overallState(status({ enabled: false }))).toBe("off");
  expect(overallState(status({ accounts: [{ v2Allowed: false }] }))).toBe("not-connected");
  expect(overallState(null)).toBe("unknown");
  const now = Date.parse("2026-12-01T12:00:00Z");
  expect(relativeAge(null, t, now)).toBe("Never");
  expect(relativeAge("2026-12-01T09:00:00Z", t, now)).toBe("3 h ago");
  expect(relativeAge("2026-11-28T12:00:00Z", t, now)).toBe("3 d ago");
});
