import { Connection, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { calculatePumpPrice, calculateBondingCurveProgress } from './pumpMath';
import { recordMarketEvent } from './marketData';
import { recordLatestToken } from './liveTokenStore';
import type { TokenData } from '../types/token';

export const PUMP_FUN_PROGRAM_ID = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");

export interface BondingCurveState {
    mint: string;
    vTokensInBondingCurve: number;
    vSolInBondingCurve: number;
    realTokenReserves: number;
    realSolReserves: number;
    tokenTotalSupply: number;
    complete: boolean;
    price: number;
    bondingCurveProgress: number;
    lastUpdatedAt: number;
}

export interface BondingCurveUpdate extends BondingCurveState {
    previousVSol: number;
    deltaSol: number;
    isBuy: boolean;
    isLargeDrop: boolean;
    traderPublicKey: string;
}

type CurveListener = (update: BondingCurveUpdate) => void;

interface ActiveWatch {
    mint: string;
    curvePda: PublicKey;
    subId: number | null;
    state: BondingCurveState | null;
    listeners: Set<CurveListener>;
    lastDispatchedAt: number;
    subscribedAt: number;
}

const activeWatches = new Map<string, ActiveWatch>();
const knownPdas = new Map<string, PublicKey>();

export function getBondingCurvePda(mintAddress: string): PublicKey | null {
    if (knownPdas.has(mintAddress)) {
        return knownPdas.get(mintAddress)!;
    }
    try {
        const mint = new PublicKey(mintAddress);
        const [bondingCurve] = PublicKey.findProgramAddressSync(
            [Buffer.from("bonding-curve"), mint.toBuffer()],
            PUMP_FUN_PROGRAM_ID
        );
        knownPdas.set(mintAddress, bondingCurve);
        return bondingCurve;
    } catch {
        return null;
    }
}

export function parseBondingCurveBuffer(mint: string, data: Buffer): BondingCurveState | null {
    if (!data || data.length < 48) {
        return null;
    }

    try {
        const vTokensInBondingCurve = Number(data.readBigUInt64LE(8));
        const vSolInBondingCurve = Number(data.readBigUInt64LE(16)) / LAMPORTS_PER_SOL;
        const realTokenReserves = Number(data.readBigUInt64LE(24));
        const realSolReserves = Number(data.readBigUInt64LE(32)) / LAMPORTS_PER_SOL;
        const tokenTotalSupply = Number(data.readBigUInt64LE(40));
        const complete = data[48] === 1 || data[data.length - 1] === 1;

        if (vTokensInBondingCurve <= 0 || vSolInBondingCurve <= 0) {
            return null;
        }

        const price = calculatePumpPrice(vSolInBondingCurve, vTokensInBondingCurve);
        const bondingCurveProgress = calculateBondingCurveProgress(vTokensInBondingCurve);

        return {
            mint,
            vTokensInBondingCurve,
            vSolInBondingCurve,
            realTokenReserves,
            realSolReserves,
            tokenTotalSupply,
            complete,
            price,
            bondingCurveProgress,
            lastUpdatedAt: Date.now()
        };
    } catch {
        return null;
    }
}

export async function fetchBondingCurveState(
    mintAddress: string,
    connection: Connection
): Promise<BondingCurveState | null> {
    const pda = getBondingCurvePda(mintAddress);
    if (!pda) return null;

    try {
        const account = await connection.getAccountInfo(pda);
        if (!account?.data) return null;
        return parseBondingCurveBuffer(mintAddress, account.data);
    } catch {
        return null;
    }
}

let tradeSequence = 0;

function handleAccountChange(
    watch: ActiveWatch,
    buffer: Buffer,
    baseToken?: Partial<TokenData>
) {
    const parsed = parseBondingCurveBuffer(watch.mint, buffer);
    if (!parsed) return;

    const previousState = watch.state;
    const previousVSol = previousState?.vSolInBondingCurve ?? 30.0;
    const deltaSol = parsed.vSolInBondingCurve - previousVSol;
    const isBuy = deltaSol >= 0;
    const absDelta = Math.abs(deltaSol);
    const isLargeDrop = deltaSol < -1.5 || (previousVSol > 31 && (previousVSol - parsed.vSolInBondingCurve) / previousVSol > 0.08);

    tradeSequence++;
    const traderKey = `trader_${watch.mint.slice(0, 6)}_${tradeSequence}`;
    // Never attribute anonymous bonding-curve account deltas to the creator wallet:
    // onAccountChange does not carry the tx signer, so attributing a >1.5 SOL sniper
    // profit-take to the creator causes false "CREATOR SOLD" panic exits (e.g. SEPE).
    const effectiveTraderKey = traderKey;

    const update: BondingCurveUpdate = {
        ...parsed,
        previousVSol,
        deltaSol,
        isBuy,
        isLargeDrop,
        traderPublicKey: effectiveTraderKey
    };

    watch.state = parsed;
    watch.lastDispatchedAt = Date.now();

    // Update latest token cache (listeners handle recordMarketEvent once)
    if (absDelta > 0.0001 || !previousState) {
        const syntheticEvent: TokenData = {
            mint: watch.mint,
            symbol: baseToken?.symbol || '',
            name: baseToken?.name || '',
            traderPublicKey: effectiveTraderKey,
            creatorPublicKey: baseToken?.creatorPublicKey || '',
            txType: isBuy ? 'buy' : 'sell',
            initialBuy: baseToken?.initialBuy || 0,
            bondingCurveKey: watch.curvePda.toBase58(),
            vTokensInBondingCurve: parsed.vTokensInBondingCurve,
            vSolInBondingCurve: parsed.vSolInBondingCurve,
            marketCapSol: parsed.vSolInBondingCurve,
            uri: baseToken?.uri || '',
            timestamp: Date.now(),
            lastSeenAt: Date.now()
        };

        recordLatestToken(syntheticEvent);
    }

    // Notify all listeners
    for (const listener of watch.listeners) {
        try {
            listener(update);
        } catch (err) {
            console.error('[BondingCurveWatcher] Listener error:', err);
        }
    }
}

/**
 * Watch real-time bonding curve account updates on Solana RPC.
 * Works on any standard Solana Connection (public or Helius).
 */
export function watchBondingCurve(
    mintAddress: string,
    connection: Connection,
    listener: CurveListener,
    baseToken?: Partial<TokenData>
): () => void {
    const pda = getBondingCurvePda(mintAddress);
    if (!pda) {
        return () => {};
    }

    let watch = activeWatches.get(mintAddress);
    if (!watch) {
        watch = {
            mint: mintAddress,
            curvePda: pda,
            subId: null,
            state: null,
            listeners: new Set(),
            lastDispatchedAt: Date.now(),
            subscribedAt: Date.now()
        };
        activeWatches.set(mintAddress, watch);

        try {
            const subId = connection.onAccountChange(
                pda,
                (accountInfo) => {
                    if (accountInfo?.data) {
                        handleAccountChange(watch!, accountInfo.data, baseToken);
                    }
                },
                'confirmed'
            );
            watch.subId = subId;
        } catch (err) {
            console.warn('[BondingCurveWatcher] onAccountChange failed:', err);
        }

        // Fetch initial curve state
        void connection.getAccountInfo(pda).then((acc) => {
            if (acc?.data && watch) {
                handleAccountChange(watch, acc.data, baseToken);
            }
        }).catch(() => {});
    }

    watch.listeners.add(listener);

    // If we already have state, invoke immediately
    if (watch.state) {
        try {
            listener({
                ...watch.state,
                previousVSol: watch.state.vSolInBondingCurve,
                deltaSol: 0,
                isBuy: true,
                isLargeDrop: false,
                traderPublicKey: `trader_${mintAddress.slice(0, 6)}_init`
            });
        } catch {}
    }

    // Return unwatch function
    return () => {
        unwatchBondingCurve(mintAddress, listener, connection);
    };
}

export function unwatchBondingCurve(
    mintAddress: string,
    listener: CurveListener,
    connection: Connection
): void {
    const watch = activeWatches.get(mintAddress);
    if (!watch) return;

    watch.listeners.delete(listener);

    if (watch.listeners.size === 0) {
        if (watch.subId !== null) {
            try {
                connection.removeAccountChangeListener(watch.subId);
            } catch {}
        }
        activeWatches.delete(mintAddress);
    }
}

export function getActiveWatchCount(): number {
    return activeWatches.size;
}

export function pruneStaleWatches(connection: Connection, maxAgeMs: number = 180_000, protectedMints: Set<string> = new Set()): void {
    const now = Date.now();
    for (const [mint, watch] of activeWatches.entries()) {
        if (protectedMints.has(mint)) continue;
        if ((now - watch.lastDispatchedAt) > maxAgeMs) {
            if (watch.subId !== null) {
                try {
                    connection.removeAccountChangeListener(watch.subId);
                } catch {}
            }
            activeWatches.delete(mint);
        }
    }
}
