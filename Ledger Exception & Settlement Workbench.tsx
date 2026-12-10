"use client";

import React, {
  Component,
  type ErrorInfo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

export type UserRole = "analyst" | "treasury_lead" | "auditor";

export type LedgerStatus =
  | "unmatched"
  | "matched_pending_review"
  | "disputed"
  | "approved"
  | "settled"
  | "write_off_requested";

export type DisputeReasonCode =
  | "SHORT_SHIPMENT"
  | "FX_VARIANCE"
  | "DUPLICATE_INVOICE"
  | "BANK_FEE_MISMATCH";

export interface MaskedSensitiveFields {
  readonly bankAccountMasked: string;
  readonly rawBankAccount: string;
  readonly taxIdMasked: string;
  readonly rawTaxId: string;
}

interface BaseLedgerRecord {
  readonly id: string;
  readonly referenceCode: string;
  readonly counterparty: string;
  readonly costCenter: string;
  readonly currency: "INR" | "USD";
  readonly ledgerAmount: number;
  readonly settlementAmount: number;
  readonly varianceAmount: number;
  readonly valueDate: string;
  readonly updatedAt: string;
  readonly sensitive: MaskedSensitiveFields;
}

export type ReconciliationRecord =
  | (BaseLedgerRecord & {
      status: "unmatched";
      reason: "MISSING_BANK_LEG" | "MISSING_SHIPMENT_GRN";
    })
  | (BaseLedgerRecord & {
      status: "matched_pending_review";
      confidenceScore: number;
    })
  | (BaseLedgerRecord & {
      status: "disputed";
      reasonCode: DisputeReasonCode;
      disputeNote: string;
      openedBy: string;
    })
  | (BaseLedgerRecord & {
      status: "approved";
      approvedBy: string;
      approvalNote: string;
    })
  | (BaseLedgerRecord & {
      status: "settled";
      utrOrBatchId: string;
      settledAt: string;
    })
  | (BaseLedgerRecord & {
      status: "write_off_requested";
      requestedBy: string;
      justification: string;
    });

export type TargetMutationStatus =
  | "approved"
  | "disputed"
  | "write_off_requested";

export interface BulkFailureItem {
  readonly id: string;
  readonly referenceCode: string;
  readonly reason: string;
}

export interface BulkActionReport {
  readonly targetStatus: TargetMutationStatus;
  readonly succeededIds: string[];
  readonly failed: BulkFailureItem[];
  readonly completedAt: string;
}

export interface TelemetryEntry {
  readonly id: string;
  readonly ts: string;
  readonly event: string;
  readonly durationMs?: number;
  readonly detail: string;
}

const VALID_STATUSES: readonly LedgerStatus[] = [
  "unmatched",
  "matched_pending_review",
  "disputed",
  "approved",
  "settled",
  "write_off_requested",
];

function assertNever(value: never): never {
  throw new Error(
    `Unhandled discriminated union member: ${JSON.stringify(value)}`
  );
}

const ALLOWED_TRANSITIONS: Record<
  LedgerStatus,
  readonly TargetMutationStatus[]
> = {
  unmatched: ["disputed", "write_off_requested"],
  matched_pending_review: ["approved", "disputed", "write_off_requested"],
  disputed: ["approved", "write_off_requested"],
  approved: [],
  settled: [],
  write_off_requested: ["approved"],
};

function canTransition(
  record: ReconciliationRecord,
  target: TargetMutationStatus,
  role: UserRole
): { allowed: boolean; reason?: string } {
  if (role === "auditor") {
    return { allowed: false, reason: "Auditor role is read-only." };
  }

  const allowedTargets = ALLOWED_TRANSITIONS[record.status];
  if (!allowedTargets.includes(target)) {
    return {
      allowed: false,
      reason: `Cannot transition from "${record.status}" to "${target}".`,
    };
  }

  if (target === "approved" && role !== "treasury_lead") {
    return {
      allowed: false,
      reason: "Requires Treasury Lead role to approve.",
    };
  }

  const absVariance = Math.abs(record.varianceAmount);
  if (target === "approved" && absVariance > 500000) {
    return {
      allowed: false,
      reason:
        "Variance exceeds ₹5,00,000 threshold; requires dual sign-off.",
    };
  }

  return { allowed: true };
}

function maskBankAccount(raw: string, role: UserRole): string {
  if (role === "treasury_lead") return raw;
  const last4 = raw.slice(-4);
  return role === "auditor" ? `XXXX-XXXX-${last4}` : `•••• ${last4}`;
}

function maskTaxId(raw: string, role: UserRole): string {
  if (role === "treasury_lead") return raw;
  return `${raw.slice(0, 2)}••••••${raw.slice(-2)}`;
}

function sanitizeSpreadsheetCell(value: string | number): string {
  const raw = String(value);
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${neutralized.replaceAll('"', '""')}"`;
}

const INR_FORMATTER = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

const USD_FORMATTER = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2,
});

function formatMoney(amount: number, currency: "INR" | "USD"): string {
  return currency === "USD"
    ? USD_FORMATTER.format(amount)
    : INR_FORMATTER.format(amount);
}

function getStatusBadgeStyle(status: LedgerStatus): string {
  switch (status) {
    case "unmatched":
      return "bg-rose-500/15 text-rose-300 border-rose-500/30";
    case "matched_pending_review":
      return "bg-amber-500/15 text-amber-300 border-amber-500/30";
    case "disputed":
      return "bg-orange-500/15 text-orange-300 border-orange-500/30";
    case "approved":
      return "bg-sky-500/15 text-sky-300 border-sky-500/30";
    case "settled":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
    case "write_off_requested":
      return "bg-purple-500/15 text-purple-300 border-purple-500/30";
    default:
      return assertNever(status);
  }
}

function describeStateSummary(record: ReconciliationRecord): string {
  switch (record.status) {
    case "unmatched":
      return `Unmatched (${record.reason})`;
    case "matched_pending_review":
      return `Auto-matched (${record.confidenceScore}% conf.)`;
    case "disputed":
      return `Dispute: ${record.reasonCode} — ${record.disputeNote}`;
    case "approved":
      return `Approved by ${record.approvedBy}`;
    case "settled":
      return `Settled • ${record.utrOrBatchId}`;
    case "write_off_requested":
      return `Write-off requested by ${record.requestedBy}`;
    default:
      return assertNever(record);
  }
}


interface BoundaryProps {
  title: string;
  onErrorCaptured?: (message: string) => void;
  children: ReactNode;
}

interface BoundaryState {
  hasError: boolean;
  errorMessage: string;
}

class PanelErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  public state: BoundaryState = { hasError: false, errorMessage: "" };

  public static getDerivedStateFromError(error: Error): BoundaryState {
    return {
      hasError: true,
      errorMessage: error.message || "Unexpected rendering failure in panel.",
    };
  }

  public componentDidCatch(error: Error, info: ErrorInfo) {
    this.props.onErrorCaptured?.(
      `${this.props.title}: ${error.message} (${
        info.componentStack?.slice(0, 80) ?? ""
      })`
    );
  }

  public handleReset = () => {
    this.setState({ hasError: false, errorMessage: "" });
  };

  public render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/40 bg-rose-950/30 p-5 text-rose-100"
        >
          <div className="flex items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-rose-300">
                {this.props.title} — Isolated Error Boundary
              </h3>
              <p className="mt-1 text-xs text-rose-200/80">
                {this.state.errorMessage}
              </p>
            </div>
            <button
              type="button"
              onClick={this.handleReset}
              className="rounded-lg bg-rose-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-400 cursor-pointer"
            >
              Recover Panel
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

const INITIAL_RECORDS: ReconciliationRecord[] = [
  {
    id: "rec_101",
    referenceCode: "REC-2026-8841",
    counterparty: "Bharat Heavy Logistics Pvt Ltd",
    costCenter: "SUP-IN-EAST",
    currency: "INR",
    ledgerAmount: 18450000,
    settlementAmount: 18450000,
    varianceAmount: 0,
    valueDate: "2026-12-09",
    updatedAt: "2026-12-10 09:14",
    status: "matched_pending_review",
    confidenceScore: 99,
    sensitive: {
      bankAccountMasked: "•••• 7741",
      rawBankAccount: "50200048197741",
      taxIdMasked: "AA••••1F",
      rawTaxId: "AABCB9821F",
    },
  },
  {
    id: "rec_102",
    referenceCode: "REC-2026-8842",
    counterparty: "Kalingaplex Packaging & Cartons",
    costCenter: "SUP-IN-EAST",
    currency: "INR",
    ledgerAmount: 4250000,
    settlementAmount: 3980000,
    varianceAmount: -270000,
    valueDate: "2026-12-09",
    updatedAt: "2026-12-10 10:02",
    status: "matched_pending_review",
    confidenceScore: 84,
    sensitive: {
      bankAccountMasked: "•••• 3319",
      rawBankAccount: "91802001193319",
      taxIdMasked: "AC••••8K",
      rawTaxId: "ACCPK4418K",
    },
  },
  {
    id: "rec_103",
    referenceCode: "REC-2026-8843",
    counterparty: "Pacific Rim Freight & ColdChain",
    costCenter: "TR-GLOBAL-FX",
    currency: "INR",
    ledgerAmount: 12600000,
    settlementAmount: 11200000,
    varianceAmount: -1400000,
    valueDate: "2026-12-08",
    updatedAt: "2026-12-10 11:20",
    status: "matched_pending_review",
    confidenceScore: 76,
    sensitive: {
      bankAccountMasked: "•••• 9024",
      rawBankAccount: "00041928379024",
      taxIdMasked: "AF••••2M",
      rawTaxId: "AFFCP7702M",
    },
  },
  {
    id: "rec_104",
    referenceCode: "REC-2026-8844",
    counterparty: "Deccan Precision Components",
    costCenter: "SUP-IN-SOUTH",
    currency: "INR",
    ledgerAmount: 6750000,
    settlementAmount: 0,
    varianceAmount: -6750000,
    valueDate: "2026-12-10",
    updatedAt: "2026-12-10 13:45",
    status: "unmatched",
    reason: "MISSING_BANK_LEG",
    sensitive: {
      bankAccountMasked: "•••• 6108",
      rawBankAccount: "33981200456108",
      taxIdMasked: "AD••••5R",
      rawTaxId: "ADDCD1905R",
    },
  },
  {
    id: "rec_105",
    referenceCode: "REC-2026-8845",
    counterparty: "Bengaluru Warehousing & Fleet",
    costCenter: "SUP-IN-SOUTH",
    currency: "INR",
    ledgerAmount: 9120000,
    settlementAmount: 8970000,
    varianceAmount: -150000,
    valueDate: "2026-12-09",
    updatedAt: "2026-12-10 15:10",
    status: "disputed",
    reasonCode: "SHORT_SHIPMENT",
    disputeNote: "GRN shows 42 pallets received out of 45 invoiced.",
    openedBy: "ananya.roy",
    sensitive: {
      bankAccountMasked: "•••• 5520",
      rawBankAccount: "77410092835520",
      taxIdMasked: "AE••••9Q",
      rawTaxId: "AEEBW3029Q",
    },
  },
  {
    id: "rec_106",
    referenceCode: "REC-2026-8846",
    counterparty: "Indus Treasury Clearing Pool",
    costCenter: "TR-CORE",
    currency: "INR",
    ledgerAmount: 35000000,
    settlementAmount: 35000000,
    varianceAmount: 0,
    valueDate: "2026-12-10",
    updatedAt: "2026-12-10 16:05",
    status: "settled",
    utrOrBatchId: "UTR-HDFC20261210991",
    settledAt: "2026-12-10 16:04",
    sensitive: {
      bankAccountMasked: "•••• 1002",
      rawBankAccount: "50100992811002",
      taxIdMasked: "AA••••0Z",
      rawTaxId: "AAACI8820Z",
    },
  },
];

const STORAGE_KEY = "recon_portal_state_v1";
const CHANNEL_NAME = "recon_portal_sync_v1";

/**
 * ============================================================================
 * 5. MAIN PORTAL COMPONENT
 * ============================================================================
 */

export default function ReconciliationPortal() {
  const [role, setRole] = useState<UserRole>("treasury_lead");
  const [records, setRecords] =
    useState<ReconciliationRecord[]>(INITIAL_RECORDS);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [activeRecordId, setActiveRecordId] = useState<string | null>(
    "rec_102"
  );

  // Multi-filter controls
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<LedgerStatus | "ALL">("ALL");
  const [costCenterFilter, setCostCenterFilter] = useState<string>("ALL");
  const [onlyVariance, setOnlyVariance] = useState<boolean>(false);

  // Bulk action, rollback & export feedback
  const [bulkNote, setBulkNote] = useState<string>(
    "Verified against bank statement & GRN."
  );
  const [previousSnapshot, setPreviousSnapshot] = useState<
    ReconciliationRecord[] | null
  >(null);
  const [lastReport, setLastReport] = useState<BulkActionReport | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryEntry[]>([]);
  const [simulateCrash, setSimulateCrash] = useState<boolean>(false);

  const idCounterRef = useRef<number>(1);
  const channelRef = useRef<BroadcastChannel | null>(null);

  const logEvent = useCallback(
    (event: string, detail: string, durationMs?: number) => {
      idCounterRef.current += 1;
      const entry: TelemetryEntry = {
        id: `tel_${idCounterRef.current}`,
        ts: new Date().toISOString().slice(11, 19),
        event,
        durationMs,
        detail,
      };
      setTelemetry((prev) => [entry, ...prev].slice(0, 14));
    },
    []
  );

 
  useEffect(() => {
    if (typeof window === "undefined") return;

    try {
      const params = new URLSearchParams(window.location.search);
      const q = params.get("q");
      const st = params.get("status");
      const cc = params.get("cc");
      const varOnly = params.get("var");

      if (q) setSearchQuery(q);
      if (st && (VALID_STATUSES as readonly string[]).includes(st)) {
        setStatusFilter(st as LedgerStatus);
      }
      if (cc) setCostCenterFilter(cc);
      if (varOnly === "1") setOnlyVariance(true);
    } catch {
      // Ignore malformed URL params
    }

    try {
      const saved = window.sessionStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as {
          records?: ReconciliationRecord[];
          role?: UserRole;
        };
        if (Array.isArray(parsed.records) && parsed.records.length > 0) {
          setRecords(parsed.records);
        }
        if (
          parsed.role === "analyst" ||
          parsed.role === "treasury_lead" ||
          parsed.role === "auditor"
        ) {
          setRole(parsed.role);
        }
      }
    } catch {
      // Ignore storage errors
    }

    if ("BroadcastChannel" in window) {
      const bc = new BroadcastChannel(CHANNEL_NAME);
      channelRef.current = bc;
      bc.onmessage = (
        ev: MessageEvent<{
          type: string;
          records?: ReconciliationRecord[];
          role?: UserRole;
        }>
      ) => {
        if (ev.data?.type === "SYNC_LEDGER" && Array.isArray(ev.data.records)) {
          setRecords(ev.data.records);
          if (ev.data.role) setRole(ev.data.role);
        }
      };
    }

    logEvent("portal.mounted", "Initialized URL filter sync & cross-tab bus");

    return () => {
      channelRef.current?.close();
    };
  }, [logEvent]);

  // Persist URL query state without full reload
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const url = new URL(window.location.href);
      if (searchQuery.trim()) url.searchParams.set("q", searchQuery.trim());
      else url.searchParams.delete("q");

      if (statusFilter !== "ALL") url.searchParams.set("status", statusFilter);
      else url.searchParams.delete("status");

      if (costCenterFilter !== "ALL") url.searchParams.set("cc", costCenterFilter);
      else url.searchParams.delete("cc");

      if (onlyVariance) url.searchParams.set("var", "1");
      else url.searchParams.delete("var");

      window.history.replaceState({}, "", url.toString());
    } catch {
      // Ignore history API restrictions in sandboxed iframes
    }
  }, [searchQuery, statusFilter, costCenterFilter, onlyVariance]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.sessionStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ records, role })
      );
    } catch {
      // Ignore storage quota issues
    }
  }, [records, role]);

  const costCenters = useMemo(() => {
    const unique = new Set(records.map((r) => r.costCenter));
    return ["ALL", ...Array.from(unique)];
  }, [records]);

  const filteredRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return records.filter((rec) => {
      if (statusFilter !== "ALL" && rec.status !== statusFilter) return false;
      if (costCenterFilter !== "ALL" && rec.costCenter !== costCenterFilter) {
        return false;
      }
      if (onlyVariance && rec.varianceAmount === 0) return false;
      if (q) {
        const matchesRef = rec.referenceCode.toLowerCase().includes(q);
        const matchesParty = rec.counterparty.toLowerCase().includes(q);
        if (!matchesRef && !matchesParty) return false;
      }
      return true;
    });
  }, [records, searchQuery, statusFilter, costCenterFilter, onlyVariance]);

  const kpis = useMemo(() => {
    let totalLedger = 0;
    let totalVarianceAbs = 0;
    let exceptionsCount = 0;
    let pendingReviewCount = 0;

    for (const r of records) {
      totalLedger += r.ledgerAmount;
      totalVarianceAbs += Math.abs(r.varianceAmount);
      if (r.status === "unmatched" || r.status === "disputed") {
        exceptionsCount += 1;
      }
      if (r.status === "matched_pending_review") {
        pendingReviewCount += 1;
      }
    }

    return {
      totalLedger,
      totalVarianceAbs,
      exceptionsCount,
      pendingReviewCount,
    };
  }, [records]);

  const toggleSelectRow = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleSelectAllVisible = useCallback(() => {
    const visibleIds = filteredRecords.map((r) => r.id);
    setSelectedIds((prev) => {
      const allSelected =
        visibleIds.length > 0 && visibleIds.every((id) => prev.has(id));
      const next = new Set(prev);
      if (allSelected) {
        visibleIds.forEach((id) => next.delete(id));
      } else {
        visibleIds.forEach((id) => next.add(id));
      }
      return next;
    });
  }, [filteredRecords]);

  const applySingleOrBulkTransition = (
    targetIds: string[],
    targetStatus: TargetMutationStatus
  ) => {
    const t0 = performance.now();
    const succeededIds: string[] = [];
    const failed: BulkFailureItem[] = [];
    const note = bulkNote.trim() || "Updated via reconciliation console.";
    const nowStamp = new Date().toISOString().replace("T", " ").slice(0, 16);

    // Save snapshot for deterministic rollback if needed
    setPreviousSnapshot(records);

    const updatedRecords = records.map((rec) => {
      if (!targetIds.includes(rec.id)) return rec;

      const check = canTransition(rec, targetStatus, role);
      if (!check.allowed) {
        failed.push({
          id: rec.id,
          referenceCode: rec.referenceCode,
          reason: check.reason ?? "Transition not allowed.",
        });
        return rec;
      }

      succeededIds.push(rec.id);

      if (targetStatus === "approved") {
        return {
          ...rec,
          status: "approved" as const,
          updatedAt: nowStamp,
          approvedBy: `${role}@enterprise.in`,
          approvalNote: note,
        };
      }

      if (targetStatus === "disputed") {
        return {
          ...rec,
          status: "disputed" as const,
          updatedAt: nowStamp,
          reasonCode: "FX_VARIANCE" as const,
          disputeNote: note,
          openedBy: `${role}@enterprise.in`,
        };
      }

      return {
        ...rec,
        status: "write_off_requested" as const,
        updatedAt: nowStamp,
        requestedBy: `${role}@enterprise.in`,
        justification: note,
      };
    });

    setRecords(updatedRecords);
    channelRef.current?.postMessage({
      type: "SYNC_LEDGER",
      records: updatedRecords,
      role,
    });

    const report: BulkActionReport = {
      targetStatus,
      succeededIds,
      failed,
      completedAt: new Date().toISOString().slice(11, 19),
    };
    setLastReport(report);

    setSelectedIds((prev) => {
      const next = new Set(prev);
      succeededIds.forEach((id) => next.delete(id));
      return next;
    });

    const elapsed = Math.round(performance.now() - t0);
    logEvent(
      failed.length > 0
        ? "bulk_action.partial_failure"
        : "bulk_action.completed",
      `Target=${targetStatus} ok=${succeededIds.length} failed=${failed.length}`,
      elapsed
    );
  };

  const handleRollbackSnapshot = () => {
    if (!previousSnapshot) return;
    setRecords(previousSnapshot);
    channelRef.current?.postMessage({
      type: "SYNC_LEDGER",
      records: previousSnapshot,
      role,
    });
    setPreviousSnapshot(null);
    setLastReport(null);
    logEvent("bulk_action.rolled_back", "Restored pre-mutation ledger snapshot");
  };

  const handleResetDemoData = () => {
    setRecords(INITIAL_RECORDS);
    setSelectedIds(new Set());
    setActiveRecordId("rec_102");
    setSearchQuery("");
    setStatusFilter("ALL");
    setCostCenterFilter("ALL");
    setOnlyVariance(false);
    setPreviousSnapshot(null);
    setLastReport(null);
    setSimulateCrash(false);
    if (typeof window !== "undefined") {
      window.sessionStorage.removeItem(STORAGE_KEY);
    }
    channelRef.current?.postMessage({
      type: "SYNC_LEDGER",
      records: INITIAL_RECORDS,
      role,
    });
    logEvent("ledger.reset", "Restored initial seeded reconciliation dataset");
  };

  const handleExportCsv = () => {
    const t0 = performance.now();
    const headers = [
      "Reference",
      "Counterparty",
      "CostCenter",
      "Status",
      "Currency",
      "LedgerAmount",
      "SettlementAmount",
      "VarianceAmount",
      "BankAccount",
      "TaxId",
    ];

    const rows = filteredRecords.map((r) => [
      sanitizeSpreadsheetCell(r.referenceCode),
      sanitizeSpreadsheetCell(r.counterparty),
      sanitizeSpreadsheetCell(r.costCenter),
      sanitizeSpreadsheetCell(r.status),
      sanitizeSpreadsheetCell(r.currency),
      sanitizeSpreadsheetCell(r.ledgerAmount),
      sanitizeSpreadsheetCell(r.settlementAmount),
      sanitizeSpreadsheetCell(r.varianceAmount),
      sanitizeSpreadsheetCell(maskBankAccount(r.sensitive.rawBankAccount, role)),
      sanitizeSpreadsheetCell(maskTaxId(r.sensitive.rawTaxId, role)),
    ]);

    const csvContent = [
      headers.map(sanitizeSpreadsheetCell).join(","),
      ...rows.map((row) => row.join(",")),
    ].join("\n");

    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.setAttribute(
      "download",
      `reconciliation-${role}-${new Date().toISOString().slice(0, 10)}.csv`
    );
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    const elapsed = Math.round(performance.now() - t0);
    setExportStatus(
      `Exported ${filteredRecords.length} rows (${role} masking & formula guards applied).`
    );
    logEvent(
      "export.csv_generated",
      `rows=${filteredRecords.length} role=${role}`,
      elapsed
    );
  };

  const activeRecord = useMemo(
    () => records.find((r) => r.id === activeRecordId) ?? null,
    [records, activeRecordId]
  );

  const selectedArray = useMemo(() => Array.from(selectedIds), [selectedIds]);

  const allVisibleSelected =
    filteredRecords.length > 0 &&
    filteredRecords.every((r) => selectedIds.has(r.id));

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-4 md:p-7">
      <div className="mx-auto max-w-7xl space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900 p-5">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-semibold text-emerald-300">
                ₹100 Cr+ Control Plane
              </span>
              <span className="text-xs text-slate-400">
                Treasury & Supply-Chain Reconciliation
              </span>
            </div>
            <h1 className="mt-1.5 text-xl md:text-2xl font-bold tracking-tight text-white">
              Ledger Exception & Settlement Workbench
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <span>Active Role:</span>
              <select
                value={role}
                onChange={(e) => {
                  const nextRole = e.target.value as UserRole;
                  setRole(nextRole);
                  logEvent("rbac.role_switched", `Switched role to ${nextRole}`);
                }}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white"
              >
                <option value="treasury_lead">
                  Treasury Lead (Unmasked + Approve)
                </option>
                <option value="analyst">
                  Operations Analyst (Masked + Dispute)
                </option>
                <option value="auditor">
                  External Auditor (Masked + Read-Only)
                </option>
              </select>
            </label>

            <button
              type="button"
              onClick={handleExportCsv}
              className="rounded-lg bg-emerald-400 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-300 cursor-pointer"
            >
              Export CSV ({filteredRecords.length})
            </button>

            <button
              type="button"
              onClick={handleResetDemoData}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-700 cursor-pointer"
            >
              Reset Seed
            </button>
          </div>
        </header>

        {exportStatus && (
          <div className="flex items-center justify-between rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
            <span>{exportStatus}</span>
            <button
              type="button"
              onClick={() => setExportStatus(null)}
              className="underline cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}
        <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
            <div className="text-xs text-slate-400">Total Ledger Volume</div>
            <div className="mt-1 text-xl font-bold font-mono text-white">
              {formatMoney(kpis.totalLedger, "INR")}
            </div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
            <div className="text-xs text-slate-400">Gross Variance Exposure</div>
            <div className="mt-1 text-xl font-bold font-mono text-amber-300">
              {formatMoney(kpis.totalVarianceAbs, "INR")}
            </div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
            <div className="text-xs text-slate-400">Pending Review</div>
            <div className="mt-1 text-xl font-bold font-mono text-sky-300">
              {kpis.pendingReviewCount} items
            </div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
            <div className="text-xs text-slate-400">Open Exceptions</div>
            <div className="mt-1 text-xl font-bold font-mono text-rose-300">
              {kpis.exceptionsCount} items
            </div>
          </div>
        </section>
        <section className="rounded-2xl border border-slate-800 bg-slate-900 p-4 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search REC ID or counterparty..."
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white placeholder:text-slate-500"
            />

            <select
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as LedgerStatus | "ALL")
              }
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            >
              <option value="ALL">All Lifecycle States</option>
              <option value="unmatched">unmatched</option>
              <option value="matched_pending_review">
                matched_pending_review
              </option>
              <option value="disputed">disputed</option>
              <option value="approved">approved</option>
              <option value="settled">settled</option>
              <option value="write_off_requested">write_off_requested</option>
            </select>

            <select
              value={costCenterFilter}
              onChange={(e) => setCostCenterFilter(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            >
              {costCenters.map((cc) => (
                <option key={cc} value={cc}>
                  {cc === "ALL" ? "All Cost Centers" : cc}
                </option>
              ))}
            </select>

            <label className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={onlyVariance}
                onChange={(e) => setOnlyVariance(e.target.checked)}
                className="rounded border-slate-600"
              />
              <span>Non-zero variance only</span>
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-mono font-semibold text-indigo-300">
                {selectedArray.length} selected
              </span>
              <input
                type="text"
                value={bulkNote}
                onChange={(e) => setBulkNote(e.target.value)}
                placeholder="Audit / dispute note..."
                className="w-60 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
              />
              {previousSnapshot && (
                <button
                  type="button"
                  onClick={handleRollbackSnapshot}
                  className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/20 cursor-pointer"
                >
                  Undo Last Mutation
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={selectedArray.length === 0 || role === "auditor"}
                onClick={() =>
                  applySingleOrBulkTransition(selectedArray, "approved")
                }
                className="rounded-lg bg-sky-400 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-300 disabled:opacity-40 cursor-pointer"
              >
                Bulk Approve (≤₹5L Var)
              </button>
              <button
                type="button"
                disabled={selectedArray.length === 0 || role === "auditor"}
                onClick={() =>
                  applySingleOrBulkTransition(selectedArray, "disputed")
                }
                className="rounded-lg bg-orange-400 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-orange-300 disabled:opacity-40 cursor-pointer"
              >
                Bulk Raise Dispute
              </button>
              <button
                type="button"
                disabled={selectedArray.length === 0 || role === "auditor"}
                onClick={() =>
                  applySingleOrBulkTransition(
                    selectedArray,
                    "write_off_requested"
                  )
                }
                className="rounded-lg bg-purple-400 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-purple-300 disabled:opacity-40 cursor-pointer"
              >
                Request Write-Off
              </button>
            </div>
          </div>

          {/* Partial-Failure & Execution Report */}
          {lastReport && (
            <div className="rounded-xl border border-slate-700 bg-slate-950 p-3 text-xs space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white">
                  Last Action ({lastReport.targetStatus}) @{" "}
                  {lastReport.completedAt}
                </span>
                <span className="text-slate-400">
                  Succeeded: {lastReport.succeededIds.length} • Rejected:{" "}
                  {lastReport.failed.length}
                </span>
              </div>
              {lastReport.failed.length > 0 && (
                <ul className="space-y-1 text-rose-300">
                  {lastReport.failed.map((f) => (
                    <li key={f.id}>
                      <strong>{f.referenceCode}</strong>: {f.reason}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>

        {/* MAIN GRID + INSPECTOR / TELEMETRY SIDEBAR */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-8">
            <PanelErrorBoundary
              title="Reconciliation Ledger Grid"
              onErrorCaptured={(msg) => logEvent("boundary.grid_caught", msg)}
            >
              <div className="overflow-x-auto rounded-2xl border border-slate-800 bg-slate-900">
                {simulateCrash &&
                  (() => {
                    throw new Error(
                      "Simulated grid render fault for boundary verification."
                    );
                  })()}
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 bg-slate-950/60 text-slate-400">
                      <th className="p-3">
                        <input
                          type="checkbox"
                          aria-label="Select all visible rows"
                          checked={allVisibleSelected}
                          onChange={toggleSelectAllVisible}
                        />
                      </th>
                      <th className="p-3">Reference / Party</th>
                      <th className="p-3">Status</th>
                      <th className="p-3 text-right">Ledger</th>
                      <th className="p-3 text-right">Variance</th>
                      <th className="p-3">Masked Account</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {filteredRecords.map((rec) => {
                      const isSelected = selectedIds.has(rec.id);
                      const isActive = activeRecord?.id === rec.id;
                      return (
                        <tr
                          key={rec.id}
                          onClick={() => setActiveRecordId(rec.id)}
                          className={`transition cursor-pointer ${
                            isActive
                              ? "bg-indigo-500/10"
                              : "hover:bg-slate-800/40"
                          }`}
                        >
                          <td
                            className="p-3"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleSelectRow(rec.id)}
                            />
                          </td>
                          <td className="p-3">
                            <div className="font-mono font-semibold text-white">
                              {rec.referenceCode}
                            </div>
                            <div className="text-slate-400 truncate max-w-[210px]">
                              {rec.counterparty}
                            </div>
                          </td>
                          <td className="p-3">
                            <span
                              className={`inline-block rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${getStatusBadgeStyle(
                                rec.status
                              )}`}
                            >
                              {rec.status}
                            </span>
                          </td>
                          <td className="p-3 text-right font-mono text-slate-200">
                            {formatMoney(rec.ledgerAmount, rec.currency)}
                          </td>
                          <td
                            className={`p-3 text-right font-mono font-semibold ${
                              rec.varianceAmount < 0
                                ? "text-rose-300"
                                : rec.varianceAmount > 0
                                ? "text-emerald-300"
                                : "text-slate-500"
                            }`}
                          >
                            {formatMoney(rec.varianceAmount, rec.currency)}
                          </td>
                          <td className="p-3 font-mono text-slate-300">
                            {maskBankAccount(rec.sensitive.rawBankAccount, role)}
                          </td>
                        </tr>
                      );
                    })}
                    {filteredRecords.length === 0 && (
                      <tr>
                        <td
                          colSpan={6}
                          className="p-8 text-center text-slate-500"
                        >
                          No ledger records match the active filter set.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </PanelErrorBoundary>
          </div>
          <aside className="lg:col-span-4 space-y-6">
            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                Exception Inspector
              </h2>
              {activeRecord ? (
                <div className="mt-3 space-y-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-sm font-bold text-white">
                      {activeRecord.referenceCode}
                    </span>
                    <span className="text-slate-400">
                      {activeRecord.costCenter}
                    </span>
                  </div>
                  <p className="text-slate-300">{activeRecord.counterparty}</p>
                  <div className="rounded-xl border border-slate-800 bg-slate-950 p-3 space-y-1.5">
                    <div className="flex justify-between">
                      <span className="text-slate-400">Ledger Leg:</span>
                      <span className="font-mono">
                        {formatMoney(
                          activeRecord.ledgerAmount,
                          activeRecord.currency
                        )}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Settlement Leg:</span>
                      <span className="font-mono">
                        {formatMoney(
                          activeRecord.settlementAmount,
                          activeRecord.currency
                        )}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Bank Account:</span>
                      <span className="font-mono text-amber-200">
                        {maskBankAccount(
                          activeRecord.sensitive.rawBankAccount,
                          role
                        )}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Tax / PAN ID:</span>
                      <span className="font-mono text-amber-200">
                        {maskTaxId(activeRecord.sensitive.rawTaxId, role)}
                      </span>
                    </div>
                  </div>
                  <p className="text-slate-400">
                    {describeStateSummary(activeRecord)}
                  </p>
                </div>
              ) : (
                <p className="mt-3 text-xs text-slate-500">
                  Select a row to inspect lifecycle metadata.
                </p>
              )}
            </div>

            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                  Structured Client Telemetry
                </h2>
                <button
                  type="button"
                  onClick={() => setSimulateCrash((v) => !v)}
                  className="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[11px] text-rose-300 hover:bg-rose-500/20 cursor-pointer"
                >
                  {simulateCrash ? "Restore Grid" : "Test Boundary"}
                </button>
              </div>
              <div className="mt-3 space-y-2 max-h-56 overflow-y-auto">
                {telemetry.map((t) => (
                  <div
                    key={t.id}
                    className="rounded-lg border border-slate-800 bg-slate-950 p-2 text-[11px] font-mono"
                  >
                    <div className="flex justify-between text-emerald-300">
                      <span>{t.event}</span>
                      <span className="text-slate-500">
                        {t.durationMs !== undefined
                          ? `${t.durationMs}ms • `
                          : ""}
                        {t.ts}
                      </span>
                    </div>
                    <div className="mt-0.5 text-slate-400 break-all">
                      {t.detail}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}