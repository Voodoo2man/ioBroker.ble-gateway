"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RawControllerClient = void 0;
const node_child_process_1 = require("node:child_process");
const node_path_1 = require("node:path");
class RawControllerClient {
    host;
    launch;
    child;
    expectedExit = false;
    pending = new Map();
    counter = 0;
    connectionIdOffset = 0;
    powerState = 'unknown';
    scanning = false;
    holding = false;
    connections = [];
    onAdvertisement;
    lastAdvertisement = 0;
    constructor(host, launch = (hci, connectionIdOffset) => (0, node_child_process_1.fork)((0, node_path_1.join)(__dirname, 'raw-controller-worker.js'), [String(hci), String(connectionIdOffset)], {
        execArgv: [],
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })) {
        this.host = host;
        this.launch = launch;
    }
    async open(hci) {
        if (!this.child) {
            const child = this.launch(hci, this.connectionIdOffset);
            this.child = child;
            this.expectedExit = false;
            child.on('message', message => this.receive(child, message));
            child.once('error', error => {
                if (child.pid === undefined) {
                    this.fail(child, error);
                }
                else {
                    this.host.log('warn', error.message);
                    child.kill('SIGTERM');
                }
            });
            child.once('exit', (code, signal) => this.fail(child, new Error(`Raw controller worker exited (${code ?? signal})`)));
        }
        await this.waitPoweredOn();
    }
    get size() {
        return this.connections.length;
    }
    list() {
        return this.connections.slice();
    }
    hasOwner(owner) {
        return this.connections.some(c => c.owner === owner);
    }
    isHoldingScan() {
        return this.holding;
    }
    getPowerState() {
        return this.powerState;
    }
    isPoweredOn() {
        return this.powerState === 'poweredOn';
    }
    isScanning() {
        return this.scanning;
    }
    silentMs() {
        return this.scanning ? Date.now() - this.lastAdvertisement : 0;
    }
    waitPoweredOn() {
        return this.call('waitPoweredOn', [], 17000);
    }
    start(handler) {
        this.onAdvertisement = handler;
        return this.call('start', []);
    }
    stop() {
        return this.child ? this.call('stop', []) : Promise.resolve();
    }
    restart() {
        return this.child ? this.call('restart', []) : Promise.resolve();
    }
    async prepareBonding() {
        if (!this.child || this.pending.size || this.size) {
            throw Object.assign(new Error('Local Bluetooth controller has active or pending work'), {
                code: 'BONDING_BUSY',
            });
        }
        try {
            await this.call('prepareBonding', [], 10000);
        }
        catch (e) {
            if (e instanceof Error && e.message.endsWith('timed out')) {
                throw Object.assign(new Error('Bluetooth worker handover could not be verified'), {
                    code: 'BONDING_RECOVERY_REQUIRED',
                });
            }
            throw e;
        }
        await this.exitWorker();
    }
    async shutdown() {
        if (!this.child) {
            return;
        }
        try {
            await this.call('shutdown', [], 10000);
        }
        finally {
            await this.exitWorker();
        }
    }
    connect = (...args) => this.call('connect', args);
    subscribe = (...args) => this.call('subscribe', args);
    unsubscribe = (...args) => this.call('unsubscribe', args);
    write = (...args) => this.call('write', args);
    writeAndSubscribe = (...args) => this.call('writeAndSubscribe', args);
    read = (...args) => this.call('read', args);
    descriptors = (...args) => this.call('descriptors', args);
    readDescriptor = (...args) => this.call('readDescriptor', args);
    writeDescriptor = (...args) => this.call('writeDescriptor', args);
    disconnect = (...args) => this.call('disconnect', args);
    dropOwner = (...args) => this.child && !this.expectedExit ? this.call('dropOwner', args) : Promise.resolve(0);
    disconnectAll = (...args) => this.child ? this.call('disconnectAll', args) : Promise.resolve();
    async exitWorker() {
        const child = this.child;
        if (!child) {
            return;
        }
        this.expectedExit = true;
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                // Even a forced exit has to be observed before handing over the radio.
            }, 2000);
            const deadline = setTimeout(() => {
                clearTimeout(timer);
                reject(Object.assign(new Error('Could not verify release of the raw Bluetooth controller'), {
                    code: 'BONDING_RECOVERY_REQUIRED',
                }));
            }, 5000);
            child.once('exit', () => {
                clearTimeout(timer);
                clearTimeout(deadline);
                resolve();
            });
            child.kill('SIGTERM');
        });
    }
    call(method, args, timeout) {
        const child = this.child;
        if (!child?.connected || this.expectedExit) {
            return Promise.reject(new Error('Local Bluetooth controller unavailable'));
        }
        const id = ++this.counter;
        return new Promise((resolve, reject) => {
            // GATT/scan operations keep the existing proxy's own operation
            // deadlines (including its serialized queue). Only maintenance
            // control calls have an additional bounded IPC deadline.
            const timer = timeout === undefined
                ? undefined
                : setTimeout(() => {
                    this.pending.delete(id);
                    reject(new Error(`Local Bluetooth operation ${method} timed out`));
                }, timeout);
            this.pending.set(id, { resolve, reject, timer });
            const failed = (error) => {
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
            }
            catch (e) {
                failed(e instanceof Error ? e : new Error(String(e)));
            }
        });
    }
    receive(child, message) {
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
                    }
                    else {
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
                const connectionChanged = this.scanning !== message.scanning ||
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
    fail(child, error) {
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
exports.RawControllerClient = RawControllerClient;
//# sourceMappingURL=raw-controller-client.js.map