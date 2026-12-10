"use client";

import React, {
  memo,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";


export type DropErrorCode =
  | "OUT_OF_STOCK"
  | "HOLD_EXPIRED"
  | "PRICE_CHANGED"
  | "PAYMENT_DECLINED"
  | "RATE_LIMITED"
  | "INVALID_PAYLOAD"
  | "NETWORK_ERROR";

export interface DropProduct {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly subtitle: string;
  readonly priceInr: number;
  readonly availableStock: number;
  readonly maxPerUser: number;
  readonly version: number;
}

export interface ReservationHold {
  readonly reservationId: string;
  readonly idempotencyKey: string;
  readonly quantity: number;
  readonly unitPriceInr: number;
  readonly totalAmountInr: number;
  readonly expiresAtMs: number;
}

export interface OrderReceipt {
  readonly orderId: string;
  readonly reservationId: string;
  readonly quantity: number;
  readonly paidAmountInr: number;
  readonly confirmedAtIso: string;
}

export interface CheckoutSnapshot {
  readonly product: DropProduct;
  readonly selectedQty: number;
}

export type CheckoutState =
  | {
      status: "idle";
      product: DropProduct;
      selectedQty: number;
      bannerNotice: { type: "warning" | "info"; message: string } | null;
    }
  | {
      status: "reserving";
      product: DropProduct;
      selectedQty: number;
      optimisticStock: number;
      attempt: number;
      idempotencyKey: string;
      snapshot: CheckoutSnapshot;
    }
  | {
      status: "reserved_held";
      product: DropProduct;
      hold: ReservationHold;
      snapshot: CheckoutSnapshot;
      paymentError: string | null;
    }
  | {
      status: "payment_pending";
      product: DropProduct;
      hold: ReservationHold;
      attempt: number;
      snapshot: CheckoutSnapshot;
    }
  | {
      status: "confirmed";
      product: DropProduct;
      receipt: OrderReceipt;
    }
  | {
      status: "sold_out";
      product: DropProduct;
      reason: string;
    }
  | {
      status: "expired";
      product: DropProduct;
      lastHold: ReservationHold;
    }
  | {
      status: "failed";
      product: DropProduct;
      selectedQty: number;
      code: DropErrorCode;
      message: string;
      retryable: boolean;
    };

type CheckoutAction =
  | { type: "SET_QTY"; qty: number }
  | { type: "START_RESERVE"; idempotencyKey: string }
  | { type: "RETRY_ATTEMPT"; attempt: number }
  | {
      type: "RESERVE_SUCCESS";
      hold: ReservationHold;
      authoritativeProduct: DropProduct;
    }
  | {
      type: "RESERVE_ROLLBACK";
      code: DropErrorCode;
      message: string;
      authoritativeProduct?: DropProduct;
    }
  | { type: "START_PAYMENT" }
  | {
      type: "PAYMENT_SUCCESS";
      receipt: OrderReceipt;
      authoritativeProduct: DropProduct;
    }
  | {
      type: "PAYMENT_ROLLBACK";
      code: DropErrorCode;
      message: string;
      authoritativeProduct?: DropProduct;
    }
  | { type: "HOLD_EXPIRED" }
  | { type: "LIVE_STOCK_TICK"; availableStock: number; priceInr?: number; version?: number }
  | { type: "HYDRATE_STATE"; nextState: CheckoutState }
  | { type: "SYNC_CATALOG"; product: DropProduct }
  | { type: "DISMISS_NOTICE" };

export type ChaosMode =
  | "NORMAL"
  | "TRANSIENT_503_RECOVER"
  | "RACE_LAST_ITEM_LOST"
  | "PRICE_REVISED_MID_DROP"
  | "PAYMENT_DECLINED"
  | "HOLD_EXPIRED_ON_PAY";

export interface ReserveApiResponse {
  ok: boolean;
  hold?: ReservationHold;
  authoritativeProduct: DropProduct;
  error?: { code: DropErrorCode; message: string };
}

export interface ConfirmApiResponse {
  ok: boolean;
  receipt?: OrderReceipt;
  authoritativeProduct: DropProduct;
  error?: { code: DropErrorCode; message: string };
}

export interface FlashSaleCheckoutProps {
  initialProduct?: DropProduct;
  apiBaseUrl?: string;
  showDevPanel?: boolean;
}



const INR_FORMATTER = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

function formatInr(amount: number): string {
  return INR_FORMATTER.format(amount);
}

function clampQty(qty: number, product: DropProduct): number {
  const maxAllowed = Math.max(1, Math.min(product.maxPerUser, product.availableStock));
  return Math.min(Math.max(1, Math.floor(qty)), maxAllowed);
}

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `idem_${crypto.randomUUID()}`;
  }
  return `idem_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function isValidProduct(val: unknown): val is DropProduct {
  if (!val || typeof val !== "object") return false;
  const p = val as Record<string, unknown>;
  return (
    typeof p.id === "string" &&
    typeof p.sku === "string" &&
    typeof p.name === "string" &&
    typeof p.priceInr === "number" &&
    Number.isFinite(p.priceInr) &&
    typeof p.availableStock === "number" &&
    p.availableStock >= 0 &&
    typeof p.maxPerUser === "number" &&
    p.maxPerUser >= 1
  );
}

function isValidHold(val: unknown): val is ReservationHold {
  if (!val || typeof val !== "object") return false;
  const h = val as Record<string, unknown>;
  return (
    typeof h.reservationId === "string" &&
    typeof h.idempotencyKey === "string" &&
    typeof h.quantity === "number" &&
    h.quantity >= 1 &&
    typeof h.totalAmountInr === "number" &&
    typeof h.expiresAtMs === "number"
  );
}

function createInitialState(product: DropProduct): CheckoutState {
  if (product.availableStock <= 0) {
    return {
      status: "sold_out",
      product,
      reason: "All units have been claimed.",
    };
  }
  return {
    status: "idle",
    product,
    selectedQty: clampQty(1, product),
    bannerNotice: null,
  };
}

function computeBackoffMs(attempt: number, retryAfterHeader?: string | null): number {
  if (retryAfterHeader) {
    const parsed = Number(retryAfterHeader);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(parsed * 1000, 4000);
    }
  }
  const base = Math.min(1200, 180 * Math.pow(2, attempt - 1));
  return Math.round(Math.random() * base + 80);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function checkoutReducer(
  state: CheckoutState,
  action: CheckoutAction
): CheckoutState {
  switch (action.type) {
    case "HYDRATE_STATE": {
      return action.nextState;
    }

    case "SET_QTY": {
      if (state.status !== "idle" && state.status !== "failed") return state;
      return {
        ...state,
        selectedQty: clampQty(action.qty, state.product),
      };
    }

    case "START_RESERVE": {
      if (state.status !== "idle" && state.status !== "failed") return state;
      if (state.product.availableStock <= 0) {
        return {
          status: "sold_out",
          product: state.product,
          reason: "Inventory depleted before lock acquisition.",
        };
      }
      const qty = clampQty(state.selectedQty, state.product);
      return {
        status: "reserving",
        product: state.product,
        selectedQty: qty,
        optimisticStock: Math.max(0, state.product.availableStock - qty),
        attempt: 1,
        idempotencyKey: action.idempotencyKey,
        snapshot: {
          product: state.product,
          selectedQty: qty,
        },
      };
    }

    case "RETRY_ATTEMPT": {
      if (state.status !== "reserving" && state.status !== "payment_pending") {
        return state;
      }
      return {
        ...state,
        attempt: action.attempt,
      };
    }

    case "RESERVE_SUCCESS": {
      if (state.status !== "reserving") return state;
      const reconciled = action.authoritativeProduct;
      return {
        status: "reserved_held",
        product: reconciled,
        hold: action.hold,
        snapshot: {
          ...state.snapshot,
          product: reconciled,
        },
        paymentError: null,
      };
    }

    case "RESERVE_ROLLBACK": {
      const baseProduct =
        action.authoritativeProduct ??
        (state.status === "reserving" ? state.snapshot.product : state.product);

      const priorQty =
        state.status === "reserving"
          ? state.snapshot.selectedQty
          : "selectedQty" in state
          ? state.selectedQty
          : 1;

      if (action.code === "OUT_OF_STOCK" || baseProduct.availableStock <= 0) {
        return {
          status: "sold_out",
          product: { ...baseProduct, availableStock: 0 },
          reason: action.message,
        };
      }

      if (action.code === "PRICE_CHANGED") {
        return {
          status: "idle",
          product: baseProduct,
          selectedQty: clampQty(priorQty, baseProduct),
          bannerNotice: {
            type: "warning",
            message: action.message,
          },
        };
      }

      return {
        status: "failed",
        product: baseProduct,
        selectedQty: clampQty(priorQty, baseProduct),
        code: action.code,
        message: action.message,
        retryable: true,
      };
    }

    case "START_PAYMENT": {
      if (state.status !== "reserved_held") return state;
      if (Date.now() >= state.hold.expiresAtMs) {
        return {
          status: "expired",
          product: state.product,
          lastHold: state.hold,
        };
      }
      return {
        status: "payment_pending",
        product: state.product,
        hold: state.hold,
        attempt: 1,
        snapshot: state.snapshot,
      };
    }

    case "PAYMENT_SUCCESS": {
      if (state.status !== "payment_pending") return state;
      return {
        status: "confirmed",
        product: action.authoritativeProduct,
        receipt: action.receipt,
      };
    }

    case "PAYMENT_ROLLBACK": {
      if (state.status !== "payment_pending") return state;
      const reconciled = action.authoritativeProduct ?? state.product;

      if (action.code === "HOLD_EXPIRED" || Date.now() >= state.hold.expiresAtMs) {
        return {
          status: "expired",
          product: reconciled,
          lastHold: state.hold,
        };
      }

      return {
        status: "reserved_held",
        product: reconciled,
        hold: state.hold,
        snapshot: state.snapshot,
        paymentError: action.message,
      };
    }

    case "HOLD_EXPIRED": {
      if (state.status !== "reserved_held" && state.status !== "payment_pending") {
        return state;
      }
      return {
        status: "expired",
        product: state.product,
        lastHold: state.hold,
      };
    }

    case "LIVE_STOCK_TICK": {
      // Ignore stale stream ticks if version is older or mid-optimistic lock
      if (
        action.version !== undefined &&
        action.version < state.product.version
      ) {
        return state;
      }
      const nextProduct: DropProduct = {
        ...state.product,
        availableStock: Math.max(0, action.availableStock),
        priceInr: action.priceInr ?? state.product.priceInr,
        version: action.version ?? state.product.version,
      };

      if (
        nextProduct.availableStock === 0 &&
        (state.status === "idle" || state.status === "failed")
      ) {
        return {
          status: "sold_out",
          product: nextProduct,
          reason: "Live inventory stream reported zero remaining units.",
        };
      }

      if (state.status === "sold_out" && nextProduct.availableStock > 0) {
        return {
          status: "idle",
          product: nextProduct,
          selectedQty: clampQty(1, nextProduct),
          bannerNotice: {
            type: "info",
            message: "Expired reservation units just returned to the pool!",
          },
        };
      }

      if (state.status === "idle" || state.status === "failed") {
        return {
          ...state,
          product: nextProduct,
          selectedQty: clampQty(state.selectedQty, nextProduct),
        };
      }

      return {
        ...state,
        product: nextProduct,
      };
    }

    case "SYNC_CATALOG": {
      return createInitialState(action.product);
    }

    case "DISMISS_NOTICE": {
      if (state.status !== "idle") return state;
      return { ...state, bannerNotice: null };
    }

    default:
      return state;
  }
}
const HoldCountdownBadge = memo(function HoldCountdownBadge({
  expiresAtMs,
  onExpire,
}: {
  expiresAtMs: number;
  onExpire: () => void;
}) {
  const [remainingSec, setRemainingSec] = useState<number>(() =>
    Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000))
  );
  const expiredFiredRef = useRef<boolean>(false);

  useEffect(() => {
    expiredFiredRef.current = false;

    const tick = () => {
      const left = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
      setRemainingSec(left);
      if (left === 0 && !expiredFiredRef.current) {
        expiredFiredRef.current = true;
        onExpire();
      }
    };

    tick();
    const id = window.setInterval(tick, 250);
    return () => window.clearInterval(id);
  }, [expiresAtMs, onExpire]);

  const mins = String(Math.floor(remainingSec / 60)).padStart(2, "0");
  const secs = String(remainingSec % 60).padStart(2, "0");

  return (
    <span
      aria-live="polite"
      className={`font-mono text-sm font-bold px-2.5 py-0.5 rounded ${
        remainingSec <= 10
          ? "bg-rose-500/20 text-rose-300 animate-pulse"
          : "bg-indigo-500/20 text-indigo-200"
      }`}
    >
      {mins}:{secs} left
    </span>
  );
});

interface TelemetryEvent {
  readonly id: string;
  readonly ts: string;
  readonly event: string;
  readonly latencyMs?: number;
  readonly meta?: Record<string, string | number | boolean>;
}

function useCheckoutTelemetry(enabled: boolean) {
  const [events, setEvents] = useState<TelemetryEvent[]>([]);
  const [vitals, setVitals] = useState<{
    lcpMs: number | null;
    cls: number;
    maxInpMs: number | null;
  }>({
    lcpMs: null,
    cls: 0,
    maxInpMs: null,
  });

  const track = useCallback(
    (
      event: string,
      latencyMs?: number,
      meta?: Record<string, string | number | boolean>
    ) => {
      if (!enabled) return;
      const entry: TelemetryEvent = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        ts: new Date().toISOString().slice(11, 23),
        event,
        latencyMs,
        meta,
      };
      setEvents((prev) => [entry, ...prev.slice(0, 11)]);
    },
    [enabled]
  );

  useEffect(() => {
    if (!enabled || typeof window === "undefined" || !("PerformanceObserver" in window)) {
      return;
    }
    const observers: PerformanceObserver[] = [];

    const observe = (
      type: string,
      cb: (entries: PerformanceEntryList) => void
    ) => {
      try {
        const obs = new PerformanceObserver((list) => cb(list.getEntries()));
        obs.observe({ type, buffered: true } as PerformanceObserverInit);
        observers.push(obs);
      } catch {
        // Unsupported metric
      }
    };

    observe("largest-contentful-paint", (entries) => {
      const last = entries[entries.length - 1];
      if (last) setVitals((v) => ({ ...v, lcpMs: Math.round(last.startTime) }));
    });

    observe("layout-shift", (entries) => {
      let delta = 0;
      for (const e of entries as Array<
        PerformanceEntry & { hadRecentInput?: boolean; value?: number }
      >) {
        if (!e.hadRecentInput && typeof e.value === "number") delta += e.value;
      }
      if (delta > 0) {
        setVitals((v) => ({ ...v, cls: Number((v.cls + delta).toFixed(4)) }));
      }
    });

    observe("event", (entries) => {
      for (const e of entries) {
        const d = Math.round(e.duration);
        setVitals((v) => ({
          ...v,
          maxInpMs: v.maxInpMs === null ? d : Math.max(v.maxInpMs, d),
        }));
      }
    });

    return () => observers.forEach((o) => o.disconnect());
  }, [enabled]);

  return { events, vitals, track };
}

const DEFAULT_PRODUCT: DropProduct = {
  id: "drop_2026_pro_edition",
  sku: "FS-ULTRA-01",
  name: "Chronos Carbon Studio Monitor — Founder Drop",
  subtitle: "Batch #04 • Cross-Tab Sync • Jittered Retry • Idempotent Settlement",
  priceInr: 24999,
  availableStock: 3,
  maxPerUser: 2,
  version: 1,
};

const MAX_CACHE_ENTRIES = 50;
const MAX_RETRY_ATTEMPTS = 3;

function setBoundedCache<K, V>(map: Map<K, V>, key: K, value: V) {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export default function FlashSaleCheckout({
  initialProduct = DEFAULT_PRODUCT,
  apiBaseUrl,
  showDevPanel = true,
}: FlashSaleCheckoutProps) {
  const storageKey = `flash_drop_fsm_${initialProduct.id}`;
  const channelName = `flash_drop_sync_${initialProduct.id}`;

  const isMountedRef = useRef<boolean>(true);
  const inFlightRef = useRef<boolean>(false);
  const abortRef = useRef<AbortController | null>(null);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const transientAttemptCounterRef = useRef<number>(0);

  // Authoritative in-memory server store (used when apiBaseUrl is omitted)
  const mockStoreRef = useRef<{
    product: DropProduct;
    holds: Map<string, ReservationHold>;
    idempotencyCache: Map<string, ReserveApiResponse>;
    confirmedReceipts: Map<string, OrderReceipt>;
  }>({
    product: { ...initialProduct },
    holds: new Map(),
    idempotencyCache: new Map(),
    confirmedReceipts: new Map(),
  });

  const [chaosMode, setChaosMode] = useState<ChaosMode>("NORMAL");
  const [holdSeconds, setHoldSeconds] = useState<number>(45);

  const [state, dispatch] = useReducer(
    checkoutReducer,
    initialProduct,
    createInitialState
  );

  const { events, vitals, track } = useCheckoutTelemetry(showDevPanel);

  // Broadcast helper for multi-tab synchronization
  const broadcastState = useCallback(
    (nextState: CheckoutState) => {
      try {
        channelRef.current?.postMessage({
          type: "SYNC_FSM",
          payload: nextState,
        });
      } catch {
        // Channel closed
      }
    },
    []
  );

  useEffect(() => {
    isMountedRef.current = true;

    try {
      const raw = window.sessionStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as CheckoutState;
        if (
          parsed &&
          (parsed.status === "reserved_held" ||
            parsed.status === "payment_pending") &&
          parsed.hold.expiresAtMs > Date.now()
        ) {
          // Restore hold into simulator store if running locally
          if (!apiBaseUrl) {
            mockStoreRef.current.holds.set(parsed.hold.reservationId, parsed.hold);
            mockStoreRef.current.product = parsed.product;
          }
          dispatch({
            type: "HYDRATE_STATE",
            nextState:
              parsed.status === "payment_pending"
                ? {
                    status: "reserved_held",
                    product: parsed.product,
                    hold: parsed.hold,
                    snapshot: parsed.snapshot,
                    paymentError:
                      "Session recovered after reload. Complete payment before hold expires.",
                  }
                : parsed,
          });
          track("session.recovered", undefined, {
            reservationId: parsed.hold.reservationId,
          });
        } else if (parsed && parsed.status === "confirmed") {
          dispatch({ type: "HYDRATE_STATE", nextState: parsed });
        }
      }
    } catch {
      // Ignore storage access errors in restricted contexts
    }

    if (typeof window !== "undefined" && "BroadcastChannel" in window) {
      const bc = new BroadcastChannel(channelName);
      channelRef.current = bc;
      bc.onmessage = (ev: MessageEvent<{ type: string; payload: CheckoutState }>) => {
        if (ev.data?.type === "SYNC_FSM" && ev.data.payload) {
          dispatch({ type: "HYDRATE_STATE", nextState: ev.data.payload });
        }
      };
    }

    return () => {
      isMountedRef.current = false;
      abortRef.current?.abort();
      channelRef.current?.close();
    };
  }, [apiBaseUrl, channelName, storageKey, track]);

  // 2. Persist active holds / confirmed orders to sessionStorage
  useEffect(() => {
    try {
      if (
        state.status === "reserved_held" ||
        state.status === "payment_pending" ||
        state.status === "confirmed"
      ) {
        window.sessionStorage.setItem(storageKey, JSON.stringify(state));
      } else {
        window.sessionStorage.removeItem(storageKey);
      }
    } catch {
      // Ignore quota/privacy mode errors
    }
  }, [state, storageKey]);

  // 3. Real-time SSE inventory stream when connected to production backend
  useEffect(() => {
    if (!apiBaseUrl || typeof window === "undefined" || !("EventSource" in window)) {
      return;
    }

    const es = new EventSource(
      `${apiBaseUrl}/stream?productId=${encodeURIComponent(initialProduct.id)}`
    );

    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as {
          availableStock?: number;
          priceInr?: number;
          version?: number;
        };
        if (typeof data.availableStock === "number") {
          dispatch({
            type: "LIVE_STOCK_TICK",
            availableStock: data.availableStock,
            priceInr: data.priceInr,
            version: data.version,
          });
        }
      } catch {
        // Ignore malformed SSE heartbeat frames
      }
    };

    return () => es.close();
  }, [apiBaseUrl, initialProduct.id]);

  // Hold expiration callback (passed to isolated countdown component)
  const handleHoldExpired = useCallback(() => {
    if (state.status !== "reserved_held" && state.status !== "payment_pending") {
      return;
    }
    const hold = state.hold;

    if (!apiBaseUrl) {
      const store = mockStoreRef.current;
      if (store.holds.has(hold.reservationId)) {
        store.holds.delete(hold.reservationId);
        store.product = {
          ...store.product,
          availableStock: store.product.availableStock + hold.quantity,
          version: store.product.version + 1,
        };
      }
    }

    track("hold.expired", undefined, {
      reservationId: hold.reservationId,
      releasedQty: hold.quantity,
    });
    dispatch({ type: "HOLD_EXPIRED" });
  }, [apiBaseUrl, state, track]);

  // Transport: Reserve with exponential backoff & runtime schema validation
  const executeReserveWithRetry = useCallback(
    async (
      productId: string,
      quantity: number,
      idempotencyKey: string,
      signal: AbortSignal
    ): Promise<ReserveApiResponse> => {
      transientAttemptCounterRef.current = 0;

      for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
        if (attempt > 1) {
          dispatch({ type: "RETRY_ATTEMPT", attempt });
          track("reserve.retry_backoff", undefined, { attempt, idempotencyKey });
        }

        if (apiBaseUrl) {
          try {
            const res = await fetch(`${apiBaseUrl}/reserve`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Idempotency-Key": idempotencyKey,
              },
              body: JSON.stringify({ productId, quantity }),
              signal,
            });

            if (
              (res.status === 429 || res.status === 502 || res.status === 503) &&
              attempt < MAX_RETRY_ATTEMPTS
            ) {
              await abortableSleep(
                computeBackoffMs(attempt, res.headers.get("Retry-After")),
                signal
              );
              continue;
            }

            const json = (await res.json()) as ReserveApiResponse;
            if (!isValidProduct(json?.authoritativeProduct)) {
              return {
                ok: false,
                authoritativeProduct: state.product,
                error: {
                  code: "INVALID_PAYLOAD",
                  message: "Server returned invalid product schema.",
                },
              };
            }
            if (json.ok && !isValidHold(json.hold)) {
              return {
                ok: false,
                authoritativeProduct: json.authoritativeProduct,
                error: {
                  code: "INVALID_PAYLOAD",
                  message: "Server returned malformed reservation hold.",
                },
              };
            }
            return json;
          } catch (err) {
            if ((err as Error)?.name === "AbortError") throw err;
            if (attempt < MAX_RETRY_ATTEMPTS) {
              await abortableSleep(computeBackoffMs(attempt), signal);
              continue;
            }
            throw err;
          }
        }

        // Local atomic simulator path
        await abortableSleep(260, signal);
        const store = mockStoreRef.current;

        if (
          chaosMode === "TRANSIENT_503_RECOVER" &&
          transientAttemptCounterRef.current < 1
        ) {
          transientAttemptCounterRef.current += 1;
          await abortableSleep(computeBackoffMs(attempt), signal);
          continue;
        }

        const cached = store.idempotencyCache.get(idempotencyKey);
        if (cached) return cached;

        if (chaosMode === "RACE_LAST_ITEM_LOST") {
          store.product = {
            ...store.product,
            availableStock: 0,
            version: store.product.version + 1,
          };
          const res: ReserveApiResponse = {
            ok: false,
            authoritativeProduct: { ...store.product },
            error: {
              code: "OUT_OF_STOCK",
              message:
                "Final unit was locked by another buyer milliseconds earlier. Optimistic state rolled back.",
            },
          };
          setBoundedCache(store.idempotencyCache, idempotencyKey, res);
          return res;
        }

        if (chaosMode === "PRICE_REVISED_MID_DROP") {
          const updatedPrice = store.product.priceInr + 1500;
          store.product = {
            ...store.product,
            priceInr: updatedPrice,
            version: store.product.version + 1,
          };
          return {
            ok: false,
            authoritativeProduct: { ...store.product },
            error: {
              code: "PRICE_CHANGED",
              message: `Drop tier updated to ${formatInr(
                updatedPrice
              )} before lock acquisition. Confirm updated price to proceed.`,
            },
          };
        }

        if (store.product.availableStock < quantity) {
          const res: ReserveApiResponse = {
            ok: false,
            authoritativeProduct: { ...store.product },
            error: {
              code: "OUT_OF_STOCK",
              message: `Requested ${quantity} unit(s), only ${store.product.availableStock} left.`,
            },
          };
          setBoundedCache(store.idempotencyCache, idempotencyKey, res);
          return res;
        }

        store.product = {
          ...store.product,
          availableStock: store.product.availableStock - quantity,
          version: store.product.version + 1,
        };

        const hold: ReservationHold = {
          reservationId: `res_${Math.random().toString(36).slice(2, 10)}`,
          idempotencyKey,
          quantity,
          unitPriceInr: store.product.priceInr,
          totalAmountInr: store.product.priceInr * quantity,
          expiresAtMs: Date.now() + holdSeconds * 1000,
        };

        store.holds.set(hold.reservationId, hold);

        const response: ReserveApiResponse = {
          ok: true,
          hold,
          authoritativeProduct: { ...store.product },
        };
        setBoundedCache(store.idempotencyCache, idempotencyKey, response);
        return response;
      }

      throw new Error("Exhausted retry budget");
    },
    [apiBaseUrl, chaosMode, holdSeconds, state.product, track]
  );

  const executeConfirmWithRetry = useCallback(
    async (
      hold: ReservationHold,
      signal: AbortSignal
    ): Promise<ConfirmApiResponse> => {
      for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
        if (attempt > 1) {
          dispatch({ type: "RETRY_ATTEMPT", attempt });
          track("payment.retry_backoff", undefined, {
            attempt,
            reservationId: hold.reservationId,
          });
        }

        if (apiBaseUrl) {
          try {
            const res = await fetch(`${apiBaseUrl}/confirm`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Idempotency-Key": hold.idempotencyKey,
              },
              body: JSON.stringify({ reservationId: hold.reservationId }),
              signal,
            });

            if (
              (res.status === 429 || res.status === 502 || res.status === 503) &&
              attempt < MAX_RETRY_ATTEMPTS
            ) {
              await abortableSleep(
                computeBackoffMs(attempt, res.headers.get("Retry-After")),
                signal
              );
              continue;
            }

            return (await res.json()) as ConfirmApiResponse;
          } catch (err) {
            if ((err as Error)?.name === "AbortError") throw err;
            if (attempt < MAX_RETRY_ATTEMPTS) {
              await abortableSleep(computeBackoffMs(attempt), signal);
              continue;
            }
            throw err;
          }
        }

        await abortableSleep(420, signal);
        const store = mockStoreRef.current;

        const existing = store.confirmedReceipts.get(hold.reservationId);
        if (existing) {
          return {
            ok: true,
            receipt: existing,
            authoritativeProduct: { ...store.product },
          };
        }

        if (
          chaosMode === "HOLD_EXPIRED_ON_PAY" ||
          Date.now() >= hold.expiresAtMs ||
          !store.holds.has(hold.reservationId)
        ) {
          if (store.holds.has(hold.reservationId)) {
            store.holds.delete(hold.reservationId);
            store.product = {
              ...store.product,
              availableStock: store.product.availableStock + hold.quantity,
              version: store.product.version + 1,
            };
          }
          return {
            ok: false,
            authoritativeProduct: { ...store.product },
            error: {
              code: "HOLD_EXPIRED",
              message:
                "Reservation TTL expired before payment settled. Inventory safely released.",
            },
          };
        }

        if (chaosMode === "PAYMENT_DECLINED") {
          return {
            ok: false,
            authoritativeProduct: { ...store.product },
            error: {
              code: "PAYMENT_DECLINED",
              message:
                "Gateway declined authorization. Your inventory hold remains active—retry before timer expires.",
            },
          };
        }

        store.holds.delete(hold.reservationId);
        const receipt: OrderReceipt = {
          orderId: `ORD-${Date.now().toString().slice(-6)}`,
          reservationId: hold.reservationId,
          quantity: hold.quantity,
          paidAmountInr: hold.totalAmountInr,
          confirmedAtIso: new Date().toISOString(),
        };
        store.confirmedReceipts.set(hold.reservationId, receipt);

        return {
          ok: true,
          receipt,
          authoritativeProduct: { ...store.product },
        };
      }

      throw new Error("Exhausted payment retry budget");
    },
    [apiBaseUrl, chaosMode, track]
  );

  const handleReserve = async () => {
    if (inFlightRef.current) return;
    if (state.status !== "idle" && state.status !== "failed") return;

    inFlightRef.current = true;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const qty = state.selectedQty;
    const idempotencyKey = createIdempotencyKey();
    const t0 = performance.now();

    dispatch({ type: "START_RESERVE", idempotencyKey });
    track("reserve.optimistic_start", undefined, { qty, idempotencyKey });

    try {
      const res = await executeReserveWithRetry(
        state.product.id,
        qty,
        idempotencyKey,
        controller.signal
      );
      if (!isMountedRef.current) return;

      const latency = Math.round(performance.now() - t0);

      if (res.ok && res.hold) {
        const nextHeldState: CheckoutState = {
          status: "reserved_held",
          product: res.authoritativeProduct,
          hold: res.hold,
          snapshot: { product: res.authoritativeProduct, selectedQty: qty },
          paymentError: null,
        };
        dispatch({
          type: "RESERVE_SUCCESS",
          hold: res.hold,
          authoritativeProduct: res.authoritativeProduct,
        });
        broadcastState(nextHeldState);
        track("reserve.confirmed", latency, {
          reservationId: res.hold.reservationId,
          remainingStock: res.authoritativeProduct.availableStock,
        });
      } else {
        const err = res.error ?? {
          code: "NETWORK_ERROR" as DropErrorCode,
          message: "Unable to acquire inventory lock.",
        };
        dispatch({
          type: "RESERVE_ROLLBACK",
          code: err.code,
          message: err.message,
          authoritativeProduct: res.authoritativeProduct,
        });
        track("reserve.rollback", latency, {
          code: err.code,
          serverStock: res.authoritativeProduct.availableStock,
        });
      }
    } catch (err) {
      if (!isMountedRef.current || (err as Error)?.name === "AbortError") return;
      dispatch({
        type: "RESERVE_ROLLBACK",
        code: "NETWORK_ERROR",
        message: "Connection lost after retries. Optimistic lock rolled back.",
      });
      track("reserve.network_error", Math.round(performance.now() - t0));
    } finally {
      inFlightRef.current = false;
    }
  };

  const handleConfirmPayment = async () => {
    if (inFlightRef.current || state.status !== "reserved_held") return;

    inFlightRef.current = true;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const hold = state.hold;
    const t0 = performance.now();

    dispatch({ type: "START_PAYMENT" });
    track("payment.submit", undefined, {
      reservationId: hold.reservationId,
      amountInr: hold.totalAmountInr,
    });

    try {
      const res = await executeConfirmWithRetry(hold, controller.signal);
      if (!isMountedRef.current) return;

      const latency = Math.round(performance.now() - t0);

      if (res.ok && res.receipt) {
        const confirmedState: CheckoutState = {
          status: "confirmed",
          product: res.authoritativeProduct,
          receipt: res.receipt,
        };
        dispatch({
          type: "PAYMENT_SUCCESS",
          receipt: res.receipt,
          authoritativeProduct: res.authoritativeProduct,
        });
        broadcastState(confirmedState);
        track("payment.settled", latency, { orderId: res.receipt.orderId });
      } else {
        const err = res.error ?? {
          code: "PAYMENT_DECLINED" as DropErrorCode,
          message: "Payment authorization failed.",
        };
        dispatch({
          type: "PAYMENT_ROLLBACK",
          code: err.code,
          message: err.message,
          authoritativeProduct: res.authoritativeProduct,
        });
        track("payment.rollback", latency, { code: err.code });
      }
    } catch (err) {
      if (!isMountedRef.current || (err as Error)?.name === "AbortError") return;
      dispatch({
        type: "PAYMENT_ROLLBACK",
        code: "NETWORK_ERROR",
        message: "Payment request timed out. Hold remains active—retry safely.",
      });
      track("payment.network_error", Math.round(performance.now() - t0));
    } finally {
      inFlightRef.current = false;
    }
  };

  const handleReleaseHold = async () => {
    if (state.status !== "reserved_held" || inFlightRef.current) return;
    const hold = state.hold;

    if (apiBaseUrl) {
      try {
        const res = await fetch(`${apiBaseUrl}/release`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reservationId: hold.reservationId }),
        });
        const data = (await res.json()) as { authoritativeProduct: DropProduct };
        if (isMountedRef.current && isValidProduct(data.authoritativeProduct)) {
          const nextState = createInitialState(data.authoritativeProduct);
          dispatch({ type: "SYNC_CATALOG", product: data.authoritativeProduct });
          broadcastState(nextState);
        }
        return;
      } catch {
        // Fallback below
      }
    }

    const store = mockStoreRef.current;
    if (store.holds.has(hold.reservationId)) {
      store.holds.delete(hold.reservationId);
      store.product = {
        ...store.product,
        availableStock: store.product.availableStock + hold.quantity,
        version: store.product.version + 1,
      };
    }
    const nextState = createInitialState({ ...store.product });
    track("hold.manual_release", undefined, { reservationId: hold.reservationId });
    dispatch({ type: "SYNC_CATALOG", product: { ...store.product } });
    broadcastState(nextState);
  };

  const handleResetDemo = () => {
    abortRef.current?.abort();
    inFlightRef.current = false;
    mockStoreRef.current = {
      product: { ...initialProduct },
      holds: new Map(),
      idempotencyCache: new Map(),
      confirmedReceipts: new Map(),
    };
    setChaosMode("NORMAL");
    const resetState = createInitialState({ ...initialProduct });
    track("demo.reset");
    dispatch({ type: "SYNC_CATALOG", product: { ...initialProduct } });
    broadcastState(resetState);
  };

  const displayedStock =
    state.status === "reserving"
      ? state.optimisticStock
      : state.product.availableStock;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-4 md:p-8 font-sans">
      <div
        className={`mx-auto grid grid-cols-1 gap-6 ${
          showDevPanel ? "max-w-5xl lg:grid-cols-12" : "max-w-xl"
        }`}
      >
        {/* PRIMARY CHECKOUT EXPERIENCE */}
        <section
          className={`${
            showDevPanel ? "lg:col-span-7" : ""
          } bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl flex flex-col justify-between`}
        >
          <div>
            {/* Top Status Strip */}
            <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-slate-800">
              <span className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-wider px-3 py-1 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                Live Drop • {state.product.sku}
              </span>

              <div className="flex items-center gap-2 text-xs">
                <span className="text-slate-400">FSM:</span>
                <code className="px-2 py-0.5 rounded bg-slate-800 text-amber-300 font-mono">
                  {state.status}
                  {"attempt" in state && state.attempt > 1
                    ? ` (retry #${state.attempt})`
                    : ""}
                </code>
              </div>
            </div>

            {/* Product Summary */}
            <div className="mt-5">
              <h1 className="text-2xl font-bold tracking-tight text-white">
                {state.product.name}
              </h1>
              <p className="text-sm text-slate-400 mt-1">
                {state.product.subtitle}
              </p>

              <div className="mt-5 flex items-baseline justify-between bg-slate-950/70 border border-slate-800/80 rounded-xl p-4">
                <div>
                  <div className="text-xs text-slate-400 uppercase tracking-wider">
                    Drop Price
                  </div>
                  <div className="text-3xl font-bold text-white mt-0.5">
                    {formatInr(state.product.priceInr)}
                  </div>
                </div>

                <div className="text-right">
                  <div className="text-xs text-slate-400 uppercase tracking-wider">
                    {state.status === "reserving"
                      ? "Optimistic Stock"
                      : "Available Pool"}
                  </div>
                  <div
                    className={`text-2xl font-mono font-bold mt-0.5 ${
                      displayedStock === 0
                        ? "text-rose-400"
                        : displayedStock <= 2
                        ? "text-amber-400"
                        : "text-emerald-400"
                    }`}
                  >
                    {displayedStock} units
                  </div>
                </div>
              </div>
            </div>

            {/* Price-Revision / Live Restock Banner */}
            {state.status === "idle" && state.bannerNotice && (
              <div
                role="alert"
                className="mt-4 p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-sm flex items-start justify-between gap-3"
              >
                <span>{state.bannerNotice.message}</span>
                <button
                  type="button"
                  onClick={() => dispatch({ type: "DISMISS_NOTICE" })}
                  className="text-xs underline text-amber-300 shrink-0 cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            )}

            {/* State Machine View */}
            <div className="mt-6">
              {(state.status === "idle" ||
                state.status === "reserving" ||
                state.status === "failed") && (
                <div className="space-y-4">
                  {state.status === "failed" && (
                    <div
                      role="alert"
                      className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-200 text-sm"
                    >
                      <div className="font-semibold">
                        Rollback ({state.code})
                      </div>
                      <p className="mt-0.5 text-rose-300">{state.message}</p>
                    </div>
                  )}

                  <div className="flex items-center justify-between bg-slate-950/50 border border-slate-800 rounded-xl p-4">
                    <div>
                      <div className="text-sm font-medium text-slate-200">
                        Quantity
                      </div>
                      <div className="text-xs text-slate-400">
                        Limit {state.product.maxPerUser} per customer
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        aria-label="Decrease quantity"
                        disabled={
                          state.status === "reserving" || state.selectedQty <= 1
                        }
                        onClick={() =>
                          dispatch({
                            type: "SET_QTY",
                            qty: state.selectedQty - 1,
                          })
                        }
                        className="h-9 w-9 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 font-bold cursor-pointer"
                      >
                        -
                      </button>
                      <span className="w-6 text-center font-mono font-semibold">
                        {state.selectedQty}
                      </span>
                      <button
                        type="button"
                        aria-label="Increase quantity"
                        disabled={
                          state.status === "reserving" ||
                          state.selectedQty >=
                            Math.min(
                              state.product.maxPerUser,
                              state.product.availableStock
                            )
                        }
                        onClick={() =>
                          dispatch({
                            type: "SET_QTY",
                            qty: state.selectedQty + 1,
                          })
                        }
                        className="h-9 w-9 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 font-bold cursor-pointer"
                      >
                        +
                      </button>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={state.status === "reserving"}
                    onClick={handleReserve}
                    className="w-full py-3.5 px-5 rounded-xl font-semibold text-slate-950 bg-emerald-400 hover:bg-emerald-300 disabled:bg-emerald-400/60 transition cursor-pointer"
                  >
                    {state.status === "reserving"
                      ? state.attempt > 1
                        ? `Retrying Atomic Lock (Attempt ${state.attempt}/${MAX_RETRY_ATTEMPTS})...`
                        : "Acquiring Atomic Inventory Lock..."
                      : `Reserve Inventory • ${formatInr(
                          state.product.priceInr * state.selectedQty
                        )}`}
                  </button>
                </div>
              )}

              {(state.status === "reserved_held" ||
                state.status === "payment_pending") && (
                <div className="space-y-4">
                  <div className="p-4 rounded-xl bg-indigo-500/10 border border-indigo-500/30">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold uppercase tracking-wider text-indigo-300">
                        Stock Locked • {state.hold.reservationId}
                      </span>
                      <HoldCountdownBadge
                        expiresAtMs={state.hold.expiresAtMs}
                        onExpire={handleHoldExpired}
                      />
                    </div>

                    <div className="mt-3 grid grid-cols-2 gap-2 text-xs text-slate-300">
                      <div>
                        Reserved Qty:{" "}
                        <strong className="text-white">
                          {state.hold.quantity} unit(s)
                        </strong>
                      </div>
                      <div className="text-right">
                        Total Due:{" "}
                        <strong className="text-white">
                          {formatInr(state.hold.totalAmountInr)}
                        </strong>
                      </div>
                    </div>
                  </div>

                  {state.status === "reserved_held" && state.paymentError && (
                    <div
                      role="alert"
                      className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-200 text-xs"
                    >
                      {state.paymentError}
                    </div>
                  )}

                  <div className="flex gap-3">
                    <button
                      type="button"
                      disabled={state.status === "payment_pending"}
                      onClick={handleConfirmPayment}
                      className="flex-1 py-3.5 px-5 rounded-xl font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-60 transition cursor-pointer"
                    >
                      {state.status === "payment_pending"
                        ? state.attempt > 1
                          ? `Retrying Settlement (${state.attempt}/${MAX_RETRY_ATTEMPTS})...`
                          : "Settling Idempotent Payment..."
                        : `Pay ${formatInr(state.hold.totalAmountInr)} Now`}
                    </button>

                    {state.status === "reserved_held" && (
                      <button
                        type="button"
                        onClick={handleReleaseHold}
                        className="px-4 py-3.5 rounded-xl text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
                      >
                        Release Hold
                      </button>
                    )}
                  </div>
                </div>
              )}

              {state.status === "confirmed" && (
                <div className="p-5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 space-y-3">
                  <div className="text-emerald-300 font-bold text-lg">
                    Order Confirmed • {state.receipt.orderId}
                  </div>
                  <p className="text-sm text-slate-300">
                    Settled{" "}
                    <strong>{formatInr(state.receipt.paidAmountInr)}</strong>{" "}
                    for <strong>{state.receipt.quantity} unit(s)</strong> under
                    reservation{" "}
                    <code className="text-xs bg-slate-900 px-1.5 py-0.5 rounded">
                      {state.receipt.reservationId}
                    </code>
                    .
                  </p>
                  {!apiBaseUrl && (
                    <button
                      type="button"
                      onClick={handleResetDemo}
                      className="mt-2 px-4 py-2 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-white cursor-pointer"
                    >
                      Reset Drop Pool
                    </button>
                  )}
                </div>
              )}

              {state.status === "expired" && (
                <div className="p-5 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-3">
                  <div className="text-amber-300 font-bold">
                    Reservation Hold Expired
                  </div>
                  <p className="text-sm text-slate-300">
                    Hold{" "}
                    <code className="text-xs bg-slate-900 px-1.5 py-0.5 rounded">
                      {state.lastHold.reservationId}
                    </code>{" "}
                    timed out and returned{" "}
                    <strong>{state.lastHold.quantity} unit(s)</strong> to the
                    shared pool.
                  </p>
                  <button
                    type="button"
                    onClick={() =>
                      dispatch({
                        type: "SYNC_CATALOG",
                        product: { ...mockStoreRef.current.product },
                      })
                    }
                    className="px-4 py-2 rounded-lg text-xs font-semibold bg-amber-400 text-slate-950 hover:bg-amber-300 cursor-pointer"
                  >
                    Re-Sync Live Inventory
                  </button>
                </div>
              )}

              {state.status === "sold_out" && (
                <div className="p-5 rounded-xl bg-rose-500/10 border border-rose-500/30 space-y-3">
                  <div className="text-rose-300 font-bold">Drop Sold Out</div>
                  <p className="text-sm text-slate-300">{state.reason}</p>
                  {!apiBaseUrl && (
                    <button
                      type="button"
                      onClick={handleResetDemo}
                      className="px-4 py-2 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-white cursor-pointer"
                    >
                      Restock Demo Inventory
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="mt-6 pt-4 border-t border-slate-800 flex items-center justify-between text-xs text-slate-500">
            <span>
              {apiBaseUrl
                ? `Connected: ${apiBaseUrl}`
                : "Mode: Atomic Simulator + Cross-Tab Sync"}
            </span>
            {!apiBaseUrl && (
              <button
                type="button"
                onClick={handleResetDemo}
                className="text-slate-400 hover:text-white underline cursor-pointer"
              >
                Reset Simulation
              </button>
            )}
          </div>
        </section>

        {/* OBSERVABILITY & CHAOS HARNESS */}
        {showDevPanel && (
          <aside className="lg:col-span-5 space-y-6">
            {!apiBaseUrl && (
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold uppercase tracking-wider text-slate-200">
                    Concurrency & Chaos Harness
                  </h2>
                  <label className="text-xs text-slate-400 flex items-center gap-1.5">
                    TTL:
                    <select
                      value={holdSeconds}
                      onChange={(e) => setHoldSeconds(Number(e.target.value))}
                      className="bg-slate-800 text-slate-200 rounded px-1.5 py-0.5 border border-slate-700"
                    >
                      <option value={8}>8s (Fast Expiry)</option>
                      <option value={45}>45s (Standard)</option>
                    </select>
                  </label>
                </div>
                <p className="text-xs text-slate-400 mt-1">
                  Inject edge cases to verify backoff, rollback & reconciliation:
                </p>

                <div className="mt-3 grid grid-cols-1 gap-2">
                  {(
                    [
                      ["NORMAL", "Normal Atomic Reservation & Settlement"],
                      [
                        "TRANSIENT_503_RECOVER",
                        "Transient 503 Spike (Auto-Retry & Recover)",
                      ],
                      [
                        "RACE_LAST_ITEM_LOST",
                        "Contention: Lose Final Unit Mid-Lock",
                      ],
                      [
                        "PRICE_REVISED_MID_DROP",
                        "Conflict: Price Updated Mid-Drop",
                      ],
                      ["PAYMENT_DECLINED", "PSP Decline (Preserve Active Hold)"],
                      [
                        "HOLD_EXPIRED_ON_PAY",
                        "Race: Hold Expires During Payment",
                      ],
                    ] as Array<[ChaosMode, string]>
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setChaosMode(mode)}
                      className={`text-left px-3 py-2 rounded-lg text-xs border transition cursor-pointer ${
                        chaosMode === mode
                          ? "bg-indigo-500/20 border-indigo-400 text-indigo-200 font-semibold"
                          : "bg-slate-950/60 border-slate-800 text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Live Core Web Vitals */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
              <h2 className="text-sm font-bold uppercase tracking-wider text-slate-200">
                Production Core Web Vitals
              </h2>
              <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-2.5">
                  <div className="text-[11px] text-slate-400">LCP</div>
                  <div className="text-sm font-mono font-bold text-emerald-400 mt-0.5">
                    {vitals.lcpMs !== null ? `${vitals.lcpMs}ms` : "—"}
                  </div>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-2.5">
                  <div className="text-[11px] text-slate-400">Max INP</div>
                  <div className="text-sm font-mono font-bold text-emerald-400 mt-0.5">
                    {vitals.maxInpMs !== null ? `${vitals.maxInpMs}ms` : "—"}
                  </div>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-2.5">
                  <div className="text-[11px] text-slate-400">CLS</div>
                  <div className="text-sm font-mono font-bold text-emerald-400 mt-0.5">
                    {vitals.cls}
                  </div>
                </div>
              </div>
            </div>

            {/* Structured Telemetry Stream */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
              <h2 className="text-sm font-bold uppercase tracking-wider text-slate-200">
                Checkout Telemetry Stream
              </h2>
              <div className="mt-3 space-y-2 max-h-60 overflow-y-auto pr-1">
                {events.length === 0 ? (
                  <div className="text-xs text-slate-500">
                    Interact with checkout to emit structured events...
                  </div>
                ) : (
                  events.map((ev) => (
                    <div
                      key={ev.id}
                      className="text-[11px] font-mono bg-slate-950 border border-slate-800/90 rounded-lg p-2"
                    >
                      <div className="flex items-center justify-between text-slate-300">
                        <span className="text-emerald-400 font-semibold">
                          {ev.event}
                        </span>
                        <span className="text-slate-500">
                          {ev.latencyMs !== undefined
                            ? `${ev.latencyMs}ms • `
                            : ""}
                          {ev.ts}
                        </span>
                      </div>
                      {ev.meta && (
                        <div className="text-slate-400 mt-1 break-all">
                          {JSON.stringify(ev.meta)}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}