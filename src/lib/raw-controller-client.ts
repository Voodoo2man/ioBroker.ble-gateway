import { fork, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import type { GattProxy } from './gatt-proxy';
import type { WorkerEvent, GattMethod } from './raw-controller-worker';
import type { AdvertisementHandler } from './scanner';
import type { GattConnectionInfo } from '../types';

export type LocalGatt = Pick<GattProxy, 'size' | 'list' | 'hasOwner' | 'isHoldingScan' | GattMethod>;
export interface LocalScanner {
    getPowerState(): string;
    isPoweredOn(): boolean;
    isScanning(): boolean;
    silentMs(): number;
    waitPoweredOn(timeoutMs?: number): Promise<void>;
    start(handler: AdvertisementHandler): Promise<void>;
    stop(): Promise<void>;
    restart(): Promise<void>;
    suspend?(): Promise<void>;
    resume?(): Promise<void>;
}
export interface RawControllerHost {
    log: (level: 'info' | 'warn' | 'error' | 'debug', message: string) => void;
    state: (powerChanged: boolean, connectionChanged: boolean) => void;
    push: (owner: string, command: string, message: unknown) => void;
    lost: (error: Error) => void;
    advertisement: AdvertisementHandler;
}
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout };

export class RawControllerClient implements LocalGatt, LocalScanner {
    private child?: ChildProcess;
    private expectedExit = false;
    private pending = new Map<number, Pending>();
    private counter = 0;
    private connectionIdOffset = 0;
    private powerState = 'unknown';
    private scanning = false;
    private holding = false;
    private connections: GattConnectionInfo[] = [];
    private onAdvertisement?: AdvertisementHandler;
    private lastAdvertisement = 0;
    public constructor(
        private readonly host: RawControllerHost,
        private readonly launch = (hci: number, connectionIdOffset: number) =>
            fork(join(__dirname, 'raw-controller-worker.js'), [String(hci), String(connectionIdOffset)], {
                execArgv: [],
                serialization: 'advanced',
                stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            }),
    ) {}

    public async open(hci: number): Promise<void> {
        if (!this.child) {
            const child = this.launch(hci, this.connectionIdOffset);
            this.child = child;
            this.expectedExit = false;
            child.on('message', message => this.receive(child, message as WorkerEvent));
            child.once('error', error => {
                if (child.pid === undefined) {
                    this.fail(child, error);
                } else {
                    this.host.log('warn', error.message);
                    child.kill('SIGTERM');
                }
            });
            child.once('exit', (code, signal) =>
                this.fail(child, new Error(`Raw controller worker exited (${code ?? signal})`)),
            );
        }
        await this.waitPoweredOn();
    }
    public get size(): number {
        return this.connections.length;
    }
    public list(): GattConnectionInfo[] {
        return this.connections.slice();
    }
    public hasOwner(owner: string): boolean {
        return this.connections.some(c => c.owner === owner);
    }
    public isHoldingScan(): boolean {
        return this.holding;
    }
    public getPowerState(): string {
        return this.powerState;
    }
    public isPoweredOn(): boolean {
        return this.powerState === 'poweredOn';
    }
    public isScanning(): boolean {
        return this.scanning;
    }
    public silentMs(): number {
        return this.scanning ? Date.now() - this.lastAdvertisement : 0;
    }
    public waitPoweredOn(): Promise<void> {
        return this.call('waitPoweredOn', [], 17000);
    }
    public start(handler: AdvertisementHandler): Promise<void> {
        this.onAdvertisement = handler;
        return this.call('start', []);
    }
    public stop(): Promise<void> {
        return this.child ? this.call('stop', []) : Promise.resolve();
    }
    public restart(): Promise<void> {
        return this.child ? this.call('restart', []) : Promise.resolve();
    }
    public async prepareBonding(): Promise<void> {
        if (!this.child || this.pending.size || this.size) {
            throw Object.assign(new Error('Local Bluetooth controller has active or pending work'), {
                code: 'BONDING_BUSY',
            });
        }
        try {
            await this.call('prepareBonding', [], 10000);
        } catch (e) {
            if (e instanceof Error && e.message.endsWith('timed out')) {
                throw Object.assign(new Error('Bluetooth worker handover could not be verified'), {
                    code: 'BONDING_RECOVERY_REQUIRED',
                });
            }
            throw e;
        }
        await this.exitWorker();
    }
    public async shutdown(): Promise<void> {
        if (!this.child) {
            return;
        }
        try {
            await this.call('shutdown', [], 10000);
        } finally {
            await this.exitWorker();
        }
    }
    public connect: GattProxy['connect'] = (...args) => this.call('connect', args);
    public subscribe: GattProxy['subscribe'] = (...args) => this.call('subscribe', args);
    public unsubscribe: GattProxy['unsubscribe'] = (...args) => this.call('unsubscribe', args);
    public write: GattProxy['write'] = (...args) => this.call('write', args);
    public writeAndSubscribe: GattProxy['writeAndSubscribe'] = (...args) => this.call('writeAndSubscribe', args);
    public read: GattProxy['read'] = (...args) => this.call('read', args);
    public descriptors: GattProxy['descriptors'] = (...args) => this.call('descriptors', args);
    public readDescriptor: GattProxy['readDescriptor'] = (...args) => this.call('readDescriptor', args);
    public writeDescriptor: GattProxy['writeDescriptor'] = (...args) => this.call('writeDescriptor', args);
    public disconnect: GattProxy['disconnect'] = (...args) => this.call('disconnect', args);
    public dropOwner: GattProxy['dropOwner'] = (...args) =>
        this.child && !this.expectedExit ? this.call('dropOwner', args) : Promise.resolve(0);
    public disconnectAll: GattProxy['disconnectAll'] = (...args) =>
        this.child ? this.call('disconnectAll', args) : Promise.resolve();
    private async exitWorker(): Promise<void> {
        const child = this.child;
        if (!child) {
            return;
        }
        this.expectedExit = true;
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                // Even a forced exit has to be observed before handing over the radio.
            }, 2000);
            const deadline = setTimeout(() => {
                clearTimeout(timer);
                reject(
                    Object.assign(new Error('Could not verify release of the raw Bluetooth controller'), {
                        code: 'BONDING_RECOVERY_REQUIRED',
                    }),
                );
            }, 5000);
            child.once('exit', () => {
                clearTimeout(timer);
                clearTimeout(deadline);
                resolve();
            });
            child.kill('SIGTERM');
        });
    }
    private call<T>(method: string, args: unknown[], timeout?: number): Promise<T> {
        const child = this.child;
        if (!child?.connected || this.expectedExit) {
            return Promise.reject(new Error('Local Bluetooth controller unavailable'));
        }
        const id = ++this.counter;
        return new Promise((resolve, reject) => {
            // GATT/scan operations keep the existing proxy's own operation
            // deadlines (including its serialized queue). Only maintenance
            // control calls have an additional bounded IPC deadline.
            const timer =
                timeout === undefined
                    ? undefined
                    : setTimeout(() => {
                          this.pending.delete(id);
                          reject(new Error(`Local Bluetooth operation ${method} timed out`));
                      }, timeout);
            this.pending.set(id, { resolve, reject, timer });
            const failed = (error: Error | null): void => {
                if (!error) {
                    return;
                }
                const p = this.pending.get(id);
                if (p) {
                    this.pending.delete(id);
                    clearTimeout(p.timer);
                    p.reject(error);
                }
            };
            try {
                child.send({ id, method, args }, failed);
            } catch (e) {
                failed(e instanceof Error ? e : new Error(String(e)));
            }
        });
    }
    private receive(child: ChildProcess, message: WorkerEvent): void {
        if (this.child !== child) {
            return;
        }
        switch (message.type) {
            case 'reply': {
                const p = this.pending.get(message.id);
                if (p) {
                    this.pending.delete(message.id);
                    clearTimeout(p.timer);
                    if (message.error !== undefined) {
                        p.reject(Object.assign(new Error(message.error), { code: message.code }));
                    } else {
                        p.resolve(message.result);
                    }
                }
                break;
            }
            case 'advertisement':
                this.lastAdvertisement = Date.now();
                (this.onAdvertisement ?? this.host.advertisement)(message.adv, undefined);
                break;
            case 'log':
                this.host.log(message.level, message.message);
                break;
            case 'push':
                this.host.push(message.owner, message.command, message.message);
                break;
            case 'state': {
                const powerChanged = this.powerState !== message.powerState;
                const connectionChanged =
                    this.scanning !== message.scanning ||
                    this.holding !== message.holding ||
                    JSON.stringify(this.connections) !== JSON.stringify(message.connections);
                if (!this.scanning && message.scanning) {
                    this.lastAdvertisement = Date.now();
                }
                this.powerState = message.powerState;
                this.scanning = message.scanning;
                this.holding = message.holding;
                this.connections = message.connections;
                for (const connection of this.connections) {
                    const id = /^gatt(\d+)$/.exec(connection.connectionId);
                    if (id) {
                        this.connectionIdOffset = Math.max(this.connectionIdOffset, Number(id[1]));
                    }
                }
                if (powerChanged || connectionChanged) {
                    this.host.state(powerChanged, connectionChanged);
                }
                break;
            }
        }
    }
    private fail(child: ChildProcess, error: Error): void {
        if (this.child !== child) {
            return;
        }
        this.child = undefined;
        for (const p of this.pending.values()) {
            clearTimeout(p.timer);
            p.reject(error);
        }
        this.pending.clear();
        for (const c of this.connections) {
            this.host.push(c.owner, 'gattDisconnected', {
                connectionId: c.connectionId,
                address: c.address,
                reason: error.message,
            });
        }
        this.connections = [];
        this.powerState = 'unknown';
        this.scanning = this.holding = false;
        this.host.state(true, true);
        if (!this.expectedExit) {
            this.host.lost(error);
        }
    }
}
