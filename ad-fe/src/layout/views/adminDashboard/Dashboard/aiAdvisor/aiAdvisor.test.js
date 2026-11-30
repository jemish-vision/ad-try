import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import * as Api from "../../../../../api-wrapper/dashboard/ApiAdAdvisor";
import AiAdvisorSection from "./AiAdvisorSection";
import { msg, makeFormatters, navigationFor } from "./aiAdvisorText";
import sample from "./__fixtures__/advisorSample.json";

jest.mock("react-dom/test-utils", () => ({ ...jest.requireActual("react-dom/test-utils"), act: require("react").act }));
const interp = (s, v) => String(s).replace(/\{\{(\w+)\}\}/g, (_, k) => (v?.[k] ?? `{{${k}}}`));
jest.mock("react-i18next", () => ({ useTranslation: () => ({ t: (s, v) => String(s).replace(/\{\{(\w+)\}\}/g, (_, k) => (v?.[k] ?? `{{${k}}}`)), i18n: { language: "en" } }) }));
jest.mock("i18next", () => ({ t: (s, v) => String(s).replace(/\{\{(\w+)\}\}/g, (_, k) => (v?.[k] ?? `{{${k}}}`)) }));
jest.mock("../../../../../api-wrapper/dashboard/ApiAdAdvisor", () => ({
  ApiAdvisorLatest: jest.fn(),
  ApiAdvisorPreflight: jest.fn(),
  ApiAdvisorGenerate: jest.fn(),
  ApiAdvisorFeedback: jest.fn(),
}));
jest.mock("../../../../../api-wrapper/ApiAiCredits", () => ({ ApiGetAiCreditSummary: jest.fn(() => Promise.resolve({ isSuccess: false })) }));
jest.mock("../../../../../common/helper/toast/Toast", () => ({ __esModule: true, default: { success: jest.fn(), error: jest.fn() } }));

const clone = (o) => JSON.parse(JSON.stringify(o));
const latest = (over = {}) => ({ isSuccess: true, data: { ...clone(sample.latest), demo: false, ...over } });
const preflight = (over = {}) => ({ isSuccess: true, data: { ...clone(sample.preflight), ...over } });
const firstUse = { isSuccess: true, data: { run: null, findings: [], running: null, lastFailure: null, newDataAvailable: false } };
const renderSection = () => render(<MemoryRouter><AiAdvisorSection profileId={99999901} currencyCode="USD" /></MemoryRouter>);
const cards = () => screen.queryAllByTestId("ai-advisor-card");

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.removeItem("isMockUser");
  Api.ApiAdvisorLatest.mockResolvedValue(latest());
  Api.ApiAdvisorPreflight.mockResolvedValue(preflight());
  Api.ApiAdvisorGenerate.mockResolvedValue(latest());
  Api.ApiAdvisorFeedback.mockResolvedValue({ isSuccess: true, data: {} });
});

describe("saved insights (no AI on load)", () => {
  test("loads saved cards only: no preflight, no generation; 3 cards first, View all for the rest", async () => {
    renderSection();
    await waitFor(() => expect(cards()).toHaveLength(3));
    expect(Api.ApiAdvisorLatest).toHaveBeenCalledTimes(1);
    expect(Api.ApiAdvisorLatest).toHaveBeenCalledWith({ profileId: 99999901 });
    expect(Api.ApiAdvisorPreflight).not.toHaveBeenCalled();
    expect(Api.ApiAdvisorGenerate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "View all (6)" }));
    expect(cards()).toHaveLength(6);
    // expanding evidence and toggling lists never generates
    fireEvent.click(within(cards()[0]).getByRole("button", { name: "Details" }));
    expect(Api.ApiAdvisorGenerate).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Refresh AI insights" })).toBeInTheDocument();
  });

  test("compact card: title, where (one line), at most 3 metrics and the next step; the rest only in Details", async () => {
    renderSection();
    await waitFor(() => expect(cards().length).toBeGreaterThan(0));
    const card = cards().find((c) => c.textContent.includes("Move daily budget"));
    expect(within(card).getByTestId("ai-advisor-where")).toHaveTextContent("Donor: Demo | Yoga Mats | Auto $60.00 → $57.00 · Receiver: Demo | Yoga Blocks | Exact $15.00 → $18.00");
    expect(card).toHaveTextContent("Next step:");
    expect(card).toHaveTextContent("Budget moved $3.00");
    expect(card).not.toHaveTextContent("Out-of-budget days"); // 4th metric only in Details
    for (const hidden of ["Based on:", "Why it matters:", "What may improve:"]) expect(within(card).queryByText(hidden)).not.toBeInTheDocument();
    expect(within(card).queryByRole("region", { name: "Where to make this change" })).not.toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: "Details" }));
    expect(within(card).getByText("Why it matters:")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Hide details" })).toBeInTheDocument();
    const kw = cards().find((c) => c.textContent.includes("Add a converting search term"));
    expect(within(kw).getByTestId("ai-advisor-where")).toHaveTextContent('SP › Demo | Yoga Mats | Auto › Auto all › "non slip yoga mat for hot yoga" → Demo | Yoga Mats | Exact › Mats exact');
  });

  test("header shows profile, marketplace, analysis and comparison periods and last analyzed time", async () => {
    renderSection();
    const box = await screen.findByTestId("ai-advisor-meta");
    expect(box).toHaveTextContent("Demo Store (US) · US");
    expect(box).toHaveTextContent(/Analysis period/);
    expect(box).toHaveTextContent(/Last analyzed/);
  });

  test("budget card: donor and receiver separately, current and proposed budgets, total unchanged, all five sections", async () => {
    renderSection();
    await waitFor(() => expect(cards().length).toBeGreaterThan(0));
    const card = cards().find((c) => c.textContent.includes("Move daily budget"));
    fireEvent.click(within(card).getByRole("button", { name: "Details" }));
    const where = within(card).getByRole("region", { name: "Where to make this change" });
    expect(where).toHaveTextContent("Donor: lower this budget");
    expect(where).toHaveTextContent("Receiver: raise this budget");
    expect(where).toHaveTextContent("Demo | Yoga Mats | Auto");
    expect(where).toHaveTextContent("Demo | Yoga Blocks | Exact");
    expect(where).toHaveTextContent("$60.00");
    expect(where).toHaveTextContent("$15.00");
    expect(where).toHaveTextContent("Total configured daily budget: unchanged.");
    for (const label of ["Based on:", "Why it matters:", "What to do next:", "What may improve:"]) expect(within(card).getByText(label)).toBeInTheDocument();
  });

  test("bid card names the keyword, match type, bid source, current and proposed bid", async () => {
    renderSection();
    await waitFor(() => expect(cards().length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "View all (6)" }));
    const card = cards().find((c) => c.textContent.includes("Lower a bid"));
    fireEvent.click(within(card).getByRole("button", { name: "Details" }));
    const where = within(card).getByRole("region", { name: "Where to make this change" });
    for (const text of ["Sponsored Products", "Demo | Yoga Mats | Exact", "Mats exact", "yoga mat thick", "Exact", "Keyword/target bid", "$1.25"]) expect(where).toHaveTextContent(text);
    expect(where).toHaveTextContent(/Proposed bid/);
  });

  test("search-term card: the query, source ad group, matched target; navigation only links (no change)", async () => {
    renderSection();
    await waitFor(() => expect(cards().length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "View all (6)" }));
    const card = cards().find((c) => c.textContent.includes("garden kneeling pad") && c.textContent.includes("negative"));
    fireEvent.click(within(card).getByRole("button", { name: "Details" }));
    const where = within(card).getByRole("region", { name: "Where to make this change" });
    expect(where).toHaveTextContent("garden kneeling pad");
    expect(where).toHaveTextContent("Auto all");
    expect(where).toHaveTextContent("close-match");
    expect(within(card).getByRole("link", { name: "View campaign" })).toHaveAttribute("href", expect.stringMatching(/^\/campaigns\?campaignId=800002&.*type=SP.*view=true/));
    expect(within(card).getByRole("link", { name: "View search terms" })).toHaveAttribute("href", "/search-term");
    expect(within(card).getByRole("link", { name: "View target" })).toHaveAttribute("href", expect.stringMatching(/^\/targeting\/detail\/T-700003\?campaignId=800002/));
  });

  test("evidence: periods, goal and its source, confidence, limitations and the not-a-forecast note", async () => {
    renderSection();
    await waitFor(() => expect(cards().length).toBeGreaterThan(0));
    const card = cards()[0];
    fireEvent.click(within(card).getByRole("button", { name: "Details" }));
    expect(card).toHaveTextContent("Analysis period");
    expect(card).toHaveTextContent("Orders and ACOS counted until (attribution settled)");
    expect(card).toHaveTextContent("30% · profile target");
    expect(card).toHaveTextContent(/High confidence|Medium confidence|Low confidence/);
    expect(card).toHaveTextContent("This is not a forecast: no savings or revenue are guaranteed.");
  });

  test("stale data, partial coverage, last failed refresh and changed values are shown", async () => {
    const d = latest({ newDataAvailable: true, lastFailure: { status: "FAILED", error: { code: "TIMED_OUT" } } }).data;
    d.run.partial = true;
    d.run.partialReasons = ["TARGETS_TRUNCATED"];
    d.findings[0].outdated = true;
    d.findings[0].changes = [{ entity: "CAMPAIGN", field: "budget", saved: 60, current: 75 }];
    Api.ApiAdvisorLatest.mockResolvedValue({ isSuccess: true, data: d });
    renderSection();
    expect(await screen.findByText(/New report data has arrived since this analysis/)).toBeInTheDocument();
    expect(screen.getByText(/only the 5,000 keywords\/targets with the most spend were checked/)).toBeInTheDocument();
    expect(screen.getByText(/The last refresh did not finish \(TIMED_OUT\)/)).toBeInTheDocument();
    expect(screen.getByTestId("ai-advisor-outdated")).toBeInTheDocument();
    fireEvent.click(within(cards()[0]).getByRole("button", { name: "Details" }));
    expect(cards()[0]).toHaveTextContent("budget $60.00 → $75.00");
  });

  test("what was checked: case counts per type, including insufficient data and unsupported", async () => {
    renderSection();
    fireEvent.click(await screen.findByText("What was checked"));
    expect(screen.getByTestId("ai-advisor-coverage")).toHaveTextContent(/Wasted ad spend: \d+ cases checked; \d+ had too little data; \d+ not supported for their ad type\./);
  });
});

describe("states", () => {
  test("first use: explanation and Generate AI insights; nothing runs on its own", async () => {
    Api.ApiAdvisorLatest.mockResolvedValue(firstUse);
    renderSection();
    expect(await screen.findByText("No AI insights yet for this profile")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Generate AI insights" })).toBeEnabled();
    expect(Api.ApiAdvisorGenerate).not.toHaveBeenCalled();
  });

  test("no findings", async () => {
    Api.ApiAdvisorLatest.mockResolvedValue(latest({ findings: [] }));
    renderSection();
    expect(await screen.findByText("No findings that need action")).toBeInTheDocument();
  });

  test("permission error: message, generation disabled", async () => {
    Api.ApiAdvisorLatest.mockResolvedValue({ isSuccess: false, code: "PROFILE_NOT_ALLOWED" });
    renderSection();
    expect(await screen.findByText("You don't have access to AI insights for this profile.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Generate AI insights" })).toBeDisabled();
  });

  test("loading and a generation already running elsewhere", async () => {
    let resolve;
    Api.ApiAdvisorLatest.mockReturnValue(new Promise((r) => { resolve = r; }));
    renderSection();
    expect(screen.getByRole("status", { name: "Loading..." })).toBeInTheDocument();
    resolve({ isSuccess: true, data: { ...firstUse.data, running: { runId: "r1", startedAt: "2026-11-30T09:00:00Z" } } });
    expect(await screen.findByText("Insights are being generated for this profile...")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Generate AI insights" })).toBeDisabled();
  });

  test("demo mode: generation and review buttons are demo-blocked; navigation stays allowed", async () => {
    Api.ApiAdvisorLatest.mockResolvedValue({ isSuccess: true, data: clone(sample.latest) });
    renderSection();
    await waitFor(() => expect(cards().length).toBeGreaterThan(0));
    expect(screen.getByText("Demo data")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh AI insights" })).toHaveAttribute("data-demo-block");
    expect(within(cards()[0]).getByRole("button", { name: "Mark reviewed" })).toHaveAttribute("data-demo-block");
    expect(within(cards()[0]).getByRole("link", { name: "View campaign" })).toHaveAttribute("data-demo-allow");
  });
});

describe("manual generation with usage details first", () => {
  const open = async () => {
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Refresh AI insights" }));
    return screen.findByRole("dialog");
  };

  test("the dialog shows profile, marketplace, periods, billing source and estimate before anything runs", async () => {
    const dialog = await open();
    await waitFor(() => expect(dialog).toHaveTextContent("Demo Store (US)"));
    expect(Api.ApiAdvisorPreflight).toHaveBeenCalledWith({ profileId: 99999901 });
    for (const text of ["Marketplace", "US · USD", "Analysis period", "Compared with", "Billed to your AI credits", "AI provider: Anthropic (Claude)", "Up to 20 credits are held while it runs", "Available now: 2,064.5 credits."]) expect(dialog).toHaveTextContent(text);
    expect(Api.ApiAdvisorGenerate).not.toHaveBeenCalled();
  });

  test("Continue generates once with the signed preflight; new cards replace the old", async () => {
    const fresh = latest().data;
    fresh.findings = fresh.findings.slice(0, 2);
    Api.ApiAdvisorGenerate.mockResolvedValue({ isSuccess: true, data: fresh });
    const dialog = await open();
    await waitFor(() => expect(dialog).toHaveTextContent("Demo Store (US)"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue and generate" }));
    await waitFor(() => expect(Api.ApiAdvisorGenerate).toHaveBeenCalledTimes(1));
    expect(Api.ApiAdvisorGenerate.mock.calls[0][0]).toEqual({ profileId: 99999901, preflightToken: "signed-token", lang: "en" });
    await waitFor(() => expect(cards()).toHaveLength(2));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("Cancel before continuing: nothing is generated", async () => {
    const dialog = await open();
    await waitFor(() => expect(dialog).toHaveTextContent("Demo Store (US)"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(Api.ApiAdvisorGenerate).not.toHaveBeenCalled();
  });

  test("own API key billing and unavailable estimates are stated plainly", async () => {
    Api.ApiAdvisorPreflight.mockResolvedValue(preflight({ billing: { source: "OWN_KEY", provider: "anthropic", model: "claude-haiku-5-5", estimate: { credits: 0, maxInputTokens: 14000, maxOutputTokens: 4000 } } }));
    let dialog = await open();
    await waitFor(() => expect(dialog).toHaveTextContent("Billed to your organization's own API key"));
    expect(dialog).toHaveTextContent("No AI credits are used");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    Api.ApiAdvisorPreflight.mockResolvedValue(preflight({ billing: { source: "AI_CREDITS", provider: "anthropic", estimate: null } }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh AI insights" }));
    dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveTextContent("A usage estimate is not available right now"));
  });

  test("a failed generation shows why and keeps the previous cards", async () => {
    Api.ApiAdvisorGenerate.mockResolvedValue({ isSuccess: false, code: "AI_INVALID_OUTPUT" });
    const dialog = await open();
    await waitFor(() => expect(dialog).toHaveTextContent("Demo Store (US)"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue and generate" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The AI returned an unusable response. Nothing was saved or charged");
    expect(cards().length).toBeGreaterThan(0);
  });

  test("billing changed since the preview: details are reloaded and must be confirmed again", async () => {
    Api.ApiAdvisorGenerate.mockResolvedValueOnce({ isSuccess: false, code: "BILLING_CHANGED" });
    const dialog = await open();
    await waitFor(() => expect(dialog).toHaveTextContent("Demo Store (US)"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue and generate" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("How this request is billed changed");
    expect(Api.ApiAdvisorPreflight).toHaveBeenCalledTimes(2);
    expect(Api.ApiAdvisorGenerate).toHaveBeenCalledTimes(1);
  });

  test("retrying after a failure with an already-used preview reloads the details and asks again", async () => {
    Api.ApiAdvisorGenerate.mockResolvedValueOnce({ isSuccess: false, code: "PREFLIGHT_USED" });
    const dialog = await open();
    await waitFor(() => expect(dialog).toHaveTextContent("Demo Store (US)"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue and generate" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("These details were already used for a generation.");
    expect(Api.ApiAdvisorPreflight).toHaveBeenCalledTimes(2);
  });

  test("Cancel during generation aborts the request and keeps the current insights", async () => {
    let seenSignal;
    Api.ApiAdvisorGenerate.mockImplementation((_d, { signal }) => new Promise((resolve) => { seenSignal = signal; signal.addEventListener("abort", () => resolve({ isSuccess: false, code: "CANCELLED" })); }));
    const dialog = await open();
    await waitFor(() => expect(dialog).toHaveTextContent("Demo Store (US)"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue and generate" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Cancel generation" }));
    expect(seenSignal.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(cards().length).toBe(3);
  });

  test("out of credits and own-key errors use the shared messages", async () => {
    Api.ApiAdvisorGenerate.mockResolvedValue({ isSuccess: false, code: "PERSONAL_KEY_INVALID", provider: "anthropic" });
    const dialog = await open();
    await waitFor(() => expect(dialog).toHaveTextContent("Demo Store (US)"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue and generate" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Anthropic (Claude) rejected your organization's API key");
  });
});

describe("feedback", () => {
  test("dismiss with a reason hides the card (listed under Show dismissed); restore brings it back", async () => {
    renderSection();
    await waitFor(() => expect(cards()).toHaveLength(3));
    const card = cards()[0];
    const title = within(card).getByRole("heading").textContent;
    fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
    fireEvent.change(within(card).getByLabelText("Why are you dismissing it?"), { target: { value: "INTENTIONAL_LAUNCH" } });
    fireEvent.change(within(card).getByLabelText("Note (optional)"), { target: { value: "Launch" } });
    fireEvent.click(within(within(card).getByRole("group", { name: "Dismiss this finding" })).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(Api.ApiAdvisorFeedback).toHaveBeenCalledWith(expect.objectContaining({ profileId: 99999901, runId: sample.latest.run.runId, action: "DISMISSED", reason: "INTENTIONAL_LAUNCH", note: "Launch" })));
    await waitFor(() => expect(screen.queryAllByText(title).length).toBe(0));
    fireEvent.click(screen.getByRole("button", { name: "Show dismissed (1)" }));
    const dismissed = screen.getByRole("article", { name: title });
    expect(dismissed).toHaveTextContent("Dismissed: Intentional launch spending");
    fireEvent.click(within(dismissed).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(Api.ApiAdvisorFeedback).toHaveBeenLastCalledWith(expect.objectContaining({ action: "RESTORE" })));
  });

  test("mark reviewed", async () => {
    renderSection();
    await waitFor(() => expect(cards()).toHaveLength(3));
    fireEvent.click(within(cards()[1]).getByRole("button", { name: "Mark reviewed" }));
    await waitFor(() => expect(within(cards()[1]).getByText("Reviewed")).toBeInTheDocument());
    expect(Api.ApiAdvisorFeedback).toHaveBeenCalledWith(expect.objectContaining({ action: "REVIEWED" }));
  });
});

describe("text helpers", () => {
  test("message params are formatted by name: money, percent, dates, flags, entity labels", () => {
    const fmt = makeFormatters("en", "EUR");
    const t = interp;
    expect(msg(t, { key: "{{spendMoney}} at {{acosPct}} since {{start}}: {{flags}} on a {{entityLabel}}", params: { spendMoney: 12.5, acosPct: 33.3, start: "2026-10-03", flags: ["CPC_UP", "ACOS_UP"], entityLabel: "AUTO_TARGET" } }, fmt))
      .toBe("€12.50 at 33.3% since Oct 03, 2026: CPC up, ACOS up on a automatic target");
    expect(msg(t, { key: "value {{x}}", params: { x: null } }, fmt)).toBe("Value —"); // messages always start with a capital
    expect(fmt.money(undefined)).toBe("—");
  });

  test("navigation never points at write endpoints", () => {
    const links = navigationFor({ adType: "SB", campaignId: "5", campaignName: "C", targetId: "K-9", keywordText: "kw", entity: "KEYWORD" }, { type: "BID_OPTIMIZATION" });
    expect(links.map((l) => l.kind)).toEqual(["VIEW_CAMPAIGN", "VIEW_TARGET"]);
    expect(links[0].to).toMatch(/type=SB/);
    expect(navigationFor({ campaignId: "5" }, { type: "BUDGET_REALLOCATION" }).map((l) => l.kind)).toEqual(["VIEW_CAMPAIGN"]);
  });
});
