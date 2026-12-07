import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import AmsV2StatusPanel, { overallState, relativeAge } from "./AmsV2StatusPanel";
import { ApiConnectAmsV2, ApiGetAmsV2Status } from "../../../api-wrapper/ApiAdsConfig";

jest.mock("react-dom/test-utils", () => ({ ...jest.requireActual("react-dom/test-utils"), act: require("react").act }));
jest.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (text, vars) => String(text).replace(/\{\{(\w+)\}\}/g, (_, k) => (vars?.[k] ?? `{{${k}}}`)),
  }),
}));
jest.mock("../../../api-wrapper/ApiAdsConfig", () => ({
  ApiGetAmsV2Status: jest.fn(),
  ApiConnectAmsV2: jest.fn(),
}));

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

beforeEach(() => {
  ApiGetAmsV2Status.mockReset();
  ApiConnectAmsV2.mockReset();
});

test("shows the active connection with account, subscription, last data and V1 sources", async () => {
  ApiGetAmsV2Status.mockResolvedValue({ isSuccess: true, data: status() });
  render(<AmsV2StatusPanel show configId="cfg1" profileId={7} />);
  expect(ApiGetAmsV2Status).toHaveBeenCalledWith({ configId: "cfg1", profileId: 7 });
  await waitFor(() => expect(screen.getByTestId("ams-v2-state")).toHaveTextContent("V2 connected (reports still use V1)"));
  expect(screen.getByTestId("ams-v2-account")).toHaveTextContent("amzn1.ads-account.g.abc (EU)");
  expect(screen.getByTestId("ams-v2-subscription")).toHaveTextContent("ACTIVE");
  expect(screen.getByTestId("ams-v2-last-data")).toHaveTextContent("5 min ago");
  expect(screen.getByTestId("ams-v2-sources")).toHaveTextContent("SP V1 · SB V1 · SD V1");
  expect(screen.queryByRole("button", { name: "Connect V2" })).toBeNull();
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

test("connects an eligible profile without a saved account mapping and preserves report sources", async () => {
  ApiGetAmsV2Status.mockResolvedValue({ isSuccess: true, data: status({ canConnect: true, accounts: [], subscriptions: [] }) });
  let finishConnect;
  ApiConnectAmsV2.mockReturnValue(new Promise((resolve) => { finishConnect = resolve; }));
  render(<AmsV2StatusPanel show configId="cfg1" profileId="7000000000000007" canUpdateSettings />);

  const connectButton = await screen.findByRole("button", { name: "Connect V2" });
  expect(screen.getByText(/verifies this profile’s Amazon Ads account/)).toBeInTheDocument();
  fireEvent.click(connectButton);
  const connecting = screen.getByRole("button", { name: "Connecting..." });
  expect(connecting).toBeDisabled();
  fireEvent.click(connecting);
  expect(ApiConnectAmsV2).toHaveBeenCalledTimes(1);
  expect(ApiConnectAmsV2).toHaveBeenCalledWith({ configId: "cfg1", profileId: "7000000000000007" });

  await act(async () => finishConnect({ isSuccess: true, data: status({ canConnect: false }) }));
  expect(screen.getByTestId("ams-v2-account")).toHaveTextContent("amzn1.ads-account.g.abc (EU)");
  expect(screen.getByTestId("ams-v2-subscription")).toHaveTextContent("ACTIVE");
  expect(screen.getByTestId("ams-v2-sources")).toHaveTextContent("SP V1 · SB V1 · SD V1");
  expect(screen.queryByRole("button", { name: "Connect V2" })).toBeNull();
});

test("refreshes status after a failed connection and hides retry while confirmation is pending", async () => {
  ApiGetAmsV2Status
    .mockResolvedValueOnce({ isSuccess: true, data: status({ canConnect: true, subscriptions: [] }) })
    .mockResolvedValueOnce({
      isSuccess: true,
      data: status({ canConnect: false, subscriptions: [{ datasetId: "ads-performance-v1", localState: "CREATE_UNKNOWN" }] }),
    });
  ApiConnectAmsV2.mockResolvedValue({ isSuccess: false, message: "Amazon has not confirmed the connection yet." });
  render(<AmsV2StatusPanel show configId="cfg1" profileId={7} canUpdateSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Connect V2" }));

  expect(await screen.findByRole("alert")).toHaveTextContent("Amazon has not confirmed the connection yet.");
  await waitFor(() => expect(screen.getByTestId("ams-v2-state")).toHaveTextContent("V2 connection is awaiting confirmation"));
  expect(ApiGetAmsV2Status).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("button", { name: "Connect V2" })).toBeNull();
});

test("does not display the previous connection result after switching profiles", async () => {
  ApiGetAmsV2Status
    .mockResolvedValueOnce({ isSuccess: true, data: status({ canConnect: true, subscriptions: [] }) })
    .mockResolvedValueOnce({ isSuccess: true, data: status({ canConnect: false, accounts: [], subscriptions: [] }) });
  let finishConnect;
  ApiConnectAmsV2.mockReturnValue(new Promise((resolve) => { finishConnect = resolve; }));
  const { rerender } = render(<AmsV2StatusPanel show configId="cfg1" profileId={7} canUpdateSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Connect V2" }));

  rerender(<AmsV2StatusPanel show configId="cfg1" profileId={8} canUpdateSettings />);
  await waitFor(() => expect(screen.getByTestId("ams-v2-subscription")).toHaveTextContent("No V2 subscription"));
  await act(async () => finishConnect({ isSuccess: true, data: status() }));
  expect(screen.getByTestId("ams-v2-subscription")).toHaveTextContent("No V2 subscription");
  expect(screen.queryByRole("button", { name: "Connect V2" })).toBeNull();
  expect(screen.queryByText(/An administrator needs to approve/)).toBeNull();
});

test("shows the explanation returned by the backend when a profile cannot connect", async () => {
  const reason = "V2 subscriptions are unavailable in this profile’s region.";
  ApiGetAmsV2Status.mockResolvedValue({
    isSuccess: true,
    data: status({ canConnect: false, accounts: [], subscriptions: [], connectUnavailableReason: reason }),
  });
  render(<AmsV2StatusPanel show configId="cfg1" profileId={7} canUpdateSettings />);
  expect(await screen.findByText(reason)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Connect V2" })).toBeNull();
});

test("shows status without a connect action for a user without update permission", async () => {
  ApiGetAmsV2Status.mockResolvedValue({ isSuccess: true, data: status({ canConnect: true, subscriptions: [] }) });
  render(<AmsV2StatusPanel show configId="cfg1" profileId={7} />);
  await waitFor(() => expect(screen.getByTestId("ams-v2-state")).toHaveTextContent("Not connected to V2 yet"));
  expect(screen.queryByRole("button", { name: "Connect V2" })).toBeNull();
});

test("follows automatic activation after connecting and shows live only when report sources switch", async () => {
  jest.useFakeTimers();
  try {
    const waiting = status({ canConnect: false, activation: { state: "WAITING_FOR_DATA" } });
    const activating = status({ canConnect: false, activation: { state: "ACTIVATING" } });
    const active = status({
      canConnect: false,
      activation: { state: "ACTIVE" },
      sources: [{ adProduct: "SP", performance: "V2", management: "V1" }],
    });
    ApiGetAmsV2Status
      .mockResolvedValueOnce({ isSuccess: true, data: status({ canConnect: true, accounts: [], subscriptions: [] }) })
      .mockRejectedValueOnce(new Error("status timeout"))
      .mockResolvedValueOnce({ isSuccess: true, data: activating })
      .mockResolvedValueOnce({ isSuccess: true, data: active });
    ApiConnectAmsV2.mockResolvedValue({ isSuccess: true, data: waiting });
    render(<AmsV2StatusPanel show configId="cfg1" profileId={7} canUpdateSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect V2" }));
    expect(await screen.findByText("Waiting for V2 data")).toBeInTheDocument();
    expect(screen.getByTestId("ams-v2-sources")).toHaveTextContent("SP V1");

    await act(async () => { jest.advanceTimersByTime(30000); });
    expect(screen.getByText("Waiting for V2 data")).toBeInTheDocument();
    await act(async () => { jest.advanceTimersByTime(30000); });
    expect(screen.getByText("Activating V2 reports")).toBeInTheDocument();
    expect(screen.getByTestId("ams-v2-sources")).toHaveTextContent("SP V1");
    await act(async () => { jest.advanceTimersByTime(30000); });
    expect(screen.getByText("Live: some reports come from V2")).toBeInTheDocument();
    expect(screen.getByTestId("ams-v2-sources")).toHaveTextContent("SP V2");
    await act(async () => { jest.advanceTimersByTime(60000); });
    expect(ApiGetAmsV2Status).toHaveBeenCalledTimes(4);
  } finally {
    jest.useRealTimers();
  }
});

test("shows the reason activation is paused and stops refreshing when the modal closes", async () => {
  jest.useFakeTimers();
  try {
    const message = "Validation needs help from your administrator.";
    ApiGetAmsV2Status
      .mockResolvedValueOnce({ isSuccess: true, data: status({ activation: { state: "NEEDS_ATTENTION", message } }) })
      .mockResolvedValueOnce({ isSuccess: true, data: status({ activation: { state: "WAITING_FOR_DATA" } }) });
    const { rerender } = render(<AmsV2StatusPanel show configId="cfg1" profileId={7} />);
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByText("V2 activation needs attention")).toBeInTheDocument();
    await act(async () => { jest.advanceTimersByTime(30000); });
    expect(ApiGetAmsV2Status).toHaveBeenCalledTimes(1);
    rerender(<AmsV2StatusPanel show configId="cfg1" profileId={8} />);
    expect(await screen.findByText("Waiting for V2 data")).toBeInTheDocument();
    rerender(<AmsV2StatusPanel show={false} configId="cfg1" profileId={8} />);
    await act(async () => { jest.advanceTimersByTime(30000); });
    expect(ApiGetAmsV2Status).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});

test("shows Activate V2 Reports when already subscribed and auto-activation is available", async () => {
  ApiGetAmsV2Status.mockResolvedValue({ isSuccess: true, data: status({
    canConnect: true, autoActivationEnabled: true,
    subscriptions: [{ datasetId: "ads-converted-product-v1", localState: "CREATE_PENDING" }, ...status().subscriptions],
  }) });
  render(<AmsV2StatusPanel show configId="cfg1" profileId={7} canUpdateSettings />);
  expect(await screen.findByRole("button", { name: "Activate V2 Reports" })).toBeInTheDocument();
  expect(screen.getByText(/V2 is already subscribed for this profile/)).toBeInTheDocument();
});

test.each([
  ["another dataset", { autoActivationEnabled: true, subscriptions: [{ datasetId: "ads-converted-product-v1", localState: "ACTIVE" }] }],
  ["automatic activation disabled", { autoActivationEnabled: false }],
])("shows Connect V2 when %s cannot activate performance", async (_, overrides) => {
  ApiGetAmsV2Status.mockResolvedValue({ isSuccess: true, data: status({ canConnect: true, ...overrides }) });
  render(<AmsV2StatusPanel show configId="cfg1" profileId={7} canUpdateSettings />);
  expect(await screen.findByRole("button", { name: "Connect V2" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Activate V2 Reports" })).not.toBeInTheDocument();
});

test("state and age helpers", () => {
  expect(overallState(status({ enabled: false }))).toBe("off");
  expect(overallState(status({ accounts: [{ v2Allowed: false }] }))).toBe("not-connected");
  expect(overallState(status({ subscriptions: [{ datasetId: "ads-performance-v1", localState: "CREATE_PENDING" }] }))).toBe("pending");
  expect(overallState(status({ activation: { state: "ACTIVE" } }))).toBe("shadow");
  expect(overallState(null)).toBe("unknown");
  const now = Date.parse("2026-12-01T12:00:00Z");
  expect(relativeAge(null, t, now)).toBe("Never");
  expect(relativeAge("2026-12-01T09:00:00Z", t, now)).toBe("3 h ago");
  expect(relativeAge("2026-11-28T12:00:00Z", t, now)).toBe("3 d ago");
});
