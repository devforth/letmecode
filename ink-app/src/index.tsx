import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Text, measureElement, useApp, useInput, useStdin, useStdout, render, type DOMElement } from "ink";
import { buildHelpText, buildProviderStatsOptions, parseCliOptions } from "./cli-options.js";
import {
  configureCopilotVsCodeLogging,
  createProviders,
  type DailyUsageRow,
  type LimitWindowRow,
  type ModelUsageRow,
  type ProviderStatsOptions,
  type ProviderStats,
  type UsageProviderBase,
  type UsageTotals
} from "./providers/index.js";
import { reportAnonymousUsage, reportedUserIdHashes } from "./reporting.js";
import {
  estimateLimitFullValue,
  resolveMeasuredUsedPercent,
  selectLatestActiveLimitWindows,
  type LimitFullValueEstimate
} from "./providers/limits.js";

type DetailViewId = "limit-windows" | "summary" | "day-to-day-analyses" | "usage-by-model";
type ControlSectionId = "provider" | "view" | "table";

type ProviderLoadState =
  | { provider: UsageProviderBase; status: "loading" }
  | { provider: UsageProviderBase; status: "ready"; stats: ProviderStats }
  | { provider: UsageProviderBase; status: "error"; errorMessage: string };

type ScrollableLine = {
  key: string;
  text: string;
  bold?: boolean;
  color?: string;
  inverse?: boolean;
};

type ScrollableLines = {
  headerLines?: ScrollableLine[];
  bodyLines: ScrollableLine[];
  footerLines?: ScrollableLine[];
};

type CopilotActionId = "vscode";

type MouseClick = { column: number; row: number };

type Rect = { left: number; top: number; width: number; height: number };

const ESC = String.fromCharCode(0x1b);
// Normal mouse tracking (button press/release only) + SGR extended coordinates.
// This makes the controls clickable while leaving Shift+drag native text selection
// available everywhere else, exactly like Midnight Commander.
const ENABLE_MOUSE_TRACKING = `${ESC}[?1000h${ESC}[?1006h`;
const DISABLE_MOUSE_TRACKING = `${ESC}[?1006l${ESC}[?1000l`;
// SGR mouse report: ESC [ < button ; column ; row, ending in M (press) or m (release).
const SGR_MOUSE_SEQUENCE = new RegExp(`${ESC}\\[<(\\d+);(\\d+);(\\d+)([Mm])`, "g");

const DETAIL_VIEWS: Array<{ id: DetailViewId; label: string }> = [
  { id: "limit-windows", label: "Limits" },
  { id: "summary", label: "Summary" },
  { id: "day-to-day-analyses", label: "Daily" },
  { id: "usage-by-model", label: "Models" }
];
const CONTROL_SECTIONS: ControlSectionId[] = ["provider", "view", "table"];

const CODEX_CREDIT_COST_USD = 0.01;
const PROVIDER_RESAMPLE_INTERVAL_MS = 10 * 60_000;
const ACTIVE_LIMIT_WINDOW_COLOR = "#FFA500";

const LIMIT_TABLE_HEADERS = ["Scope", "Plan", "Models", "Window", "Used", "Tokens", "Start", "End", "API eq.", "Full"] as const;
const DAILY_TABLE_HEADERS = ["Day", "Ev", "Input", "Output", "C read", "C write", "API eq."] as const;
const MODEL_TABLE_HEADERS = ["Model", "Input", "Output", "C read", "C write", "API eq."] as const;

type TextTable = {
  headers: string[];
  widths: number[];
};

type TextTableRow = {
  key: string;
  cells: string[];
  color?: string;
};

const COPILOT_ACTIONS: Array<{ id: CopilotActionId; label: string; enabled: boolean }> = [
  { id: "vscode", label: "Start logging VS Code", enabled: true }
];

const ENTER_FULLSCREEN_MODE = "\u001B[?1049h\u001B[2J\u001B[H";
const EXIT_FULLSCREEN_MODE = "\u001B[?1049l";
const SCROLLBAR_TRACK_GLYPH = "│";
const SCROLLBAR_THUMB_GLYPH = "█";

function App(props: {
  statsOptions: ProviderStatsOptions;
  usageReportingEnabled: boolean;
}): React.JSX.Element {
  const { exit } = useApp();
  const viewportHeight = useViewportHeight();
  const { ref: contentPanelRef, height: contentPanelHeight } = useMeasuredElementSize();
  const { getRegionRef, resolveClick } = useClickRegions();
  const providers = React.useState(() => createProviders())[0];
  const [providerStates, setProviderStates] = useState<ProviderLoadState[]>(
    providers.map((provider) => ({ provider, status: "loading" }))
  );
  const [selectedProviderId, setSelectedProviderId] = useState(providers[0]?.id ?? "");
  const [hasUserSelectedProvider, setHasUserSelectedProvider] = useState(false);
  const [selectedDetailViewIndex, setSelectedDetailViewIndex] = useState(0);
  const [selectedControlSectionIndex, setSelectedControlSectionIndex] = useState(0);
  const [selectedLimitRowIndex, setSelectedLimitRowIndex] = useState<number | undefined>();
  const [selectedDayRowIndex, setSelectedDayRowIndex] = useState<number | undefined>();
  const [selectedModelRowIndex, setSelectedModelRowIndex] = useState<number | undefined>();
  const [selectedCopilotActionIndex, setSelectedCopilotActionIndex] = useState(0);
  const [copilotActionMessage, setCopilotActionMessage] = useState<string | undefined>();
  const [reportWarning, setReportWarning] = useState<string | undefined>();

  const sortedProviderStates = React.useMemo(() => sortProviderStatesByUsage(providerStates), [providerStates]);
  const selectedProviderIndex = Math.max(
    0,
    sortedProviderStates.findIndex((state) => state.provider.id === selectedProviderId)
  );
  const selectedProvider = sortedProviderStates[selectedProviderIndex];
  const selectedDetailView = DETAIL_VIEWS[selectedDetailViewIndex];
  const selectedControlSection = CONTROL_SECTIONS[selectedControlSectionIndex];
  const isTableControlSelected = selectedControlSection === "table";
  const limitRows = getLimitRows(selectedProvider);
  const dayRows = getDayRows(selectedProvider);
  const modelRows = getModelRows(selectedProvider);
  const activeLimitRowIndex = clampOptionalSelectionIndex(selectedLimitRowIndex, limitRows.length);
  const activeDayRowIndex = clampOptionalSelectionIndex(selectedDayRowIndex, dayRows.length);
  const activeModelRowIndex = clampOptionalSelectionIndex(selectedModelRowIndex, modelRows.length);
  const selectedLimitRow = isTableControlSelected && activeLimitRowIndex >= 0 ? limitRows[activeLimitRowIndex] : undefined;
  const selectedDayRow = isTableControlSelected && activeDayRowIndex >= 0 ? dayRows[activeDayRowIndex] : undefined;
  const selectedModelRow = isTableControlSelected && activeModelRowIndex >= 0 ? modelRows[activeModelRowIndex] : undefined;
  const warnings = [...(selectedProvider.status === "ready" ? selectedProvider.stats.warnings : []), ...(reportWarning ? [reportWarning] : [])];

  useEffect(() => {
    let cancelled = false;

    const sample = async () => {
      const states = await Promise.all(
        providers.map(async (provider) => {
          const state = await loadProviderState(provider, props.statsOptions);
          if (!cancelled) {
            setProviderStates((current) => current.map((entry) => (entry.provider.id === provider.id ? state : entry)));
          }
          return state;
        })
      );

      if (!cancelled) {
        void reportUsage(readyStats(states), props.usageReportingEnabled).then(
          () => setReportWarning(undefined),
          (error: unknown) => setReportWarning(`Usage report failed: ${error instanceof Error ? error.message : String(error)}`)
        );
      }
    };

    void sample();
    const resampleInterval = setInterval(() => void sample(), PROVIDER_RESAMPLE_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(resampleInterval);
    };
  }, [props.statsOptions, props.usageReportingEnabled, providers]);

  useEffect(() => {
    if (hasUserSelectedProvider || providerStates.some((state) => state.status === "loading")) {
      return;
    }

    const topProvider = sortedProviderStates[0];
    if (providerUsageScore(topProvider) <= 0) {
      return;
    }

    setSelectedProviderId(topProvider.provider.id);
  }, [hasUserSelectedProvider, providerStates, sortedProviderStates]);

  const clearSelectedTableRows = useCallback(() => {
    setSelectedLimitRowIndex(undefined);
    setSelectedDayRowIndex(undefined);
    setSelectedModelRowIndex(undefined);
  }, []);

  useMouseClick((click) => {
    const regionId = resolveClick(click);
    if (!regionId) {
      return;
    }

    if (regionId.startsWith("provider:")) {
      setSelectedProviderId(regionId.slice("provider:".length));
      setHasUserSelectedProvider(true);
      setSelectedControlSectionIndex(CONTROL_SECTIONS.indexOf("provider"));
      clearSelectedTableRows();
      return;
    }

    if (regionId.startsWith("view:")) {
      setSelectedDetailViewIndex(Number(regionId.slice("view:".length)));
      setSelectedControlSectionIndex(CONTROL_SECTIONS.indexOf("view"));
      clearSelectedTableRows();
    }
  });

  const moveSelectedTableRow = useCallback((delta: number): void => {
    if (selectedDetailView.id === "limit-windows") {
      if (limitRows.length === 0) {
        return;
      }

      setSelectedLimitRowIndex(
        clampSelectionIndex(activeLimitRowIndex < 0 ? 0 : activeLimitRowIndex + delta, limitRows.length)
      );
      return;
    }

    if (selectedDetailView.id === "usage-by-model") {
      if (modelRows.length === 0) {
        return;
      }

      setSelectedModelRowIndex(
        clampSelectionIndex(activeModelRowIndex < 0 ? 0 : activeModelRowIndex + delta, modelRows.length)
      );
      return;
    }

    if (selectedDetailView.id === "day-to-day-analyses") {
      if (dayRows.length === 0) {
        return;
      }

      setSelectedDayRowIndex(
        clampSelectionIndex(activeDayRowIndex < 0 ? 0 : activeDayRowIndex + delta, dayRows.length)
      );
    }
  }, [
    activeDayRowIndex,
    activeLimitRowIndex,
    activeModelRowIndex,
    dayRows.length,
    limitRows.length,
    modelRows.length,
    selectedDetailView.id
  ]);

  const canMoveTableRowUp = useCallback((): boolean => {
    if (selectedDetailView.id === "limit-windows") {
      return activeLimitRowIndex > 0;
    }

    if (selectedDetailView.id === "usage-by-model") {
      return activeModelRowIndex > 0;
    }

    if (selectedDetailView.id === "day-to-day-analyses") {
      return activeDayRowIndex > 0;
    }

    return false;
  }, [activeDayRowIndex, activeLimitRowIndex, activeModelRowIndex, selectedDetailView.id]);

  const moveSelectionDown = useCallback(() => {
    if (selectedControlSection === "table") {
      moveSelectedTableRow(1);
      return;
    }

    setSelectedControlSectionIndex((current) => {
      const next = Math.min(current + 1, CONTROL_SECTIONS.length - 1);
      if (CONTROL_SECTIONS[next] === "table") {
        moveSelectedTableRow(1);
      }

      return next;
    });
  }, [moveSelectedTableRow, selectedControlSection]);

  const moveSelectionUp = useCallback(() => {
    if (selectedControlSection === "table" && canMoveTableRowUp()) {
      moveSelectedTableRow(-1);
      return;
    }

    if (selectedControlSection === "table") {
      clearSelectedTableRows();
    }

    setSelectedControlSectionIndex((current) => Math.max(current - 1, 0));
  }, [canMoveTableRowUp, clearSelectedTableRows, moveSelectedTableRow, selectedControlSection]);

  const changeSelectedProvider = useCallback((delta: number) => {
    setSelectedProviderId(
      sortedProviderStates[
        (selectedProviderIndex + delta + sortedProviderStates.length) % sortedProviderStates.length
      ].provider.id
    );
    setHasUserSelectedProvider(true);
  }, [selectedProviderIndex, sortedProviderStates]);

  const changeSelectedDetailView = useCallback((delta: number) => {
    setSelectedDetailViewIndex((current) => (current + delta + DETAIL_VIEWS.length) % DETAIL_VIEWS.length);
  }, []);

  const changeSelectedSectionValue = useCallback((delta: number) => {
    if (selectedControlSection === "provider") {
      changeSelectedProvider(delta);
      return;
    }

    if (selectedControlSection === "view") {
      changeSelectedDetailView(delta);
    }
  }, [changeSelectedDetailView, changeSelectedProvider, selectedControlSection]);

  useInput((input, key) => {
    // Mouse reports arrive as SGR escape sequences and are handled by useMouseClick.
    // Ink strips the leading ESC, leaving e.g. "[<0;10;5M" — never treat that as a key.
    if (input.startsWith("[<")) {
      return;
    }

    if (input === "q" || key.escape) {
      exit();
      return;
    }

    if (selectedProvider.provider.id === "copilot" && input >= "1" && input <= String(COPILOT_ACTIONS.length)) {
      setSelectedCopilotActionIndex(Number(input) - 1);
      return;
    }

    if (selectedProvider.provider.id === "copilot" && key.return) {
      runCopilotAction(setCopilotActionMessage);
      return;
    }

    if (key.tab && !key.shift) {
      changeSelectedProvider(1);
      return;
    }

    if (key.tab && key.shift) {
      changeSelectedProvider(-1);
      return;
    }

    if (input === "]") {
      changeSelectedDetailView(1);
      return;
    }

    if (input === "[") {
      changeSelectedDetailView(-1);
      return;
    }

    if (key.rightArrow) {
      changeSelectedSectionValue(1);
      return;
    }

    if (key.leftArrow) {
      changeSelectedSectionValue(-1);
      return;
    }

    if (key.downArrow) {
      moveSelectionDown();
      return;
    }

    if (key.upArrow) {
      moveSelectionUp();
    }
  });

  return (
    <Box flexDirection="column" paddingX={1} height={viewportHeight} overflow="hidden">
      <Box>
        <Text bold color="cyan">
          LetMeCode Usage Dashboard
        </Text>
        <Text> </Text>
        <Text bold color="white" backgroundColor="green">
          {" beta "}
        </Text>
        <UserIdHashCorner providerStates={sortedProviderStates} />
      </Box>
      <Box>
        <ControlSectionLabel label="Provider" active={selectedControlSection === "provider"} />
        {sortedProviderStates.map((state) => (
          <ProviderOption
            key={state.provider.id}
            label={state.provider.label}
            active={state.provider.id === selectedProvider.provider.id}
            status={state.status}
            regionRef={getRegionRef(`provider:${state.provider.id}`)}
          />
        ))}
      </Box>
      <Box>
        <ControlSectionLabel label="View" active={selectedControlSection === "view"} />
        {DETAIL_VIEWS.map((view, index) => (
          <ViewOption
            key={view.id}
            label={view.label}
            active={index === selectedDetailViewIndex}
            regionRef={getRegionRef(`view:${index}`)}
          />
        ))}
      </Box>

      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        <Box flexGrow={1} overflow="hidden">
          <Box ref={contentPanelRef} flexDirection="column" flexGrow={1} overflow="hidden">
            <ContentPanel
              providerState={selectedProvider}
              viewId={selectedDetailView.id}
              selectedLimitRowKey={selectedLimitRow ? getLimitRowKey(selectedLimitRow) : undefined}
              selectedDayKey={selectedDayRow?.dayKey}
              selectedModelId={selectedModelRow?.modelId}
              availableHeight={contentPanelHeight}
            />
          </Box>
        </Box>
        <SelectionDetailsPanel
          providerState={selectedProvider}
          viewId={selectedDetailView.id}
          selectedLimitRow={selectedLimitRow}
          selectedDayRow={selectedDayRow}
          selectedModelRow={selectedModelRow}
        />
        <CopilotActionsPanel
          providerState={selectedProvider}
          actionMessage={copilotActionMessage}
          selectedActionIndex={selectedCopilotActionIndex}
        />

        {warnings.length > 0 ? (
          <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" overflow="hidden">
            <Text color="yellow">Warnings</Text>
            {warnings.map((warning) => (
              <Text key={warning}>{warning}</Text>
            ))}
          </Box>
        ) : null}
      </Box>
      <Text color="gray">
        ↑/↓ move · ←/→ selected · Tab provider · [/] view · q quit
      </Text>
    </Box>
  );
}

function CopilotActionsPanel(props: {
  providerState: ProviderLoadState;
  actionMessage?: string;
  selectedActionIndex?: number;
}): React.JSX.Element | null {
  if (props.providerState.provider.id !== "copilot") {
    return null;
  }

  const hasNoUsage = props.providerState.status === "ready" && props.providerState.stats.summary.tokenEvents === 0;
  const accentColor = hasNoUsage ? "red" : "cyan";

  return (
    <Box borderStyle="round" borderColor={accentColor} paddingX={1} flexDirection="column">
      <Text color={accentColor}>Copilot setup</Text>
      <Box>
        {COPILOT_ACTIONS.map((action, index) => (
          <Box key={action.id} marginRight={1}>
            <Text
              inverse={index === (props.selectedActionIndex ?? 0)}
              bold={hasNoUsage && action.id === "vscode"}
              color={action.enabled ? (hasNoUsage && action.id === "vscode" ? accentColor : undefined) : "gray"}
            >
              {`${index + 1} ${action.label}`}
            </Text>
          </Box>
        ))}
      </Box>
      <Text color={hasNoUsage ? accentColor : "gray"}>Press 1 to select an action, enter to run selected.</Text>
      {props.actionMessage ? <Text>{props.actionMessage}</Text> : null}
    </Box>
  );
}

function runCopilotAction(setCopilotActionMessage: React.Dispatch<React.SetStateAction<string | undefined>>): void {
  setCopilotActionMessage("Updating VS Code settings...");
  void configureCopilotVsCodeLogging()
    .then((result) => {
      setCopilotActionMessage(formatCopilotLoggingResult(result));
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      setCopilotActionMessage(`Failed to update VS Code settings: ${message}`);
    });
}

function formatCopilotLoggingResult(result: Awaited<ReturnType<typeof configureCopilotVsCodeLogging>>): string {
  const status = result.changed ? "VS Code logging enabled" : "VS Code logging already enabled";
  return [
    `${status}: ${result.outfile}`,
    `Settings written to: ${result.settingsPath}`,
    'Open "Preferences: Open User Settings (JSON)" in VS Code and verify that this is the active file.',
    "Expected settings:",
    '"github.copilot.chat.otel.enabled": true',
    '"github.copilot.chat.otel.exporterType": "file"',
    '"github.copilot.chat.otel.captureContent": false',
    `"github.copilot.chat.otel.outfile": "${result.outfile}"`
  ].join("\n");
}

function ProviderOption(props: {
  label: string;
  active: boolean;
  status: ProviderLoadState["status"];
  regionRef?: (node: DOMElement | null) => void;
}): React.JSX.Element {
  const statusColor = props.status === "error" ? "red" : props.status === "loading" ? "yellow" : "green";
  const optionLabel = props.active ? `[${props.label}]` : ` ${props.label} `;
  return (
    <Box marginRight={2} ref={props.regionRef}>
      <Text color={statusColor} bold={props.active}>
        {optionLabel}
      </Text>
    </Box>
  );
}

function ControlSectionLabel(props: {
  label: string;
  active: boolean;
}): React.JSX.Element {
  return (
    <Text color={props.active ? "cyan" : "gray"} bold={props.active}>
      {props.active ? "› " : "  "}
      {pad(props.label, 10)}
    </Text>
  );
}

function ViewOption(props: {
  label: string;
  active: boolean;
  regionRef?: (node: DOMElement | null) => void;
}): React.JSX.Element {
  const optionLabel = props.active ? `[${props.label}]` : ` ${props.label} `;

  return (
    <Box marginRight={2} ref={props.regionRef}>
      <Text wrap="truncate-end" bold={props.active}>
        {optionLabel}
      </Text>
    </Box>
  );
}

function UserIdHashCorner(props: { providerStates: ProviderLoadState[] }): React.JSX.Element {
  const hashTails = readyStats(props.providerStates).flatMap((stats) =>
    reportedUserIdHashes(stats).map((hash) => `${stats.providerId} …${hash.slice(-5)}`)
  );

  return (
    <Box flexGrow={1} flexBasis={0} justifyContent="flex-end">
      <Text color="gray" wrap="truncate-end">
        {hashTails.join(" · ")}
      </Text>
    </Box>
  );
}

function SummaryPanel(props: { stats: ProviderStats }): React.JSX.Element {
  const { summary } = props.stats;
  const totals = summary.totals;
  const period = resolveSummaryPeriod(props.stats.dayUsage);
  const cacheRatio = resolveCacheRatio(totals);
  const averageTokensPerEvent =
    totals.eventCount > 0 ? totals.totalTokens / totals.eventCount : 0;
  const costPerEvent =
    totals.eventCount > 0
      ? (totals.estimatedCredits * CODEX_CREDIT_COST_USD) / totals.eventCount
      : 0;

  return (
    <Box borderStyle="round" paddingX={1} flexDirection="column">
      <Text color="cyan">Summary</Text>
      <Box>
        <Box flexDirection="column" width={45}>
          <DetailRow label="Plan" value={summary.distinctPlanTypes.join(", ") || "none"} />
          <DetailRow label="Models" value={summary.distinctModels.join(", ") || "none"} />
          <DetailRow label="Period" value={period} />
          <Text> </Text>
          <Text color="cyan">Usage</Text>
          <DetailRow label="Events" value={formatInteger(totals.eventCount)} />
          <DetailRow label="Input" value={formatOverviewTokenCount(totals.inputTokens)} />
          <DetailRow label="Output" value={formatOverviewTokenCount(totals.outputTokens)} />
          <DetailRow label="Cache read" value={formatCacheOverviewTokenCount(totals.cacheReadStatus, totals.cacheReadInputTokens)} />
          <DetailRow label="Reasoning" value={formatOverviewTokenCount(totals.reasoningOutputTokens)} />
          <DetailRow label="Total" value={formatOverviewTokenCount(totals.totalTokens)} />
          <DetailRow label="API equiv." value={formatUsageUsd(totals)} />
        </Box>
        <Box flexDirection="column">
          <Text color="cyan">Efficiency</Text>
          <DetailRow label="Cache ratio" value={formatPercent(cacheRatio)} />
          {(() => {
            const { label, value } = formatInputOutputRatio(totals, props.stats.providerId);
            return <DetailRow label={label} value={value} padLength={Math.max(14, label.length + 1)} noSlice />
          })()}
          <DetailRow label="Avg/event" value={`${formatOverviewTokenCount(averageTokensPerEvent)} tokens`} />
          <DetailRow label="API eq/event" value={formatUnitUsd(costPerEvent)} />
          <Text> </Text>
          <Text color="cyan">Data source</Text>
          <DetailRow label="Files" value={formatInteger(summary.filesScanned)} />
          <DetailRow label="Lines" value={formatInteger(summary.linesRead)} />
          <DetailRow label="Path" value={summary.rootPath} />
        </Box>
      </Box>
    </Box>
  );
}

function ContentPanel(props: {
  providerState: ProviderLoadState;
  viewId: DetailViewId;
  selectedLimitRowKey?: string;
  selectedDayKey?: string;
  selectedModelId?: string;
  availableHeight: number;
}): React.JSX.Element {
  if (props.providerState.status === "loading") {
    return <Text color="yellow">Loading {props.providerState.provider.label} stats...</Text>;
  }

  if (props.providerState.status === "error") {
    return <Text color="red">Provider error: {props.providerState.errorMessage}</Text>;
  }

  if (props.viewId === "limit-windows") {
    return (
      <LimitWindowsPanel
        stats={props.providerState.stats}
        selectedRowKey={props.selectedLimitRowKey}
        availableHeight={props.availableHeight}
      />
    );
  }

  if (props.viewId === "summary") {
    return <SummaryPanel stats={props.providerState.stats} />;
  }

  if (props.viewId === "day-to-day-analyses") {
    return (
      <DayToDayPanel
        stats={props.providerState.stats}
        selectedDayKey={props.selectedDayKey}
        availableHeight={props.availableHeight}
      />
    );
  }

  return (
    <UsageByModelPanel
      stats={props.providerState.stats}
      selectedModelId={props.selectedModelId}
      availableHeight={props.availableHeight}
    />
  );
}

function LimitWindowsPanel(props: {
  stats: ProviderStats;
  selectedRowKey?: string;
  availableHeight: number;
}): React.JSX.Element {
  const tableLines = buildLimitWindowTableLines(props.stats, props.selectedRowKey);

  return (
    <ScrollableLineViewport
      {...tableLines}
      selectedBodyLineKey={props.selectedRowKey ? `limit-row:${props.selectedRowKey}` : undefined}
      availableHeight={props.availableHeight}
    />
  );
}

function UsageByModelPanel(props: {
  stats: ProviderStats;
  selectedModelId?: string;
  availableHeight: number;
}): React.JSX.Element {
  if (props.stats.modelUsage.length === 0) {
    return <Text color="gray">No model usage found.</Text>;
  }

  const totals = props.stats.summary.totals;
  const tableLines = buildModelUsageTableLines(
    props.stats.modelUsage,
    totals,
    props.selectedModelId
  );
  return (
    <ScrollableLineViewport
      {...tableLines}
      selectedBodyLineKey={props.selectedModelId ? `model-row:${props.selectedModelId}` : undefined}
      availableHeight={props.availableHeight}
    />
  );
}

function DayToDayPanel(props: {
  stats: ProviderStats;
  selectedDayKey?: string;
  availableHeight: number;
}): React.JSX.Element {
  if (props.stats.dayUsage.length === 0) {
    return <Text color="gray">No day-by-day usage found.</Text>;
  }

  const tableLines = buildDailyUsageTableLines(props.stats.dayUsage, props.selectedDayKey);
  return (
    <ScrollableLineViewport
      {...tableLines}
      selectedBodyLineKey={props.selectedDayKey ? `day-row:${props.selectedDayKey}` : undefined}
      availableHeight={props.availableHeight}
    />
  );
}

function ScrollableLineViewport(props: {
  headerLines?: ScrollableLine[];
  bodyLines: ScrollableLine[];
  footerLines?: ScrollableLine[];
  selectedBodyLineKey?: string;
  availableHeight: number;
}): React.JSX.Element {
  const headerLines = props.headerLines ?? [];
  const footerLines = props.footerLines ?? [];
  const layout = resolveScrollableViewportLayout(
    props.availableHeight,
    headerLines.length,
    props.bodyLines.length,
    footerLines.length
  );
  const selectedBodyLineIndex = props.selectedBodyLineKey
    ? props.bodyLines.findIndex((line) => line.key === props.selectedBodyLineKey)
    : -1;
  const scrollOffset = useAutoScrollOffset(selectedBodyLineIndex, props.bodyLines.length, layout.bodyVisibleCount);
  const visibleHeaderLines = headerLines.slice(0, layout.headerVisibleCount);
  const visibleBodyLines = props.bodyLines.slice(scrollOffset, scrollOffset + layout.bodyVisibleCount);
  const visibleFooterLines = footerLines.slice(
    Math.max(0, footerLines.length - layout.footerVisibleCount)
  );
  const bodyScrollbarLines = buildScrollbarLines(layout.bodyVisibleCount, props.bodyLines.length, scrollOffset);
  const showScrollbar = bodyScrollbarLines.length > 0;

  return (
    <Box flexDirection="row" overflow="hidden">
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {visibleHeaderLines.map((line) => (
          <ScrollableViewportLine key={line.key} line={line} />
        ))}
        {visibleBodyLines.map((line) => (
          <ScrollableViewportLine key={line.key} line={line} />
        ))}
        {visibleFooterLines.map((line) => (
          <ScrollableViewportLine key={line.key} line={line} />
        ))}
      </Box>
      {showScrollbar ? (
        <Box flexDirection="column" marginLeft={1}>
          {visibleHeaderLines.map((line) => (
            <Text key={`${line.key}-scrollbar`} color="gray">
              {" "}
            </Text>
          ))}
          {bodyScrollbarLines.map((line, index) => (
            <Text key={`scrollbar-${index}`} color={line === "#" ? "cyan" : "gray"}>
              {line}
            </Text>
          ))}
          {visibleFooterLines.map((line) => (
            <Text key={`${line.key}-scrollbar`} color="gray">
              {" "}
            </Text>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}

function ScrollableViewportLine(props: { line: ScrollableLine }): React.JSX.Element {
  return (
    <Text bold={props.line.bold} color={props.line.color} inverse={props.line.inverse} wrap="truncate-end">
      {props.line.text}
    </Text>
  );
}

function createTextTable(
  headers: readonly string[],
  rows: string[][]
): TextTable {
  return {
    headers: [...headers],
    widths: headers.map((header, index) =>
      Math.max(
        header.length,
        ...rows.map((row) => (row[index] ?? "").length)
      )
    )
  };
}

function buildTableBorder(
  table: TextTable,
  left: string,
  middle: string,
  right: string
): string {
  return `${left}${table.widths.map((width) => "─".repeat(width + 2)).join(middle)}${right}`;
}

function buildTableRow(
  table: TextTable,
  cells: string[]
): string {
  return `│${table.widths.map((width, index) => ` ${pad(cells[index] ?? "", width)} `).join("│")}│`;
}

function buildTextTableLines(options: {
  lineKeyPrefix: string;
  headers: readonly string[];
  rows: TextTableRow[];
  selectedRowKey?: string;
  separatorAfterRowKeys?: Set<string>;
  totalRow?: TextTableRow;
}): ScrollableLines {
  if (options.rows.length === 0 && !options.totalRow) {
    return {
      bodyLines: [
        { key: `${options.lineKeyPrefix}-empty`, text: "No rows found.", color: "gray" }
      ]
    };
  }

  const tableRows = options.totalRow
    ? [...options.rows, options.totalRow]
    : options.rows;
  const table = createTextTable(
    options.headers,
    tableRows.map((row) => row.cells)
  );
  const headerLines: ScrollableLine[] = [
    {
      key: `${options.lineKeyPrefix}-top-border`,
      text: buildTableBorder(table, "┌", "┬", "┐"),
      color: "gray"
    },
    {
      key: `${options.lineKeyPrefix}-header`,
      text: buildTableRow(table, table.headers),
      color: "gray"
    },
    {
      key: `${options.lineKeyPrefix}-header-border`,
      text: buildTableBorder(table, "├", "┼", "┤"),
      color: "gray"
    }
  ];
  const bodyLines = options.rows.flatMap<ScrollableLine>((row) => {
    const isSelected = options.selectedRowKey === row.key;
    const lines: ScrollableLine[] = [{
      key: row.key,
      text: buildTableRow(table, row.cells),
      inverse: isSelected,
      color: isSelected ? "cyan" : row.color
    }];

    if (options.separatorAfterRowKeys?.has(row.key)) {
      lines.push({
        key: `${row.key}-separator`,
        text: buildTableBorder(table, "├", "┼", "┤"),
        color: "gray"
      });
    }

    return lines;
  });
  const footerLines: ScrollableLine[] = [];
  if (options.totalRow) {
    footerLines.push(
      {
        key: `${options.lineKeyPrefix}-total-border`,
        text: buildTableBorder(table, "├", "┼", "┤"),
        color: "gray"
      },
      {
        key: options.totalRow.key,
        text: buildTableRow(table, options.totalRow.cells),
        color: "cyan"
      }
    );
  }

  footerLines.push({
    key: `${options.lineKeyPrefix}-bottom-border`,
    text: buildTableBorder(table, "└", "┴", "┘"),
    color: "gray"
  });

  return {
    headerLines,
    bodyLines,
    footerLines
  };
}

function buildLimitWindowTableLines(
  stats: ProviderStats,
  selectedRowKey?: string
): ScrollableLines {
  const allWindows = [...stats.primaryLimitWindows, ...stats.secondaryLimitWindows];
  const activeWindows = selectLatestActiveLimitWindows(allWindows);
  const primaryRows = stats.primaryLimitWindows.map((window) => buildLimitWindowTableRow(window, activeWindows.has(window)));
  const secondaryRows = stats.secondaryLimitWindows.map((window) => buildLimitWindowTableRow(window, activeWindows.has(window)));
  const separatorAfterRowKeys =
    primaryRows.length > 0 && secondaryRows.length > 0
      ? new Set([primaryRows[primaryRows.length - 1].key])
      : undefined;

  return buildTextTableLines({
    lineKeyPrefix: "limits",
    headers: LIMIT_TABLE_HEADERS,
    rows: [...primaryRows, ...secondaryRows],
    selectedRowKey: selectedRowKey ? `limit-row:${selectedRowKey}` : undefined,
    separatorAfterRowKeys
  });
}

function buildLimitWindowTableRow(window: LimitWindowRow, isActive: boolean): TextTableRow {
  return {
    key: `limit-row:${getLimitRowKey(window)}`,
    color: isActive ? ACTIVE_LIMIT_WINDOW_COLOR : undefined,
    cells: [
      window.scope,
      window.planType,
      formatLimitWindowModels(window),
      formatCompactWindowMinutes(window.windowMinutes),
      formatUsedPercentRange(window.minUsedPercent, window.maxUsedPercent),
      formatCompactTokenCount(window.totals.totalTokens),
      formatCompactLocalDateTime(window.startTimeUtcIso),
      formatCompactLocalDateTime(window.endTimeUtcIso),
      // Status-aware: shows "-" when the API-equivalent cost is unknown rather
      // than a misleading $0.00.
      formatUsageUsd(window.totals),
      // Extrapolated full value of the limit, rounded to a single figure here;
      // the details panel shows the unrounded ±1% range.
      formatLimitFullValueCompact(window)
    ]
  };
}

function buildDailyUsageTableLines(
  rows: DailyUsageRow[],
  selectedDayKey?: string
): ScrollableLines {
  return buildTextTableLines({
    lineKeyPrefix: "daily",
    headers: DAILY_TABLE_HEADERS,
    rows: rows.map<TextTableRow>((row) => ({
      key: `day-row:${row.dayKey}`,
      cells: [
        formatUtcDay(row.dayKey),
        formatCompactTokenCount(row.totals.eventCount),
        formatCompactTokenCount(row.totals.inputTokens),
        formatCompactTokenCount(row.totals.outputTokens),
        formatCompactCacheTokens(row.totals.cacheReadStatus, row.totals.cacheReadInputTokens),
        formatCompactCacheTokens(row.totals.cacheWriteStatus, row.totals.cacheWriteInputTokens),
        formatUsageUsd(row.totals)
      ]
    })),
    selectedRowKey: selectedDayKey ? `day-row:${selectedDayKey}` : undefined
  });
}

function buildModelUsageTableLines(
  rows: ModelUsageRow[],
  totals: UsageTotals,
  selectedModelId?: string
): ScrollableLines {
  return buildTextTableLines({
    lineKeyPrefix: "model",
    headers: MODEL_TABLE_HEADERS,
    rows: rows.map<TextTableRow>((row) => ({
      key: `model-row:${row.modelId}`,
      cells: formatModelUsageTableCells(row.modelId, row.totals)
    })),
    selectedRowKey: selectedModelId ? `model-row:${selectedModelId}` : undefined,
    totalRow: {
      key: "model-total",
      cells: formatModelUsageTableCells("TOTAL", totals)
    }
  });
}

function SelectionDetailsPanel(props: {
  providerState: ProviderLoadState;
  viewId: DetailViewId;
  selectedLimitRow?: LimitWindowRow;
  selectedDayRow?: DailyUsageRow;
  selectedModelRow?: ModelUsageRow;
}): React.JSX.Element | null {
  if (props.providerState.status !== "ready") {
    return null;
  }

  if (props.viewId === "limit-windows" && props.selectedLimitRow) {
    const row = props.selectedLimitRow;
    return (
      <DetailsPanelFrame>
        <Box>
          <Box flexDirection="column" width={25}>
            <DetailRow label="Plan" value={row.planType} />
            <DetailRow label="Models" value={formatLimitWindowModels(row)} />
            <DetailRow label="Window" value={formatCompactWindowMinutes(row.windowMinutes)} />
            <DetailRow label="Usage" value={formatUsedPercentRange(row.minUsedPercent, row.maxUsedPercent)} />
            <DetailRow label="Measured" value={formatMeasuredUsedPercent(row)} />
            <DetailRow label="Events" value={formatInteger(row.eventCount)} />
          </Box>
          <Box flexDirection="column">
            <DetailRow
              label="Period"
              value={`${formatCompactLocalDateTime(row.startTimeUtcIso)} → ${formatCompactLocalDateTime(row.endTimeUtcIso)}`}
            />
            {row.pairedUsageStartUtcIso ? (
              <DetailRow
                label="Paired from"
                value={formatCompactLocalDateTime(row.pairedUsageStartUtcIso)}
                note="previous sample"
              />
            ) : null}
            <DetailRow label="Input" value={formatInteger(row.totals.inputTokens)} />
            <DetailRow label="Cache read" value={formatCacheTokens(row.totals.cacheReadStatus, row.totals.cacheReadInputTokens)} />
            <DetailRow label="Cache write" value={formatCacheTokens(row.totals.cacheWriteStatus, row.totals.cacheWriteInputTokens)} />
            <DetailRow label="Output" value={formatInteger(row.totals.outputTokens)} />
            <DetailRow label="Total" value={formatInteger(row.totals.totalTokens)} />
          </Box>
        </Box>
        <DetailRow label="API eq." value={formatUsageUsd(row.totals)} note="API equivalent cost" />
        <DetailRow
          label="Full value"
          value={formatLimitFullValueRange(row)}
          note="API equivalent cost extrapolated from the paired token/usage interval"
        />
      </DetailsPanelFrame>
    );
  }

  if (props.viewId === "day-to-day-analyses" && props.selectedDayRow) {
    const row = props.selectedDayRow;
    return (
      <DetailsPanelFrame>
        <Text>
          day: {formatUtcDay(row.dayKey)}  events: {formatInteger(row.totals.eventCount)}  models: {formatInteger(row.distinctModels.length)}  plans: {formatInteger(row.distinctPlanTypes.length)}
        </Text>
        <Text>range: {formatEventRange(row.firstEventUtcIso, row.lastEventUtcIso)}</Text>
        <Text>models: {row.distinctModels.join(", ") || "none"}</Text>
        <Text>plans: {row.distinctPlanTypes.join(", ") || "none"}</Text>
        <UsageTotalsDetails totals={row.totals} />
      </DetailsPanelFrame>
    );
  }

  if (props.viewId === "usage-by-model" && props.selectedModelRow) {
    return (
      <DetailsPanelFrame>
        <Text>
          model: {props.selectedModelRow.modelId}  events: {formatInteger(props.selectedModelRow.totals.eventCount)}
        </Text>
        <UsageTotalsDetails totals={props.selectedModelRow.totals} modelId={props.selectedModelRow.modelId} />
      </DetailsPanelFrame>
    );
  }

  return null;
}

function DetailsPanelFrame(props: { children: React.ReactNode }): React.JSX.Element {
  return (
    <Box borderStyle="round" paddingX={1} flexDirection="column">
      <Text color="cyan">Details</Text>
      {props.children}
    </Box>
  );
}

function DetailRow(props: {
  label: string;
  value: string;
  padLength?: number;
  noSlice?: boolean;
  note?: string;
}): React.JSX.Element {
  const labelText = props.noSlice
    ? props.label.padEnd(props.padLength ?? 14)
    : pad(props.label, props.padLength ?? 14);
  return (
    <Text>
      {labelText}
      {props.value}
      {props.note ? <Text color="gray">{`   ${props.note}`}</Text> : null}
    </Text>
  );
}

function UsageTotalsDetails(props: { totals: UsageTotals; modelId?: string }): React.JSX.Element {
  const { totals } = props;
  return (
    <Box flexDirection="column">
      <UsageBreakdownLines totals={totals} />
      <Text>Burned tokens for: {formatUsageUsd(totals, props.modelId)}</Text>
      <Text>IpO: {formatInputPerOutput(totals)}</Text>
    </Box>
  );
}

function formatInteger(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function formatOverviewTokenCount(value: number): string {
  const roundedValue = Math.round(value);
  if (roundedValue >= 1_000_000_000) {
    return `${formatFixedCompactNumber(roundedValue / 1_000_000_000)}B`;
  }
  if (roundedValue >= 1_000_000) {
    return `${formatFixedCompactNumber(roundedValue / 1_000_000)}M`;
  }
  if (roundedValue >= 1_000) {
    return `${formatFixedCompactNumber(roundedValue / 1_000)}K`;
  }

  return formatInteger(roundedValue);
}

type CacheFieldStatus = UsageTotals["cacheReadStatus"];

function formatCacheOverviewTokenCount(status: CacheFieldStatus, value: number): string {
  return status === "unavailable" ? "-" : formatOverviewTokenCount(value);
}

function formatFixedCompactNumber(value: number): string {
  return value.toLocaleString("en-US", {
    maximumFractionDigits: value < 10 ? 2 : 1,
    minimumFractionDigits: 0
  });
}

function formatCompactTokenCount(value: number): string {
  const roundedValue = Math.round(value);
  if (roundedValue < 1_000) {
    return formatInteger(roundedValue);
  }

  if (roundedValue < 100_000) {
    return `${formatCompactNumber(roundedValue / 1_000)}K`;
  }

  if (roundedValue < 1_000_000) {
    return `${formatInteger(Math.round(roundedValue / 1_000))}K`;
  }

  return `${formatCompactNumber(roundedValue / 1_000_000)}M`;
}

function formatCompactNumber(value: number): string {
  const maximumFractionDigits = value < 10 ? 2 : value < 100 ? 1 : 0;
  return value.toLocaleString("en-US", {
    maximumFractionDigits,
    minimumFractionDigits: 0
  });
}

function formatUsageUsd(totals: UsageTotals, modelId?: string): string {
  if (isInternalUsageModel(modelId)) {
    return "N/A";
  }

  return totals.estimatedCreditsStatus === "unavailable"
    ? "-"
    : formatUsd(totals.estimatedCredits * CODEX_CREDIT_COST_USD);
}

function isInternalUsageModel(modelId?: string): boolean {
  return modelId === "<synthetic>";
}

function formatUsd(value: number): string {
  const roundedUpValue = value > 0 ? Math.ceil(value * 100) / 100 : value;

  return roundedUpValue.toLocaleString("en-US", {
    currency: "USD",
    style: "currency",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function formatUsdWhole(value: number): string {
  return Math.round(value).toLocaleString("en-US", {
    currency: "USD",
    style: "currency",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0
  });
}

// Extrapolate the limit's full USD value from the observed API-equivalent cost
// and how much of the limit it represents. The percentage must cover the same
// paired interval as the token totals; returns "-" when either value is unknown.
function limitFullValueUsd(totals: UsageTotals, usedPercent: number | null): LimitFullValueEstimate | null {
  if (totals.estimatedCreditsStatus === "unavailable" || usedPercent === null) {
    return null;
  }

  const usedUsd = totals.estimatedCredits * CODEX_CREDIT_COST_USD;
  return estimateLimitFullValue(usedUsd, usedPercent);
}

function formatLimitFullValueCompact(window: LimitWindowRow): string {
  const estimate = limitFullValueUsd(window.totals, resolveMeasuredUsedPercent(window));
  if (!estimate) {
    return "-";
  }

  return formatUsdWhole(estimate.point);
}

function formatLimitFullValueRange(window: LimitWindowRow): string {
  const estimate = limitFullValueUsd(window.totals, resolveMeasuredUsedPercent(window));
  if (!estimate) {
    return "-";
  }

  const low = formatUsd(estimate.low);
  return Number.isFinite(estimate.high) ? `${low} – ${formatUsd(estimate.high)}` : `≥ ${low}`;
}

function formatUnitUsd(value: number): string {
  if (!Number.isFinite(value)) {
    return "-";
  }

  return value.toLocaleString("en-US", {
    currency: "USD",
    style: "currency",
    minimumFractionDigits: value < 0.01 && value > 0 ? 4 : 3,
    maximumFractionDigits: value < 0.01 && value > 0 ? 4 : 3
  });
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) {
    return "-";
  }

  return `${value.toLocaleString("en-US", {
    maximumFractionDigits: 1,
    minimumFractionDigits: 0
  })}%`;
}

function resolveCacheRatio(totals: UsageTotals): number {
  if (totals.cacheReadStatus === "unavailable") {
    return NaN;
  }

  const inputPool =
    totals.inputTokens +
    totals.cacheReadInputTokens +
    totals.cacheWriteInputTokens;

  return inputPool > 0
    ? (totals.cacheReadInputTokens / inputPool) * 100
    : 0;
}

function formatInputOutputRatio(totals: UsageTotals, providerId?: string): { label: string; value: string } {
  if (totals.outputTokens <= 0) {
    return {
      label: providerId === "claude" ? "Input/Write/Read/W5m/W1h/Output" : "Input/ReadCache/Output",
      value: "-"
    };
  }

  const fmt = (val: number) => {
    const ratio = val / totals.outputTokens;
    return ratio.toLocaleString("en-US", {
      maximumFractionDigits: 1,
      minimumFractionDigits: 0
    });
  };

  if (providerId === "claude") {
    return {
      label: "Input/Write/Read/W5m/W1h/Output",
      value: `${fmt(totals.inputTokens)} : ${fmt(totals.cacheWriteInputTokens)} : ${fmt(totals.cacheReadInputTokens)} : ${fmt(totals.cacheWrite5mInputTokens)} : ${fmt(totals.cacheWrite1hInputTokens)} : 1`
    };
  } else {
    return {
      label: "Input/ReadCache/Output",
      value: `${fmt(totals.inputTokens)} : ${fmt(totals.cacheReadInputTokens)} : 1`
    };
  }
}

function formatUsedPercentRange(minUsedPercent: number, maxUsedPercent: number): string {
  const fmt = (v: number) => `${Math.round(v)}%`;
  return minUsedPercent === maxUsedPercent
    ? fmt(minUsedPercent)
    : `${fmt(minUsedPercent)}–${fmt(maxUsedPercent)}`;
}

function formatMeasuredUsedPercent(window: LimitWindowRow): string {
  const measuredUsedPercent = resolveMeasuredUsedPercent(window);
  return measuredUsedPercent === null ? "-" : formatPercent(measuredUsedPercent);
}

function formatCompactWindowMinutes(value: number): string {
  const hours = value / 60;
  if (hours >= 24) {
    return `${formatCompactNumber(hours / 24)}d`;
  }

  return `${formatCompactNumber(hours)}h`;
}

function formatLimitWindowModels(window: LimitWindowRow): string {
  const label = window.modelType?.trim();
  if (!label) {
    return "All";
  }

  return label.charAt(0).toUpperCase() + label.slice(1);
}

function formatLocalDateTime(value: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "2-digit",
    year: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    hourCycle: "h23"
  }).formatToParts(new Date(value));

  const lookup = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${lookup.day} ${lookup.month} ${lookup.year} ${lookup.hour}:${lookup.minute}`;
}

function formatCompactLocalDateTime(value: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    hourCycle: "h23"
  }).formatToParts(new Date(value));

  const lookup = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${lookup.day} ${lookup.month} ${lookup.hour}:${lookup.minute}`;
}

function resolveSummaryPeriod(dayUsage: DailyUsageRow[]): string {
  const timestamps = dayUsage.flatMap((row) => [
    row.firstEventUtcIso,
    row.lastEventUtcIso
  ]).filter((value): value is string => Boolean(value));

  if (timestamps.length === 0) {
    return "-";
  }

  const sortedTimestamps = timestamps.sort();
  return `${formatCompactLocalDateTime(sortedTimestamps[0])} → ${formatCompactLocalDateTime(sortedTimestamps[sortedTimestamps.length - 1])}`;
}

function formatUtcDay(value: string): string {
  if (value === "unknown") {
    return "-";
  }

  const parts = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "2-digit",
    year: "2-digit",
    timeZone: "UTC"
  }).formatToParts(new Date(`${value}T00:00:00.000Z`));

  const lookup = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${lookup.day} ${lookup.month} ${lookup.year}`;
}

function formatEventRange(firstEventUtcIso: string | null, lastEventUtcIso: string | null): string {
  if (!firstEventUtcIso || !lastEventUtcIso) {
    return "-";
  }

  return `${formatLocalDateTime(firstEventUtcIso)} -> ${formatLocalDateTime(lastEventUtcIso)}`;
}

function pad(value: string, length: number): string {
  return value.length >= length ? value.slice(0, length) : value.padEnd(length);
}

function formatModelUsageTableCells(modelId: string, totals: UsageTotals): string[] {
  const displayModelId = modelId === "unknown" ? "-" : modelId;
  return [
    displayModelId,
    formatCompactTokenCount(totals.inputTokens),
    formatCompactTokenCount(totals.outputTokens),
    formatCompactCacheTokens(totals.cacheReadStatus, totals.cacheReadInputTokens),
    formatCompactCacheTokens(totals.cacheWriteStatus, totals.cacheWriteInputTokens),
    formatUsageUsd(totals, modelId)
  ];
}

function UsageBreakdownLines(props: { totals: UsageTotals }): React.JSX.Element {
  const { totals } = props;

  return (
    <Box flexDirection="column">
      <Text>
        input: {formatInteger(totals.inputTokens)}  output: {formatInteger(totals.outputTokens)}  cacheRead: {formatCacheTokens(totals.cacheReadStatus, totals.cacheReadInputTokens)}
      </Text>
      <Text>
        cacheWrite: {formatCacheTokens(totals.cacheWriteStatus, totals.cacheWriteInputTokens)}  cacheW5m: {formatOptionalTokens(totals.cacheWrite5mInputTokens)}  cacheW1h: {formatOptionalTokens(totals.cacheWrite1hInputTokens)}  reasoning: {formatInteger(totals.reasoningOutputTokens)}  total: {formatInteger(totals.totalTokens)}
      </Text>
    </Box>
  );
}

function formatCacheTokens(status: CacheFieldStatus, value: number): string {
  if (status === "unavailable") {
    return "-";
  }

  return formatOptionalTokens(value);
}

function formatCompactCacheTokens(status: CacheFieldStatus, value: number): string {
  if (status === "unavailable") {
    return "-";
  }

  return formatOptionalCompactTokens(value);
}

function formatOptionalTokens(value: number): string {
  return value > 0 ? formatInteger(value) : "-";
}

function formatOptionalCompactTokens(value: number): string {
  return value > 0 ? formatCompactTokenCount(value) : "-";
}

function formatInputPerOutput(totals: UsageTotals): string {
  if (totals.outputTokens <= 0) {
    return "input:cacheRead:cacheWrite:output = 0:0:0:0";
  }

  const inputRatio = formatInteger(Math.round(totals.inputTokens / totals.outputTokens));
  const cacheReadRatio =
    totals.cacheReadStatus === "unavailable"
      ? "-"
      : formatInteger(Math.round(totals.cacheReadInputTokens / totals.outputTokens));
  const cacheWriteRatio =
    totals.cacheWriteStatus === "unavailable"
      ? "-"
      : formatInteger(Math.round(totals.cacheWriteInputTokens / totals.outputTokens));

  return `input:cacheRead:cacheWrite:output = ${inputRatio}:${cacheReadRatio}:${cacheWriteRatio}:1`;
}

function useMeasuredElementSize(): {
  ref: React.MutableRefObject<any>;
  height: number;
  width: number;
} {
  const ref = useRef<any>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    if (!ref.current) {
      return;
    }

    const nextSize = measureElement(ref.current);
    setSize((current) =>
      current.width === nextSize.width && current.height === nextSize.height ? current : nextSize
    );
  });

  return {
    ref,
    width: size.width,
    height: size.height
  };
}

// Walks the Yoga layout tree to get a node's absolute position/size (in terminal
// cells). Reading it live at click time keeps hit-testing correct across resizes,
// wrapping, and re-layouts without tracking coordinates by hand.
function getAbsoluteRect(node: DOMElement | undefined): Rect | undefined {
  const yogaNode = node?.yogaNode;
  if (!node || !yogaNode) {
    return undefined;
  }

  let left = 0;
  let top = 0;
  let current: DOMElement | undefined = node;
  while (current?.yogaNode) {
    left += current.yogaNode.getComputedLeft();
    top += current.yogaNode.getComputedTop();
    current = current.parentNode;
  }

  return {
    left,
    top,
    width: yogaNode.getComputedWidth(),
    height: yogaNode.getComputedHeight()
  };
}

function parseMouseClicks(chunk: string): MouseClick[] {
  const clicks: MouseClick[] = [];
  for (const match of chunk.matchAll(SGR_MOUSE_SEQUENCE)) {
    const buttonCode = Number(match[1]);
    const isPress = match[4] === "M";
    // Only react to a plain left-button press (button 0, no modifier bits). Any
    // press carrying Shift/Ctrl/Alt or motion/wheel bits is left alone so the
    // terminal can still use it for native text selection.
    if (!isPress || buttonCode !== 0) {
      continue;
    }

    clicks.push({ column: Number(match[2]), row: Number(match[3]) });
  }

  return clicks;
}

// Tracks the on-screen rectangle of named clickable regions via Ink
// refs and resolves a click coordinate back to a region id.
function useClickRegions(): {
  getRegionRef: (id: string) => (node: DOMElement | null) => void;
  resolveClick: (click: MouseClick) => string | undefined;
} {
  const nodesRef = useRef(new Map<string, DOMElement>());
  const refCallbacksRef = useRef(new Map<string, (node: DOMElement | null) => void>());

  const getRegionRef = useCallback((id: string) => {
    const cached = refCallbacksRef.current.get(id);
    if (cached) {
      return cached;
    }

    const callback = (node: DOMElement | null) => {
      if (node) {
        nodesRef.current.set(id, node);
      } else {
        nodesRef.current.delete(id);
      }
    };

    refCallbacksRef.current.set(id, callback);
    return callback;
  }, []);

  const resolveClick = useCallback((click: MouseClick) => {
    // SGR mouse coordinates are 1-based; Ink layout coordinates are 0-based.
    const column = click.column - 1;
    const row = click.row - 1;
    for (const [id, node] of nodesRef.current) {
      const rect = getAbsoluteRect(node);
      if (
        rect &&
        column >= rect.left &&
        column < rect.left + rect.width &&
        row >= rect.top &&
        row < rect.top + rect.height
      ) {
        return id;
      }
    }

    return undefined;
  }, []);

  return { getRegionRef, resolveClick };
}

// Parses left-clicks out of Ink's raw input stream and forwards them to onClick.
// Keyboard handling stays in useInput; this only consumes mouse reports.
function useMouseClick(onClick: (click: MouseClick) => void): void {
  const { internal_eventEmitter } = useStdin();
  const handlerRef = useRef(onClick);
  handlerRef.current = onClick;

  useEffect(() => {
    const handleInput = (chunk: string) => {
      for (const click of parseMouseClicks(chunk)) {
        handlerRef.current(click);
      }
    };

    internal_eventEmitter.on("input", handleInput);
    return () => {
      internal_eventEmitter.off("input", handleInput);
    };
  }, [internal_eventEmitter]);
}

function useAutoScrollOffset(selectedIndex: number, rowCount: number, viewportSize: number): number {
  const [scrollOffset, setScrollOffset] = useState(0);

  useEffect(() => {
    const maxOffset = Math.max(0, rowCount - Math.max(0, viewportSize));
    setScrollOffset((current) => {
      let next = Math.max(0, Math.min(current, maxOffset));
      if (selectedIndex < 0 || viewportSize <= 0) {
        return next;
      }

      if (selectedIndex < next) {
        next = selectedIndex;
      } else if (selectedIndex >= next + viewportSize) {
        next = selectedIndex - viewportSize + 1;
      }

      return Math.max(0, Math.min(next, maxOffset));
    });
  }, [rowCount, selectedIndex, viewportSize]);

  return scrollOffset;
}

function resolveScrollableViewportLayout(
  availableHeight: number,
  headerCount: number,
  bodyCount: number,
  footerCount: number
): { headerVisibleCount: number; bodyVisibleCount: number; footerVisibleCount: number } {
  const totalHeight = Math.max(1, availableHeight || 1);
  if (bodyCount === 0) {
    const headerVisibleCount = Math.min(headerCount, totalHeight);
    return {
      headerVisibleCount,
      bodyVisibleCount: 0,
      footerVisibleCount: Math.min(footerCount, Math.max(0, totalHeight - headerVisibleCount))
    };
  }

  let headerVisibleCount = Math.min(headerCount, totalHeight);
  let footerVisibleCount = Math.min(footerCount, Math.max(0, totalHeight - headerVisibleCount - 1));
  let bodyVisibleCount = Math.min(bodyCount, Math.max(0, totalHeight - headerVisibleCount - footerVisibleCount));

  if (bodyVisibleCount === 0 && footerVisibleCount > 0) {
    footerVisibleCount -= 1;
    bodyVisibleCount = Math.min(bodyCount, Math.max(0, totalHeight - headerVisibleCount - footerVisibleCount));
  }

  if (bodyVisibleCount === 0 && headerVisibleCount > 0) {
    headerVisibleCount -= 1;
    bodyVisibleCount = Math.min(bodyCount, Math.max(0, totalHeight - headerVisibleCount - footerVisibleCount));
  }

  if (bodyVisibleCount === 0) {
    return {
      headerVisibleCount: 0,
      bodyVisibleCount: Math.min(bodyCount, totalHeight),
      footerVisibleCount: 0
    };
  }

  return { headerVisibleCount, bodyVisibleCount, footerVisibleCount };
}

function buildScrollbarLines(viewportSize: number, rowCount: number, scrollOffset: number): string[] {
  if (viewportSize <= 0 || rowCount <= viewportSize) {
    return [];
  }

  const thumbSize = Math.max(1, Math.round((viewportSize * viewportSize) / rowCount));
  const maxThumbOffset = Math.max(0, viewportSize - thumbSize);
  const maxScrollOffset = Math.max(1, rowCount - viewportSize);
  const thumbOffset = Math.round((Math.max(0, Math.min(scrollOffset, maxScrollOffset)) / maxScrollOffset) * maxThumbOffset);

  return Array.from({ length: viewportSize }, (_, index) =>
    index >= thumbOffset && index < thumbOffset + thumbSize ? SCROLLBAR_THUMB_GLYPH : SCROLLBAR_TRACK_GLYPH
  );
}

function clampSelectionIndex(value: number, rowCount: number): number {
  if (rowCount === 0) {
    return -1;
  }

  return Math.max(0, Math.min(value, rowCount - 1));
}

function clampOptionalSelectionIndex(value: number | undefined, rowCount: number): number {
  if (value === undefined) {
    return -1;
  }

  return clampSelectionIndex(value, rowCount);
}

function sortProviderStatesByUsage(states: ProviderLoadState[]): ProviderLoadState[] {
  return states
    .map((state, index) => ({ state, index }))
    .sort(
      (left, right) =>
        providerUsageScore(right.state) - providerUsageScore(left.state) ||
        left.index - right.index
    )
    .map((entry) => entry.state);
}

function providerUsageScore(state: ProviderLoadState): number {
  if (state.status !== "ready") {
    return 0;
  }

  const totals = state.stats.summary.totals;
  return totals.inputTokens + totals.outputTokens + totals.cacheReadInputTokens + totals.cacheWriteInputTokens;
}

function getLimitRows(providerState: ProviderLoadState): LimitWindowRow[] {
  if (providerState.status !== "ready") {
    return [];
  }

  return [...providerState.stats.primaryLimitWindows, ...providerState.stats.secondaryLimitWindows];
}

function getModelRows(providerState: ProviderLoadState): ModelUsageRow[] {
  if (providerState.status !== "ready") {
    return [];
  }

  return providerState.stats.modelUsage;
}

function getDayRows(providerState: ProviderLoadState): DailyUsageRow[] {
  if (providerState.status !== "ready") {
    return [];
  }

  return providerState.stats.dayUsage;
}

function getLimitRowKey(row: LimitWindowRow): string {
  return `${row.scope}-${row.planType}-${row.limitId}-${row.startTimeUtcIso}-${row.endTimeUtcIso}`;
}

function useViewportHeight(): number {
  const { stdout } = useStdout();
  const [viewportHeight, setViewportHeight] = useState(() => resolveViewportHeight(stdout.rows));

  useEffect(() => {
    const updateViewportHeight = () => {
      setViewportHeight(resolveViewportHeight(stdout.rows));
    };

    updateViewportHeight();
    if (!stdout.isTTY) {
      return;
    }

    stdout.on("resize", updateViewportHeight);
    return () => {
      stdout.off("resize", updateViewportHeight);
    };
  }, [stdout]);

  return viewportHeight;
}

function resolveViewportHeight(rows: number | undefined): number {
  const terminalRows = typeof rows === "number" && rows > 0 ? rows : 24;
  // Keep Ink below the terminal height so it stays on its incremental redraw path
  // instead of the full-screen print path that can leave the viewport scrolled.
  return Math.max(1, terminalRows - 1);
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const cliOptions = parseCliOptions(argv);
  if (cliOptions.showHelp) {
    process.stdout.write(`${buildHelpText()}\n`);
    return;
  }

  const statsOptions: ProviderStatsOptions = buildProviderStatsOptions(cliOptions);
  if (cliOptions.report) {
    void runReport(statsOptions, cliOptions.enableAnonymousUsageReporting).catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
    return;
  }

  const restoreFullscreen = enterFullscreenMode(process.stdout);
  const disableMouse = enableMouseReporting(process.stdout);
  const exitHandler = () => {
    disableMouse();
    restoreFullscreen();
  };
  process.once("exit", exitHandler);

  const instance = render(
    <App
      statsOptions={statsOptions}
      usageReportingEnabled={cliOptions.enableAnonymousUsageReporting}
    />,
    {
    stdout: process.stdout,
    stdin: process.stdin,
    stderr: process.stderr
    }
  );

  void instance.waitUntilExit().finally(() => {
    process.off("exit", exitHandler);
    instance.cleanup();
    disableMouse();
    restoreFullscreen();
  });
}

async function runReport(statsOptions: ProviderStatsOptions, usageReportingEnabled: boolean): Promise<void> {
  const states = await Promise.all(createProviders().map((provider) => loadProviderState(provider, statsOptions)));
  for (const state of states) {
    const messages = state.status === "error" ? [state.errorMessage] : state.status === "ready" ? state.stats.warnings : [];
    for (const message of messages) {
      console.error(`${state.provider.label}: ${message}`);
    }
    if (state.status === "error" || (state.status === "ready" && state.stats.limitsFailed)) {
      process.exitCode = 1;
    }
  }
  await reportUsage(readyStats(states), usageReportingEnabled);
}

async function reportUsage(stats: ProviderStats[], usageReportingEnabled: boolean): Promise<void> {
  let reportedWindows: LimitWindowRow[] = [];
  try {
    if (usageReportingEnabled) {
      reportedWindows = await reportAnonymousUsage(stats);
    }
  } finally {
    await Promise.all(stats.map((entry) => entry.saveLimitBaselines?.(reportedWindows)));
  }
}

async function loadProviderState(provider: UsageProviderBase, statsOptions: ProviderStatsOptions): Promise<ProviderLoadState> {
  return provider.getStats(statsOptions).then(
    (stats): ProviderLoadState => ({ provider, status: "ready", stats }),
    (error: unknown): ProviderLoadState => ({
      provider,
      status: "error",
      errorMessage: error instanceof Error ? error.message : String(error)
    })
  );
}

function readyStats(states: ProviderLoadState[]): ProviderStats[] {
  return states
    .filter((state): state is Extract<ProviderLoadState, { status: "ready" }> => state.status === "ready")
    .map((state) => state.stats);
}

function enterFullscreenMode(stdout: NodeJS.WriteStream): () => void {
  if (!stdout.isTTY) {
    return () => { };
  }

  let restored = false;
  stdout.write(ENTER_FULLSCREEN_MODE);

  return () => {
    if (restored) {
      return;
    }

    restored = true;
    stdout.write(EXIT_FULLSCREEN_MODE);
  };
}

function enableMouseReporting(stdout: NodeJS.WriteStream): () => void {
  if (!stdout.isTTY) {
    return () => { };
  }

  let disabled = false;
  stdout.write(ENABLE_MOUSE_TRACKING);

  return () => {
    if (disabled) {
      return;
    }

    disabled = true;
    stdout.write(DISABLE_MOUSE_TRACKING);
  };
}

main();
