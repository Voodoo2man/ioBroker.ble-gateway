import type * as Dbus from 'dbus-next';
type PairStage = 'systemBus' | 'bluezOwner' | 'objectManager' | 'initialIdle' | 'initialStatus' | 'discoverySignals' | 'discoveryFilter' | 'startDiscovery' | 'freshAdvertisement' | 'verifyDiscovery' | 'stopDiscovery' | 'idleAfterDiscovery' | 'deviceProxy' | 'registerAgent' | 'pairableStatus' | 'temporaryPairableTimeout' | 'temporaryPairable' | 'idleBeforePair' | 'pair' | 'verifyBond' | 'disconnectPairingLink' | 'verifyFinalIdle' | 'cancelPairing' | 'cleanupDiscovery' | 'restorePairable' | 'unregisterAgent' | 'cleanupIdle' | 'closeSystemBus';
export interface PairDiagnostic {
    stage: PairStage;
    state: 'started' | 'completed' | 'failed';
    durationMs?: number;
    code?: string;
    dbusError?: string;
    detail?: string;
}
export interface PairOptions {
    name?: string;
    allowTemporaryPairable?: boolean;
    signal?: AbortSignal;
    diagnostic?: (event: PairDiagnostic) => void;
}
export interface PairResult {
    paired: boolean;
    bonded: boolean;
    newlyBonded: boolean;
}
/** Read-only preflight before releasing the raw worker. Never starts BlueZ or discovery. */
export declare function assertBluezControllerIdle(hci: number, dbusFactory?: () => typeof Dbus): Promise<void>;
/**
 * Pair a single, freshly discovered peripheral on an idle local controller.
 * The optional D-Bus factory is injectable for unit tests; production loads lazily.
 */
export declare function pairLocalBluez(hci: number, address: string, options: PairOptions, dbusFactory?: () => typeof Dbus): Promise<PairResult>;
export {};
