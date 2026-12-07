"use client";

import React, { useState, useMemo, useCallback, useEffect } from "react";

type TxStatus = "SETTLED" | "PENDING" | "FAILED";
type IndexMode = "COVERING" | "PARTIAL_PENDING" | "NO_INCLUDE";
type AwsEndpoint = "RDS_READER_PROXY" | "RDS_WRITER_PROXY" | "S3_PARQUET_COLD";
type PanelView = "CONSOLE" | "SQL_DDL" | "DRIZZLE_TS";

interface LedgerRow {
  rowNum: number;
  id: string; 
  tenantId: string;
  amountMinor: string; 
  status: TxStatus;
  partition: string;
  createdAt: string;
  heapFetchRequired: boolean;
}

interface CursorData {
  createdAt: string;
  id: string;
  rowNum: number;
  sig: string;
}

const BASE_ROWS = 1_000_000_000; // 100 Crore
const ANCHOR_MS = Date.parse("2026-12-07T07:39:00.000Z");
const DEFAULT_TENANT = "9b8c7d6e-5f4a-7123-89ab-0fedcba98765";

function signSync(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

async function signSha256Hex(input: string): Promise<string> {
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    const encoded = new TextEncoder().encode(input);
    const buf = await globalThis.crypto.subtle.digest("SHA-256", encoded);
    return Array.from(new Uint8Array(buf))
      .slice(0, 6)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return signSync(input);
}

function encodeCursor(item: Omit<CursorData, "sig">, sig: string): string {
  const json = JSON.stringify({ ...item, sig });
  return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(token: string | null): CursorData | null {
  if (!token) return null;
  try {
    const norm = token.replace(/-/g, "+").replace(/_/g, "/");
    const parsed = JSON.parse(atob(norm)) as Partial<CursorData>;
    if (
      typeof parsed.id === "string" &&
      typeof parsed.createdAt === "string" &&
      typeof parsed.rowNum === "number" &&
      typeof parsed.sig === "string"
    ) {
      return parsed as CursorData;
    }
    return null;
  } catch {
    return null;
  }
}

function getRowAtIndex(
  rowNum: number,
  tenantId: string,
  indexMode: IndexMode,
  awsEndpoint: AwsEndpoint,
  dirtyCutoffRow: number
): LedgerRow {
  const tsMs = Math.max(0, ANCHOR_MS - (rowNum - 1) * 15);
  const createdAt = new Date(tsMs).toISOString();

  const msHex = tsMs.toString(16).padStart(12, "0");
  const seqHex = Math.max(0, 2_000_000_000 - rowNum)
    .toString(16)
    .padStart(12, "0");
  const id = `${msHex.slice(0, 8)}-${msHex.slice(8, 12)}-7${seqHex.slice(
    0,
    3
  )}-9a10-${seqHex.slice(3, 15).padEnd(12, "0")}`;

  const monthOffset = Math.min(11, Math.floor((rowNum - 1) / 83_333_334));
  const month = 12 - monthOffset;
  const partition = `ledger_2026_${String(month).padStart(2, "0")}`;

  const amountMinor = BigInt(((rowNum * 131071) % 24_900_000) + 10_000).toString();

  let status: TxStatus = "SETTLED";
  if (indexMode === "PARTIAL_PENDING") {
    status = "PENDING";
  } else {
    const mod = rowNum % 200;
    if (mod < 4) status = "PENDING";
    else if (mod === 4) status = "FAILED";
  }

  const allVisible = rowNum > dirtyCutoffRow;
  const heapFetchRequired =
    awsEndpoint === "S3_PARQUET_COLD" ||
    indexMode === "NO_INCLUDE" ||
    !allVisible;

  return {
    rowNum,
    id,
    tenantId,
    amountMinor,
    status,
    partition,
    createdAt,
    heapFetchRequired,
  };
}

const PG_DDL_SNIPPET = `CREATE TABLE ledger_entries (
  id           UUID        NOT NULL,
  tenant_id    UUID        NOT NULL,
  amount_minor BIGINT      NOT NULL,
  status       TEXT        NOT NULL DEFAULT 'PENDING',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, created_at, id)
) PARTITION BY RANGE (created_at);

CREATE INDEX idx_ledger_keyset_cov
  ON ledger_entries (tenant_id, created_at DESC, id DESC)
  INCLUDE (amount_minor, status);

CREATE INDEX idx_ledger_pending_partial
  ON ledger_entries (tenant_id, created_at DESC, id DESC)
  WHERE status = 'PENDING';`;

const DRIZZLE_SNIPPET = `import { and, desc, eq, lt, or } from "drizzle-orm";
import { dbRead } from "@/db";
import { ledgerEntries } from "@/db/schema";

export async function getKeysetPage(
  tenantId: string,
  limit: number,
  cursor?: { createdAt: Date; id: string },
  onlyPending = false
) {
  const where = [eq(ledgerEntries.tenantId, tenantId)];
  if (onlyPending) where.push(eq(ledgerEntries.status, "PENDING"));
  if (cursor) {
    where.push(
      or(
        lt(ledgerEntries.createdAt, cursor.createdAt),
        and(eq(ledgerEntries.createdAt, cursor.createdAt), lt(ledgerEntries.id, cursor.id))
      )!
    );
  }
  const rows = await dbRead
    .select({
      id: ledgerEntries.id,
      amountMinor: ledgerEntries.amountMinor,
      status: ledgerEntries.status,
      createdAt: ledgerEntries.createdAt,
    })
    .from(ledgerEntries)
    .where(and(...where))
    .orderBy(desc(ledgerEntries.createdAt), desc(ledgerEntries.id))
    .limit(limit + 1);

  return {
    hasMore: rows.length > limit,
    items: rows.slice(0, limit).map((r) => ({ ...r, amountMinor: r.amountMinor.toString() })),
  };
}`;


export default function Fast100CrLedgerPage() {
  const [view, setView] = useState<PanelView>("CONSOLE");
  const [region, setRegion] = useState("ap-south-1");
  const [awsEndpoint, setAwsEndpoint] =
    useState<AwsEndpoint>("RDS_READER_PROXY");
  const [indexMode, setIndexMode] = useState<IndexMode>("COVERING");
  const [pageSize, setPageSize] = useState<number>(12);
  const [jumpInput, setJumpInput] = useState<string>("850000000");
  const [cursorStack, setCursorStack] = useState<(string | null)[]>([null]);
  const [totalRows, setTotalRows] = useState<number>(BASE_ROWS);
  const [dirtyCutoffRow, setDirtyCutoffRow] = useState<number>(0);
  const [nextToken, setNextToken] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string>(
    "Ready: Keyset pagination active with 0 OFFSET scans."
  );

  const activeCursor = cursorStack[cursorStack.length - 1] ?? null;

  const pageData = useMemo(() => {
    const decoded = decodeCursor(activeCursor);
    const startRow = decoded ? decoded.rowNum + 1 : 1;
    const step = indexMode === "PARTIAL_PENDING" ? 50 : 1;

    const rows: LedgerRow[] = [];
    for (let i = 0; i < pageSize + 1; i++) {
      const candidateRow = startRow + i * step;
      if (candidateRow > totalRows) break;
      rows.push(
        getRowAtIndex(
          candidateRow,
          DEFAULT_TENANT,
          indexMode,
          awsEndpoint,
          dirtyCutoffRow
        )
      );
    }

    const hasMore = rows.length > pageSize;
    const visibleRows = hasMore ? rows.slice(0, pageSize) : rows;
    const lastRow = visibleRows[visibleRows.length - 1] ?? null;
    const heapFetches = visibleRows.filter((r) => r.heapFetchRequired).length;

    const keysetMs = Number(
      (
        (awsEndpoint === "S3_PARQUET_COLD" ? 16.5 : 0.45) +
        visibleRows.length * 0.015 +
        heapFetches * 0.07
      ).toFixed(2)
    );
    const offsetMs = Number((0.4 + (startRow / 1_000_000) * 14.5).toFixed(2));

    return {
      decoded,
      startRow,
      visibleRows,
      lastRow,
      hasMore,
      heapFetches,
      keysetMs,
      offsetMs,
    };
  }, [activeCursor, indexMode, pageSize, totalRows, awsEndpoint, dirtyCutoffRow]);

  // Compute signed next cursor asynchronously whenever page tail changes
  useEffect(() => {
    let active = true;
    const tail = pageData.lastRow;
    if (!pageData.hasMore || !tail) {
      setNextToken(null);
      return;
    }
    const rawPayload = `${tail.createdAt}|${tail.id}|${tail.rowNum}`;
    signSha256Hex(rawPayload).then((sig) => {
      if (!active) return;
      setNextToken(
        encodeCursor(
          { createdAt: tail.createdAt, id: tail.id, rowNum: tail.rowNum },
          sig
        )
      );
    });
    return () => {
      active = false;
    };
  }, [pageData.hasMore, pageData.lastRow]);

  const handleNext = useCallback(() => {
    if (!nextToken) return;
    setCursorStack((prev) => [...prev, nextToken]);
    setStatusNote("Advanced via signed keyset cursor (O(log N) B-Tree seek).");
  }, [nextToken]);

  const handlePrev = useCallback(() => {
    setCursorStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
    setStatusNote("Returned to previous cursor snapshot.");
  }, []);

  const handleReset = useCallback(() => {
    setCursorStack([null]);
    setStatusNote("Reset to row #1 (newest ledger entries).");
  }, []);

  const handleJump = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const target = Math.min(
        Math.max(1, Number(jumpInput) || 1),
        totalRows - pageSize
      );
      if (target === 1) {
        setCursorStack([null]);
        return;
      }
      const anchor = getRowAtIndex(
        target - 1,
        DEFAULT_TENANT,
        indexMode,
        awsEndpoint,
        dirtyCutoffRow
      );
      const sig = await signSha256Hex(
        `${anchor.createdAt}|${anchor.id}|${anchor.rowNum}`
      );
      const token = encodeCursor(
        { createdAt: anchor.createdAt, id: anchor.id, rowNum: anchor.rowNum },
        sig
      );
      setCursorStack([token]);
      setStatusNote(
        `Jumped directly to row #${target.toLocaleString("en-IN")} without OFFSET.`
      );
    },
    [jumpInput, totalRows, pageSize, indexMode, awsEndpoint, dirtyCutoffRow]
  );

  const handleBatchWrite = useCallback(() => {
    const batch = 25_000;
    setTotalRows((n) => n + batch);
    setDirtyCutoffRow((c) => c + batch);
    setCursorStack([null]);
    setStatusNote(
      `Simulated +${batch.toLocaleString("en-IN")} batch insert via AWS RDS Writer Proxy.`
    );
  }, []);

  const handleVacuum = useCallback(() => {
    setDirtyCutoffRow(0);
    setStatusNote(
      "VACUUM complete: heap pages marked all-visible for Index-Only Scans."
    );
  }, []);

  const formatInr = (minor: string) =>
    new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
    }).format(Number(BigInt(minor)) / 100);

  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 p-4 sm:p-8 font-sans">
      <div className="max-w-6xl mx-auto space-y-5">
        {/* Header */}
        <header className="bg-slate-900 border border-slate-800 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="px-2.5 py-0.5 text-xs font-mono font-semibold rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                {(totalRows / 10_000_000).toFixed(2)} CRORE ROWS
              </span>
              <span className="px-2.5 py-0.5 text-xs font-mono rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30">
                AWS + PostgreSQL + Drizzle
              </span>
            </div>
            <h1 className="text-2xl font-bold text-white mt-2">
              100Cr+ Ledger Query Runner (Single-File TSX)
            </h1>
            <p className="text-xs font-mono text-emerald-300/90 mt-1">
              {statusNote}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="AWS Region"
              value={region}
              onChange={(e) => setRegion(e.target.value)}
              className="bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs font-mono text-white"
            >
              <option value="ap-south-1">ap-south-1 (Mumbai)</option>
              <option value="ap-southeast-1">ap-southeast-1 (Singapore)</option>
              <option value="us-east-1">us-east-1 (N. Virginia)</option>
            </select>

            {(
              [
                ["CONSOLE", "Runner"],
                ["SQL_DDL", "SQL DDL"],
                ["DRIZZLE_TS", "Drizzle"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setView(id)}
                className={`px-3 py-2 rounded-lg text-xs font-semibold transition ${
                  view === id
                    ? "bg-emerald-500 text-slate-950"
                    : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </header>

        {view === "CONSOLE" ? (
          <>
            {/* Controls */}
            <section className="grid grid-cols-1 md:grid-cols-3 gap-4 bg-slate-900/70 border border-slate-800 rounded-xl p-4">
              <div className="space-y-2">
                <div className="text-[11px] font-mono uppercase text-slate-400">
                  AWS Target &amp; Index Mode
                </div>
                <div className="flex gap-1.5">
                  {(
                    [
                      ["RDS_READER_PROXY", "Reader"],
                      ["RDS_WRITER_PROXY", "Writer"],
                      ["S3_PARQUET_COLD", "S3 Cold"],
                    ] as const
                  ).map(([val, lbl]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => {
                        setAwsEndpoint(val);
                        setCursorStack([null]);
                      }}
                      className={`flex-1 py-1.5 rounded-lg text-xs font-mono border ${
                        awsEndpoint === val
                          ? "bg-amber-400/20 border-amber-400 text-amber-200"
                          : "bg-slate-950 border-slate-800 text-slate-400"
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <div className="flex gap-1.5">
                  {(
                    [
                      ["COVERING", "Covering"],
                      ["PARTIAL_PENDING", "Partial"],
                      ["NO_INCLUDE", "No INCLUDE"],
                    ] as const
                  ).map(([val, lbl]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => {
                        setIndexMode(val);
                        setCursorStack([null]);
                      }}
                      className={`flex-1 py-1.5 rounded-lg text-xs font-mono border ${
                        indexMode === val
                          ? "bg-sky-500/20 border-sky-400 text-sky-200"
                          : "bg-slate-950 border-slate-800 text-slate-400"
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>

              <form onSubmit={handleJump} className="flex flex-col justify-between gap-2">
                <label
                  htmlFor="jump-row"
                  className="text-[11px] font-mono uppercase text-slate-400"
                >
                  Seek Depth (1 – {totalRows.toLocaleString("en-IN")})
                </label>
                <div className="flex gap-2">
                  <input
                    id="jump-row"
                    type="number"
                    min={1}
                    max={totalRows - pageSize}
                    value={jumpInput}
                    onChange={(e) => setJumpInput(e.target.value)}
                    className="flex-1 bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs font-mono text-white"
                  />
                  <button
                    type="submit"
                    className="px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white"
                  >
                    Seek
                  </button>
                </div>
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>Rows per page</span>
                  <select
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      setCursorStack([null]);
                    }}
                    className="bg-slate-950 border border-slate-800 rounded px-2 py-1 font-mono text-white"
                  >
                    <option value={10}>10</option>
                    <option value={12}>12</option>
                    <option value={25}>25</option>
                  </select>
                </div>
              </form>

              <div className="flex flex-col justify-between gap-2">
                <div className="text-[11px] font-mono uppercase text-slate-400">
                  Write &amp; Visibility Simulation
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={handleBatchWrite}
                    className="flex-1 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-mono text-amber-300 border border-slate-700"
                  >
                    +25K Writes
                  </button>
                  <button
                    type="button"
                    onClick={handleVacuum}
                    disabled={dirtyCutoffRow === 0}
                    className="flex-1 py-2 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 disabled:opacity-40 text-xs font-mono text-emerald-300 border border-emerald-500/30"
                  >
                    VACUUM ({dirtyCutoffRow === 0 ? "Clean" : "Dirty"})
                  </button>
                </div>
                <div className="text-[11px] font-mono text-slate-400">
                  Region: <span className="text-slate-200">{region}</span> • Heap Fetches:{" "}
                  <span className="text-sky-400">{pageData.heapFetches}</span>
                </div>
              </div>
            </section>

            {/* Latency Comparison */}
            <section className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="bg-slate-900/70 border border-slate-800 rounded-xl p-4 font-mono text-xs">
                <div className="text-slate-400 uppercase text-[11px]">
                  Keyset Query ({awsEndpoint})
                </div>
                <div className="text-xl font-bold text-emerald-400 mt-1">
                  {pageData.keysetMs} ms
                </div>
                <div className="text-slate-500 mt-1">
                  WHERE tenant_id = $1 AND (created_at, id) &lt; ($2, $3)
                </div>
              </div>
              <div className="bg-slate-900/70 border border-slate-800 rounded-xl p-4 font-mono text-xs">
                <div className="text-slate-400 uppercase text-[11px]">
                  Equivalent OFFSET at Row #{pageData.startRow.toLocaleString("en-IN")}
                </div>
                <div className="text-xl font-bold text-rose-400 mt-1">
                  {pageData.offsetMs > 1000
                    ? `${(pageData.offsetMs / 1000).toFixed(2)} s`
                    : `${pageData.offsetMs} ms`}
                </div>
                <div className="text-slate-500 mt-1">
                  Scans &amp; discards {(pageData.startRow - 1).toLocaleString("en-IN")} rows
                </div>
              </div>
            </section>

            {/* Rows Table */}
            <section className="bg-slate-900/80 border border-slate-800 rounded-xl overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-800 bg-slate-950/70 text-[11px] font-mono uppercase text-slate-400">
                      <th className="py-3 px-4">Row #</th>
                      <th className="py-3 px-4">UUIDv7</th>
                      <th className="py-3 px-4">Partition</th>
                      <th className="py-3 px-4">Status</th>
                      <th className="py-3 px-4">Heap</th>
                      <th className="py-3 px-4 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 text-xs font-mono">
                    {pageData.visibleRows.map((row) => (
                      <tr key={row.id} className="hover:bg-slate-800/40">
                        <td className="py-2.5 px-4 text-slate-400">
                          #{row.rowNum.toLocaleString("en-IN")}
                        </td>
                        <td className="py-2.5 px-4 text-slate-200">{row.id}</td>
                        <td className="py-2.5 px-4 text-indigo-300">
                          {row.partition}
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
                        <td className="py-2.5 px-4 text-slate-300">
                          {row.heapFetchRequired ? "Fetch" : "0 (Index-Only)"}
                        </td>
                        <td className="py-2.5 px-4 text-right font-semibold text-white">
                          {formatInr(row.amountMinor)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-4 py-3 bg-slate-950/70 border-t border-slate-800 text-xs font-mono">
                <div className="text-slate-400">
                  Stack depth: <span className="text-white">{cursorStack.length}</span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleReset}
                    disabled={cursorStack.length === 1 && activeCursor === null}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none"
                  >
                    First
                  </button>
                  <button
                    type="button"
                    onClick={handlePrev}
                    disabled={cursorStack.length <= 1}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none"
                  >
                    ← Prev
                  </button>
                  <button
                    type="button"
                    onClick={handleNext}
                    disabled={!pageData.hasMore || !nextToken}
                    className="px-4 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold hover:bg-emerald-500 disabled:opacity-40 disabled:pointer-events-none"
                  >
                    Next Cursor →
                  </button>
                </div>
              </div>
            </section>
          </>
        ) : (
          <section className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5">
            <h2 className="text-base font-bold text-white mb-3">
              {view === "SQL_DDL"
                ? "PostgreSQL Partitioned Table + Covering & Partial Indexes"
                : "Drizzle ORM Keyset Pagination Query"}
            </h2>
            <pre className="text-xs font-mono text-slate-200 bg-slate-950 p-4 rounded-xl overflow-x-auto border border-slate-800 leading-relaxed">
              {view === "SQL_DDL" ? PG_DDL_SNIPPET : DRIZZLE_SNIPPET}
            </pre>
          </section>
        )}
      </div>
    </main>
  );
}