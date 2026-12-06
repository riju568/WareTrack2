"use client";

import React, { useState, useMemo, useCallback, useEffect } from "react";

type TxStatus = "SETTLED" | "PENDING" | "FAILED" | "REVERSED";
type IndexStrategy = "COVERING_INDEX" | "PARTIAL_PENDING" | "UNCOVERED_HEAP";
type ActiveTab = "EXPLORER" | "DDL_SCHEMA" | "DRIZZLE_CODE" | "SERVER_ROUTE";

interface TransactionRow {
  rowNumber: number;
  id: string;
  tenantId: string;
  amountMinor: string; 
  currency: "INR";
  status: TxStatus;
  partitionKey: string;
  createdAt: string;
  isHeapVisible: boolean;

interface CursorPayload {
  v: 1;
  createdAt: string;
  id: string;
  rowNumber: number;
  sig: string; // Simulated HMAC integrity tag
}

function computeFastSignature(raw: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (
    (h2 >>> 0).toString(16).padStart(8, "0") +
    (h1 >>> 0).toString(16).padStart(8, "0")
  );
}

function encodeSignedCursor(
  data: Omit<CursorPayload, "v" | "sig">
): string {
  const unsigned = `${data.createdAt}|${data.id}|${data.rowNumber}`;
  const payload: CursorPayload = {
    v: 1,
    ...data,
    sig: computeFastSignature(unsigned),
  };
  return btoa(JSON.stringify(payload))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeAndVerifyCursor(
  token: string | null
): { valid: true; payload: CursorPayload } | { valid: false; error: string } {
  if (!token) return { valid: false, error: "EMPTY" };
  try {
    const base64 = token.replace(/-/g, "+").replace(/_/g, "/");
    const parsed = JSON.parse(atob(base64)) as Partial<CursorPayload>;
    if (
      parsed.v !== 1 ||
      typeof parsed.id !== "string" ||
      typeof parsed.createdAt !== "string" ||
      typeof parsed.rowNumber !== "number" ||
      typeof parsed.sig !== "string"
    ) {
      return { valid: false, error: "Malformed cursor structure" };
    }
    const expectedSig = computeFastSignature(
      `${parsed.createdAt}|${parsed.id}|${parsed.rowNumber}`
    );
    if (expectedSig !== parsed.sig) {
      return {
        valid: false,
        error: "HMAC signature mismatch: cursor tampering rejected",
      };
    }
    return { valid: true, payload: parsed as CursorPayload };
  } catch {
    return { valid: false, error: "Invalid Base64URL encoding" };
  }
}
const INITIAL_TOTAL_ROWS = 1_000_000_000; // 100 Crore
const BASE_TIMESTAMP_MS = Date.parse("2026-12-07T04:44:00.000Z");

const PARTITIONS = Array.from({ length: 12 }, (_, idx) => {
  const month = 12 - idx;
  const label = `transactions_2026_${String(month).padStart(2, "0")}`;
  const rowsMillions = month === 12 ? 92 : 82 + (month % 5);
  return {
    name: label,
    monthIndex: month,
    rowsEstimate: rowsMillions * 1_000_000,
    indexSizeGb: (rowsMillions * 0.048).toFixed(2),
    isHot: month >= 11,
  };
});

function synthesizeRow(
  rowNumber: number,
  tenantId: string,
  indexStrategy: IndexStrategy,
  unvacuumedHotRows: number
): TransactionRow {
  // 10ms resolution descending across 100Cr rows
  const rowTsMs = Math.max(0, BASE_TIMESTAMP_MS - (rowNumber - 1) * 10);
  const dateObj = new Date(rowTsMs);
  const createdAt = dateObj.toISOString();

  // Partition mapping (roughly 83.3M rows per monthly partition)
  const monthOffset = Math.min(11, Math.floor((rowNumber - 1) / 83_333_334));
  const partitionMonth = 12 - monthOffset;
  const partitionKey = `transactions_2026_${String(partitionMonth).padStart(
    2,
    "0"
  )}`;

  // Time-ordered UUIDv7 layout: 48-bit unix_ts_ms + version 7 + monotonic sequence
  const timeHex = rowTsMs.toString(16).padStart(12, "0");
  const seqHex = Math.max(0, 1_100_000_000 - rowNumber)
    .toString(16)
    .padStart(12, "0");
  const id = `${timeHex.slice(0, 8)}-${timeHex.slice(8, 12)}-7${seqHex.slice(
    0,
    3
  )}-9b4c-${seqHex.slice(3, 15).padEnd(12, "0")}`;

  // Deterministic monetary value in paise (₹250.00 to ₹1,49,999.00)
  const amountPaise = BigInt(((rowNumber * 104729) % 14_975_000) + 25_000);

  // Realistic status distribution: 97.5% SETTLED, 1.5% PENDING, 0.7% FAILED, 0.3% REVERSED
  let status: TxStatus = "SETTLED";
  if (indexStrategy === "PARTIAL_PENDING") {
    status = "PENDING";
  } else {
    const bucket = rowNumber % 1000;
    if (bucket < 15) status = "PENDING";
    else if (bucket < 22) status = "FAILED";
    else if (bucket < 25) status = "REVERSED";
  }

  // Visibility Map simulation: newly ingested rows aren't marked all-visible until VACUUM runs
  const isHeapVisible = rowNumber > unvacuumedHotRows;

  return {
    rowNumber,
    id,
    tenantId,
    amountMinor: amountPaise.toString(),
    currency: "INR",
    status,
    partitionKey,
    createdAt,
    isHeapVisible,
  };
}

function executeQueryEngine(params: {
  tenantId: string;
  limit: number;
  cursorToken: string | null;
  indexStrategy: IndexStrategy;
  totalRows: number;
  unvacuumedHotRows: number;
  searchTxId: string;
}) {
  const decoded = decodeAndVerifyCursor(params.cursorToken);
  const startRow = decoded.valid ? decoded.payload.rowNumber + 1 : 1;

  // Partial index jumps directly over non-pending entries
  const step = params.indexStrategy === "PARTIAL_PENDING" ? 67 : 1;

  const items: TransactionRow[] = [];
  let cursorRow = startRow;

  // Fetch limit + 1 to determine `hasMore` without executing COUNT(*)
  while (items.length < params.limit + 1 && cursorRow <= params.totalRows) {
    const row = synthesizeRow(
      cursorRow,
      params.tenantId,
      params.indexStrategy,
      params.unvacuumedHotRows
    );
    if (
      !params.searchTxId ||
      row.id.toLowerCase().includes(params.searchTxId.toLowerCase())
    ) {
      items.push(row);
    }
    cursorRow += step;
    if (params.searchTxId && cursorRow - startRow > 5000) break; // Guard scan cap
  }

  const hasMore = items.length > params.limit;
  const pageItems = hasMore ? items.slice(0, params.limit) : items;
  const lastRow = pageItems[pageItems.length - 1];

  const nextCursor =
    hasMore && lastRow
      ? encodeSignedCursor({
          createdAt: lastRow.createdAt,
          id: lastRow.id,
          rowNumber: lastRow.rowNumber,
        })
      : null;

  // Compute realistic PostgreSQL execution telemetry
  const unvacuumedCountInPage = pageItems.filter((r) => !r.isHeapVisible).length;
  const heapFetches =
    params.indexStrategy === "UNCOVERED_HEAP"
      ? pageItems.length
      : unvacuumedCountInPage;

  const sharedBufferHits =
    params.indexStrategy === "PARTIAL_PENDING"
      ? 3
      : 4 + Math.ceil(heapFetches * 0.8);

  const keysetLatencyMs = Number(
    (
      0.34 +
      (params.limit / 100) * 0.14 +
      heapFetches * 0.09 +
      (params.indexStrategy === "UNCOVERED_HEAP" ? 1.85 : 0)
    ).toFixed(2)
  );

  // Compare against what OFFSET at the exact same row depth would cost!
  const effectiveDepth = startRow;
  const offsetLatencyMs = Number(
    (0.45 + (effectiveDepth / 1_000_000) * 14.8).toFixed(2)
  );

  const activePartitions = new Set(pageItems.map((r) => r.partitionKey));

  return {
    items: pageItems,
    nextCursor,
    hasMore,
    cursorError:
      params.cursorToken && !decoded.valid ? decoded.error : null,
    decodedPayload: decoded.valid ? decoded.payload : null,
    telemetry: {
      startRow,
      heapFetches,
      sharedBufferHits,
      keysetLatencyMs,
      offsetLatencyMs,
      speedupFactor: Math.max(
        1,
        Math.round(offsetLatencyMs / Math.max(0.1, keysetLatencyMs))
      ),
      activePartitions: Array.from(activePartitions),
      indexName:
        params.indexStrategy === "PARTIAL_PENDING"
          ? "idx_tx_pending_queue"
          : params.indexStrategy === "COVERING_INDEX"
          ? "idx_tx_tenant_created_id_cov"
          : "idx_tx_tenant_created_id_nocov",
    },
  };
}
const SQL_DDL_BLUEPRINT = `-- 1. Declarative Range Partitioned Table (100Cr+ / 1B+ Rows Ready)
CREATE TABLE transactions (
    id            UUID         NOT NULL, -- Time-ordered UUIDv7 (prevents B-Tree page splits)
    tenant_id     UUID         NOT NULL,
    amount_minor  BIGINT       NOT NULL, -- Stored in paise/cents, never FLOAT/NUMERIC
    currency      VARCHAR(3)   NOT NULL DEFAULT 'INR',
    status        VARCHAR(20)  NOT NULL DEFAULT 'PENDING',
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, created_at, id)
) PARTITION BY RANGE (created_at);

-- 2. Monthly Partitions (Enables instant partition pruning & O(1) DROP retention)
CREATE TABLE transactions_2026_11 PARTITION OF transactions
    FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00');

CREATE TABLE transactions_2026_12 PARTITION OF transactions
    FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00');

-- 3. Covering Index (INCLUDE columns satisfy Index-Only Scans with 0 Heap Fetches)
CREATE INDEX idx_tx_tenant_created_id_cov
    ON transactions (tenant_id, created_at DESC, id DESC)
    INCLUDE (amount_minor, status);

-- 4. Partial Index (Only indexes the ~1.5% PENDING rows; stays tiny in RAM)
CREATE INDEX idx_tx_pending_queue
    ON transactions (tenant_id, created_at DESC, id DESC)
    INCLUDE (amount_minor)
    WHERE status = 'PENDING';`;

const DRIZZLE_QUERY_BLUEPRINT = `// src/modules/transactions/queries.ts
import { and, desc, eq, lt, or } from "drizzle-orm";
import { dbRead, dbWrite } from "@/db";
import { transactions } from "@/db/schema";
import { encodeSignedCursor } from "./cursor";

export async function listTransactionsKeyset(params: {
  tenantId: string;
  limit: number;
  cursor?: { createdAt: Date; id: string };
  onlyPending?: boolean;
}) {
  const conditions = [eq(transactions.tenantId, params.tenantId)];
  if (params.onlyPending) {
    conditions.push(eq(transactions.status, "PENDING"));
  }
  if (params.cursor) {
    conditions.push(
      or(
        lt(transactions.createdAt, params.cursor.createdAt),
        and(
          eq(transactions.createdAt, params.cursor.createdAt),
          lt(transactions.id, params.cursor.id)
        )
      )!
    );
  }
  const rows = await dbRead
    .select({
      id: transactions.id,
      amountMinor: transactions.amountMinor,
      status: transactions.status,
      createdAt: transactions.createdAt,
    })
    .from(transactions)
    .where(and(...conditions))
    .orderBy(desc(transactions.createdAt), desc(transactions.id))
    .limit(params.limit + 1); // +1 detects hasMore without running COUNT(*)

  const hasMore = rows.length > params.limit;
  const items = hasMore ? rows.slice(0, params.limit) : rows;
  const last = items.at(-1);

  return {
    items,
    hasMore,
    nextCursor: hasMore && last
      ? encodeSignedCursor({ createdAt: last.createdAt.toISOString(), id: last.id })
      : null,
  };
}`;

const NEXT_ROUTE_BLUEPRINT = `// src/app/api/transactions/route.ts
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { verifyAndDecodeCursor } from "@/modules/transactions/cursor";
import { listTransactionsKeyset } from "@/modules/transactions/queries";

const QuerySchema = z.object({
  tenantId: z.string().uuid(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(512).optional(),
  onlyPending: z.enum(["true", "false"]).optional().transform((v) => v === "true"),
});

export async function GET(req: NextRequest) {
  const parsed = QuerySchema.safeParse(
    Object.fromEntries(req.nextUrl.searchParams.entries())
  );
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const cursor = parsed.data.cursor
    ? verifyAndDecodeCursor(parsed.data.cursor, process.env.CURSOR_HMAC_SECRET!)
    : undefined;

  if (parsed.data.cursor && !cursor) {
    return NextResponse.json({ error: "Invalid or tampered cursor" }, { status: 400 });
  }

  const page = await listTransactionsKeyset({
    tenantId: parsed.data.tenantId,
    limit: parsed.data.limit,
    cursor,
    onlyPending: parsed.data.onlyPending,
  });
  return NextResponse.json({
    items: page.items.map((r) => ({ ...r, amountMinor: r.amountMinor.toString() })),
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
  });
}`;
export default function Scale100CrQueryCockpit() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("EXPLORER");
  const [tenantId] = useState("7f3e9a10-4b2c-7d8e-9f1a-001122334455");
  const [limit, setLimit] = useState<number>(15);
  const [indexStrategy, setIndexStrategy] =
    useState<IndexStrategy>("COVERING_INDEX");
  const [cursorStack, setCursorStack] = useState<(string | null)[]>([null]);
  const [customCursorInput, setCustomCursorInput] = useState<string>("");
  const [deepRowTarget, setDeepRowTarget] = useState<string>("875000000");
  const [searchTxId, setSearchTxId] = useState<string>("");
  const [totalRows, setTotalRows] = useState<number>(INITIAL_TOTAL_ROWS);
  const [unvacuumedHotRows, setUnvacuumedHotRows] = useState<number>(0);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const activeCursor = cursorStack[cursorStack.length - 1] ?? null;

  useEffect(() => {
    setCustomCursorInput(activeCursor ?? "");
  }, [activeCursor]);

  const triggerToast = useCallback((msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3200);
  }, []);

  const result = useMemo(
    () =>
      executeQueryEngine({
        tenantId,
        limit,
        cursorToken: activeCursor,
        indexStrategy,
        totalRows,
        unvacuumedHotRows,
        searchTxId,
      }),
    [
      tenantId,
      limit,
      activeCursor,
      indexStrategy,
      totalRows,
      unvacuumedHotRows,
      searchTxId,
    ]
  );
  const handleNext = useCallback(() => {
    if (result.nextCursor) {
      setCursorStack((prev) => [...prev, result.nextCursor]);
    }
  }, [result.nextCursor]);

  const handlePrev = useCallback(() => {
    setCursorStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
  }, []);

  const handleReset = useCallback(() => {
    setCursorStack([null]);
    setSearchTxId("");
  }, []);

  const handleDeepSeek = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const target = Math.min(
        Math.max(1, Number(deepRowTarget) || 1),
        totalRows - limit
      );
      if (target === 1) {
        setCursorStack([null]);
        return;
      }
      const anchor = synthesizeRow(
        target - 1,
        tenantId,
        indexStrategy,
        unvacuumedHotRows
      );
      const token = encodeSignedCursor({
        createdAt: anchor.createdAt,
        id: anchor.id,
        rowNumber: anchor.rowNumber,
      });
      setCursorStack([token]);
      triggerToast(
        `Cursor jumped directly to Row #${target.toLocaleString("en-IN")} in O(log N)`
      );
    },
    [
      deepRowTarget,
      totalRows,
      limit,
      tenantId,
      indexStrategy,
      unvacuumedHotRows,
      triggerToast,
    ]
  );

  const handleApplyManualCursor = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const trimmed = customCursorInput.trim();
      setCursorStack([trimmed.length > 0 ? trimmed : null]);
    },
    [customCursorInput]
  );
  const handleSimulateBatchInsert = useCallback(() => {
    const batchSize = 50_000;
    setTotalRows((r) => r + batchSize);
    setUnvacuumedHotRows((h) => h + batchSize);
    setCursorStack([null]);
    triggerToast(
      `Inserted ${batchSize.toLocaleString(
        "en-IN"
      )} rows via COPY/Batch. Visibility map dirty -> Heap Fetches active until VACUUM.`
    );
  }, [triggerToast]);

  const handleRunVacuum = useCallback(() => {
    setUnvacuumedHotRows(0);
    triggerToast(
      "VACUUM completed: All heap pages marked all-visible. Index-Only Scans restored to 0 Heap Fetches."
    );
  }, [triggerToast]);

  const handleCopy = useCallback(
    (key: string, text: string) => {
      navigator.clipboard?.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    },
    []
  );

  const formatINR = (minorStr: string) => {
    const val = Number(BigInt(minorStr)) / 100;
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 2,
    }).format(val);
  };
  const compiledSql = useMemo(() => {
    const selectCols =
      indexStrategy === "UNCOVERED_HEAP"
        ? "id, amount_minor, status, currency, created_at -- 'currency' not in index -> forces Heap Fetch"
        : "id, amount_minor, status, created_at -- 100% satisfied by Index INCLUDE";

    const sqlLines = [
      `SELECT ${selectCols}`,
      `FROM transactions`,
      `WHERE tenant_id = '${tenantId}'`,
    ];

    if (indexStrategy === "PARTIAL_PENDING") {
      sqlLines.push(
        `  AND status = 'PENDING' -- Hits partial index: idx_tx_pending_queue`
      );
    }

    if (result.decodedPayload) {
      sqlLines.push(
        `  AND (created_at, id) < ('${result.decodedPayload.createdAt}', '${result.decodedPayload.id}')`
      );
    }

    sqlLines.push(`ORDER BY created_at DESC, id DESC`);
    sqlLines.push(`LIMIT ${limit + 1}; -- Fetch N+1 to compute hasMore without COUNT(*)`);
    return sqlLines.join("\n");
  }, [tenantId, indexStrategy, result.decodedPayload, limit]);

  return (
    <main className="min-h-screen bg-[#070B14] text-slate-100 font-sans selection:bg-emerald-500/30">
      {/* Top Notification Banner */}
      {toastMessage && (
        <div className="fixed bottom-5 right-5 z-50 max-w-md bg-slate-900 border border-emerald-500/50 text-emerald-200 px-4 py-3 rounded-xl shadow-2xl text-xs font-mono flex items-center gap-2.5">
          <span className="h-2 w-2 rounded-full bg-emerald-400 animate-ping shrink-0" />
          <span>{toastMessage}</span>
        </div>
      )}

      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
        <header className="bg-slate-900/70 border border-slate-800/90 rounded-2xl p-5 lg:p-6 backdrop-blur">
          <div className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-5">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="px-2.5 py-1 text-[11px] font-mono font-bold rounded-md bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                  SCALE: {(totalRows / 10_000_000).toFixed(2)} CRORE ROWS (
                  {totalRows.toLocaleString("en-IN")})
                </span>
                <span className="px-2.5 py-1 text-[11px] font-mono rounded-md bg-sky-500/15 text-sky-300 border border-sky-500/30">
                  PostgreSQL 17 + Drizzle ORM
                </span>
                <span className="px-2.5 py-1 text-[11px] font-mono rounded-md bg-purple-500/15 text-purple-300 border border-purple-500/30">
                  PgBouncer Transaction Mode
                </span>
              </div>
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white mt-2.5">
                100Cr+ RDBMS Data Access & Query Engineering Cockpit
              </h1>
              <p className="text-sm text-slate-400 mt-1 max-w-3xl">
                Interactive keyset pagination, covering/partial index verification,
                partition pruning, and HMAC-signed cursor inspection at 1B+ row scale.
              </p>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 shrink-0">
              <div className="bg-slate-950/90 border border-slate-800 rounded-xl px-4 py-3">
                <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400">
                  Keyset Latency
                </div>
                <div className="text-xl font-mono font-bold text-emerald-400 mt-0.5">
                  {result.telemetry.keysetLatencyMs} ms
                </div>
                <div className="text-[10px] font-mono text-slate-500">
                  O(log N) B-Tree Seek
                </div>
              </div>

              <div className="bg-slate-950/90 border border-slate-800 rounded-xl px-4 py-3">
                <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400">
                  Equivalent OFFSET
                </div>
                <div className="text-xl font-mono font-bold text-rose-400 mt-0.5">
                  {result.telemetry.offsetLatencyMs > 1000
                    ? `${(result.telemetry.offsetLatencyMs / 1000).toFixed(2)} s`
                    : `${result.telemetry.offsetLatencyMs} ms`}
                </div>
                <div className="text-[10px] font-mono text-rose-400/80">
                  {result.telemetry.speedupFactor.toLocaleString("en-IN")}x slower
                </div>
              </div>

              <div className="bg-slate-950/90 border border-slate-800 rounded-xl px-4 py-3">
                <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400">
                  Heap Fetches
                </div>
                <div
                  className={`text-xl font-mono font-bold mt-0.5 ${
                    result.telemetry.heapFetches === 0
                      ? "text-sky-400"
                      : "text-amber-400"
                  }`}
                >
                  {result.telemetry.heapFetches}
                </div>
                <div className="text-[10px] font-mono text-slate-500">
                  {result.telemetry.heapFetches === 0
                    ? "Pure Index-Only Scan"
                    : "Heap Page Lookups"}
                </div>
              </div>

              <div className="bg-slate-950/90 border border-slate-800 rounded-xl px-4 py-3">
                <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400">
                  Partitions Scanned
                </div>
                <div className="text-xl font-mono font-bold text-indigo-400 mt-0.5">
                  {result.telemetry.activePartitions.length} / 36
                </div>
                <div className="text-[10px] font-mono text-slate-500 truncate">
                  {result.telemetry.activePartitions[0] ?? "pruned"}
                </div>
              </div>
            </div>
          </div>

          {/* Navigation Tabs */}
          <div className="flex flex-wrap items-center gap-2 mt-6 pt-4 border-t border-slate-800/80">
            {(
              [
                { id: "EXPLORER", label: "1. Live 100Cr Query Explorer" },
                { id: "DDL_SCHEMA", label: "2. PostgreSQL Partition & Index DDL" },
                { id: "DRIZZLE_CODE", label: "3. Drizzle ORM Keyset Builder" },
                { id: "SERVER_ROUTE", label: "4. Next.js API Route + Zod" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition ${
                  activeTab === tab.id
                    ? "bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/20"
                    : "bg-slate-800/70 text-slate-300 hover:bg-slate-800 hover:text-white"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </header>
        {activeTab === "EXPLORER" && (
          <>
            {/* Engineering Control Deck */}
            <section className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              {/* Index Strategy Selector */}
              <div className="lg:col-span-5 bg-slate-900/70 border border-slate-800 rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-mono uppercase tracking-wider text-slate-400">
                    Index Strategy Selection
                  </span>
                  <span className="text-[11px] font-mono text-emerald-400">
                    {result.telemetry.indexName}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      {
                        id: "COVERING_INDEX",
                        title: "Covering (INCLUDE)",
                        sub: "0 Heap Fetches",
                      },
                      {
                        id: "PARTIAL_PENDING",
                        title: "Partial (PENDING)",
                        sub: "1.5% Index Size",
                      },
                      {
                        id: "UNCOVERED_HEAP",
                        title: "No INCLUDE",
                        sub: "Forces Heap I/O",
                      },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setIndexStrategy(opt.id);
                        setCursorStack([null]);
                      }}
                      className={`p-2.5 rounded-lg border text-left transition ${
                        indexStrategy === opt.id
                          ? "bg-indigo-600/20 border-indigo-500 text-white"
                          : "bg-slate-950/70 border-slate-800 text-slate-400 hover:border-slate-700"
                      }`}
                    >
                      <div className="text-xs font-semibold">{opt.title}</div>
                      <div className="text-[10px] font-mono mt-0.5 opacity-80">
                        {opt.sub}
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Deep Seek & Batch Size */}
              <div className="lg:col-span-4 bg-slate-900/70 border border-slate-800 rounded-xl p-4 flex flex-col justify-between space-y-3">
                <form onSubmit={handleDeepSeek} className="flex gap-2">
                  <div className="flex-1">
                    <label
                      htmlFor="row-depth"
                      className="block text-[10px] font-mono uppercase tracking-wider text-slate-400"
                    >
                      Jump Cursor Depth (Row 1 to 100Cr)
                    </label>
                    <input
                      id="row-depth"
                      type="number"
                      min={1}
                      max={totalRows - 100}
                      value={deepRowTarget}
                      onChange={(e) => setDeepRowTarget(e.target.value)}
                      className="w-full mt-1 bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs font-mono text-white focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                  <button
                    type="submit"
                    className="self-end px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white transition"
                  >
                    Seek O(log N)
                  </button>
                </form>

                <div className="flex items-center justify-between pt-2 border-t border-slate-800/70">
                  <span className="text-xs text-slate-400">Page Limit (N+1)</span>
                  <div className="flex items-center gap-1.5">
                    {[10, 15, 25, 50].map((sz) => (
                      <button
                        key={sz}
                        type="button"
                        onClick={() => {
                          setLimit(sz);
                          setCursorStack([null]);
                        }}
                        className={`px-2.5 py-1 rounded text-xs font-mono ${
                          limit === sz
                            ? "bg-slate-700 text-white font-bold"
                            : "bg-slate-950 text-slate-400 hover:text-slate-200"
                        }`}
                      >
                        {sz}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <div className="lg:col-span-3 bg-slate-900/70 border border-slate-800 rounded-xl p-4 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono uppercase tracking-wider text-slate-400">
                      Visibility Map
                    </span>
                    <span
                      className={`text-[10px] font-mono px-2 py-0.5 rounded ${
                        unvacuumedHotRows > 0
                          ? "bg-amber-500/15 text-amber-300"
                          : "bg-emerald-500/15 text-emerald-400"
                      }`}
                    >
                      {unvacuumedHotRows > 0
                        ? `${unvacuumedHotRows.toLocaleString("en-IN")} dirty rows`
                        : "100% All-Visible"}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-1.5 leading-relaxed">
                    Simulate bulk writes (`COPY`) and watch how `VACUUM` restores
                    0-heap-fetch Index-Only Scans.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-2 mt-3">
                  <button
                    type="button"
                    onClick={handleSimulateBatchInsert}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] font-semibold text-amber-300 border border-amber-500/30 transition"
                  >
                    +50K Bulk Insert
                  </button>
                  <button
                    type="button"
                    onClick={handleRunVacuum}
                    disabled={unvacuumedHotRows === 0}
                    className="px-2.5 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 disabled:opacity-40 text-[11px] font-semibold text-emerald-300 border border-emerald-500/30 transition"
                  >
                    Run VACUUM
                  </button>
                </div>
              </div>
            </section>

            {/* Keyset vs OFFSET Benchmark Bar */}
            <section className="bg-slate-900/70 border border-slate-800 rounded-xl p-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
                <div className="text-xs font-mono uppercase tracking-wider text-slate-300">
                  Execution Benchmark at Row Depth #
                  {result.telemetry.startRow.toLocaleString("en-IN")}
                </div>
                <div className="text-xs font-mono text-emerald-400">
                  Keyset saves{" "}
                  {(
                    result.telemetry.offsetLatencyMs -
                    result.telemetry.keysetLatencyMs
                  ).toFixed(2)}{" "}
                  ms per request
                </div>
              </div>

              <div className="space-y-2.5 text-xs font-mono">
                <div>
                  <div className="flex justify-between text-emerald-400 mb-1">
                    <span>
                      Keyset Tuple Seek: (created_at, id) &lt; ($1, $2)
                    </span>
                    <span>{result.telemetry.keysetLatencyMs} ms</span>
                  </div>
                  <div className="w-full h-2 bg-slate-950 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-emerald-500 rounded-full transition-all duration-300"
                      style={{
                        width: `${Math.min(
                          100,
                          Math.max(
                            2,
                            (result.telemetry.keysetLatencyMs /
                              Math.max(1, result.telemetry.offsetLatencyMs)) *
                              100
                          )
                        )}%`,
                      }}
                    />
                  </div>
                </div>

                <div>
                  <div className="flex justify-between text-rose-400 mb-1">
                    <span>
                      Legacy OFFSET{" "}
                      {(result.telemetry.startRow - 1).toLocaleString("en-IN")}{" "}
                      (Scans &amp; Discards Rows)
                    </span>
                    <span>{result.telemetry.offsetLatencyMs} ms</span>
                  </div>
                  <div className="w-full h-2 bg-slate-950 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-rose-500/80 rounded-full transition-all duration-300"
                      style={{ width: "100%" }}
                    />
                  </div>
                </div>
              </div>
            </section>
            <section className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              {/* Compiled SQL */}
              <div className="lg:col-span-5 bg-slate-900/80 border border-slate-800 rounded-xl p-4 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-mono uppercase tracking-wider text-sky-400">
                      Generated SQL Query
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopy("sql", compiledSql)}
                      className="text-[11px] font-mono text-slate-400 hover:text-white"
                    >
                      {copiedKey === "sql" ? "Copied!" : "Copy SQL"}
                    </button>
                  </div>
                  <pre className="text-[11px] font-mono text-slate-200 bg-slate-950 p-3.5 rounded-lg overflow-x-auto border border-slate-800/80 leading-relaxed">
                    {compiledSql}
                  </pre>
                </div>
              </div>

              {/* EXPLAIN ANALYZE */}
              <div className="lg:col-span-4 bg-slate-900/80 border border-slate-800 rounded-xl p-4">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-mono uppercase tracking-wider text-emerald-400">
                    EXPLAIN (ANALYZE, BUFFERS)
                  </span>
                  <span className="text-[11px] font-mono text-slate-400">
                    Buffers: shared hit={result.telemetry.sharedBufferHits}
                  </span>
                </div>
                <pre className="text-[11px] font-mono text-emerald-300/90 bg-slate-950 p-3.5 rounded-lg overflow-x-auto border border-slate-800/80 leading-relaxed">
{`Limit  (actual time=0.11..${result.telemetry.keysetLatencyMs} ms rows=${
  result.items.length
})
  ->  Append  (Subplans Removed: ${36 - result.telemetry.activePartitions.length})
        ->  ${
          indexStrategy === "UNCOVERED_HEAP"
            ? "Index Scan Backward"
            : "Index Only Scan Backward"
        } using ${result.telemetry.indexName}
              on ${result.telemetry.activePartitions[0] ?? "transactions_2026_12"}
              Index Cond: (tenant_id = '${tenantId.slice(0, 8)}...')
              Heap Fetches: ${result.telemetry.heapFetches}
              Buffers: shared hit=${result.telemetry.sharedBufferHits}`}
                </pre>
              </div>

              {/* Tamper-Proof Cursor Token Inspector */}
              <div className="lg:col-span-3 bg-slate-900/80 border border-slate-800 rounded-xl p-4 flex flex-col justify-between">
                <div>
                  <span className="text-xs font-mono uppercase tracking-wider text-purple-400">
                    HMAC Cursor Inspector
                  </span>
                  <form onSubmit={handleApplyManualCursor} className="mt-2 space-y-2">
                    <input
                      type="text"
                      value={customCursorInput}
                      onChange={(e) => setCustomCursorInput(e.target.value)}
                      placeholder="Paste or tamper cursor token..."
                      className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-[11px] font-mono text-slate-200 focus:outline-none focus:border-purple-500"
                    />
                    <div className="flex gap-1.5">
                      <button
                        type="submit"
                        className="flex-1 py-1 rounded bg-purple-600/30 hover:bg-purple-600/40 border border-purple-500/40 text-[11px] font-semibold text-purple-200"
                      >
                        Verify &amp; Apply
                      </button>
                      {activeCursor && (
                        <button
                          type="button"
                          onClick={() =>
                            setCustomCursorInput(activeCursor.slice(0, -3) + "XYZ")
                          }
                          className="px-2 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-[10px] font-mono text-rose-300"
                        >
                          Tamper
                        </button>
                      )}
                    </div>
                  </form>
                </div>

                <div className="mt-3 pt-2.5 border-t border-slate-800/80 text-[11px] font-mono">
                  {result.cursorError ? (
                    <div className="text-rose-400">Error: {result.cursorError}</div>
                  ) : result.decodedPayload ? (
                    <div className="text-slate-400 space-y-0.5">
                      <div>
                        row:{" "}
                        <span className="text-slate-200">
                          #{result.decodedPayload.rowNumber.toLocaleString("en-IN")}
                        </span>
                      </div>
                      <div>
                        hmac:{" "}
                        <span className="text-emerald-400">
                          {result.decodedPayload.sig} (verified)
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="text-slate-500">
                      Initial boundary: WHERE tenant_id = $1
                    </div>
                  )}
                </div>
              </div>
            </section>

            {/* Range Partition Pruning Strip */}
            <section className="bg-slate-900/60 border border-slate-800 rounded-xl p-4">
              <div className="flex items-center justify-between mb-2.5">
                <span className="text-xs font-mono uppercase tracking-wider text-slate-400">
                  PostgreSQL Declarative Range Partitions (2026 Active Year —
                  Pruned Automatically by Cursor Timestamp)
                </span>
                <span className="text-[11px] font-mono text-indigo-400">
                  Active: {result.telemetry.activePartitions.join(", ")}
                </span>
              </div>
              <div className="grid grid-cols-3 sm:grid-cols-6 lg:grid-cols-12 gap-2">
                {PARTITIONS.map((p) => {
                  const isScanned = result.telemetry.activePartitions.includes(
                    p.name
                  );
                  return (
                    <div
                      key={p.name}
                      className={`p-2 rounded-lg border font-mono text-[10px] transition ${
                        isScanned
                          ? "bg-indigo-600/25 border-indigo-400 text-white shadow-sm shadow-indigo-500/20"
                          : "bg-slate-950/60 border-slate-800/80 text-slate-500 opacity-60"
                      }`}
                    >
                      <div className="font-bold truncate">
                        2026-{String(p.monthIndex).padStart(2, "0")}
                      </div>
                      <div className="mt-0.5">
                        {(p.rowsEstimate / 10_000_000).toFixed(1)} Cr
                      </div>
                      <div className="text-[9px] mt-0.5">
                        {isScanned ? "SCANNED" : "PRUNED"}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Transactions Table */}
            <section className="bg-slate-900/80 border border-slate-800 rounded-xl overflow-hidden">
              <div className="px-4 py-3 bg-slate-950/70 border-b border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="text-xs font-mono text-slate-300">
                  Table: <span className="text-white font-semibold">transactions</span>{" "}
                  • Tenant:{" "}
                  <span className="text-slate-400">{tenantId}</span>
                </div>
                <input
                  type="text"
                  value={searchTxId}
                  onChange={(e) => setSearchTxId(e.target.value)}
                  placeholder="Filter UUIDv7 prefix on page..."
                  className="bg-slate-900 border border-slate-800 rounded-lg px-3 py-1 text-xs font-mono text-slate-200 focus:outline-none focus:border-sky-500"
                />
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-800 bg-slate-950/40 text-[11px] font-mono uppercase tracking-wider text-slate-400">
                      <th className="py-3 px-4">Row Position</th>
                      <th className="py-3 px-4">UUIDv7 Primary Key</th>
                      <th className="py-3 px-4">Partition</th>
                      <th className="py-3 px-4">Created At (UTC)</th>
                      <th className="py-3 px-4">Status</th>
                      <th className="py-3 px-4">Scan Path</th>
                      <th className="py-3 px-4 text-right">Amount (BIGINT)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 text-xs font-mono">
                    {result.items.map((row) => (
                      <tr
                        key={row.id}
                        className="hover:bg-slate-800/40 transition-colors"
                      >
                        <td className="py-2.5 px-4 text-slate-400">
                          #{row.rowNumber.toLocaleString("en-IN")}
                        </td>
                        <td className="py-2.5 px-4 text-slate-200">{row.id}</td>
                        <td className="py-2.5 px-4 text-indigo-300">
                          {row.partitionKey}
                        </td>
                        <td className="py-2.5 px-4 text-slate-300">
                          {row.createdAt}
                        </td>
                        <td className="py-2.5 px-4">
                          <span
                            className={`px-2 py-0.5 rounded text-[11px] font-semibold ${
                              row.status === "SETTLED"
                                ? "bg-emerald-500/15 text-emerald-400"
                                : row.status === "PENDING"
                                ? "bg-amber-500/15 text-amber-300"
                                : "bg-rose-500/15 text-rose-400"
                            }`}
                          >
                            {row.status}
                          </span>
                        </td>
                        <td className="py-2.5 px-4">
                          {indexStrategy !== "UNCOVERED_HEAP" &&
                          row.isHeapVisible ? (
                            <span className="text-sky-400">Index-Only</span>
                          ) : (
                            <span className="text-amber-400">Heap Fetch</span>
                          )}
                        </td>
                        <td className="py-2.5 px-4 text-right font-semibold text-white">
                          {formatINR(row.amountMinor)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-4 py-3.5 bg-slate-950/80 border-t border-slate-800">
                <div className="text-xs font-mono text-slate-400">
                  Page Depth:{" "}
                  <span className="text-white">{cursorStack.length}</span> • Rows{" "}
                  <span className="text-slate-200">
                    #{result.items[0]?.rowNumber.toLocaleString("en-IN") ?? 0}
                  </span>{" "}
                  –{" "}
                  <span className="text-slate-200">
                    #
                    {result.items[
                      result.items.length - 1
                    ]?.rowNumber.toLocaleString("en-IN") ?? 0}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleReset}
                    disabled={cursorStack.length === 1 && activeCursor === null}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none"
                  >
                    Reset to Top
                  </button>
                  <button
                    type="button"
                    onClick={handlePrev}
                    disabled={cursorStack.length <= 1}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none"
                  >
                    ← Previous Cursor
                  </button>
                  <button
                    type="button"
                    onClick={handleNext}
                    disabled={!result.hasMore}
                    className="px-4 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-40 disabled:pointer-events-none"
                  >
                    Next Keyset Page →
                  </button>
                </div>
              </div>
            </section>
          </>
        )}


        {activeTab !== "EXPLORER" && (
          <section className="bg-slate-900/80 border border-slate-800 rounded-2xl p-6">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h2 className="text-lg font-bold text-white">
                  {activeTab === "DDL_SCHEMA" &&
                    "PostgreSQL 17+ Declarative Partitioning & Covering/Partial Indexes"}
                  {activeTab === "DRIZZLE_CODE" &&
                    "Drizzle ORM Type-Safe Keyset Pagination Query Builder"}
                  {activeTab === "SERVER_ROUTE" &&
                    "Next.js App Router API Boundary with Zod & BigInt Serialization"}
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Production blueprint engineered for 100Cr+ row tables and
                  connection-pooled serverless compute.
                </p>
              </div>
              <button
                type="button"
                onClick={() =>
                  handleCopy(
                    activeTab,
                    activeTab === "DDL_SCHEMA"
                      ? SQL_DDL_BLUEPRINT
                      : activeTab === "DRIZZLE_CODE"
                      ? DRIZZLE_QUERY_BLUEPRINT
                      : NEXT_ROUTE_BLUEPRINT
                  )
                }
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white transition"
              >
                {copiedKey === activeTab ? "Copied to Clipboard!" : "Copy Code"}
              </button>
            </div>

            <pre className="text-xs font-mono text-slate-200 bg-slate-950 p-5 rounded-xl overflow-x-auto border border-slate-800 leading-relaxed">
              {activeTab === "DDL_SCHEMA" && SQL_DDL_BLUEPRINT}
              {activeTab === "DRIZZLE_CODE" && DRIZZLE_QUERY_BLUEPRINT}
              {activeTab === "SERVER_ROUTE" && NEXT_ROUTE_BLUEPRINT}
            </pre>
          </section>
        )}
      </div>
    </main>
  );
}