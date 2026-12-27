const { fork } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { join } = require('node:path');
const { expect } = require('chai');
const { RawControllerClient } = require('../../build/lib/raw-controller-client');
const { createWorkerRuntime } = require('../../build/lib/raw-controller-worker');
const address = 'aa:bb:cc:dd:ee:ff';
const owner = 'test.0';

async function waitFor(predicate) {
    for (let tries = 0; tries < 200; tries++) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('test condition not met');
}

describe('isolated Raw HCI worker handover', function () {
    this.timeout(12000);
    let worker;
    let children;
    let advertisements;
    let lost;
    beforeEach(() => {
        children = [];
        advertisements = [];
        lost = [];
        worker = new RawControllerClient({
            log: () => {},
            state: () => {},
            push: () => {},
            lost: error => lost.push(error),
            advertisement: adv => advertisements.push(adv),
        }, (hci, offset) => {
            const child = fork(join(__dirname, '../fixtures/raw-worker-fixture.js'), [String(hci), String(offset)], {
                execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            });
            children.push(child);
            return child;
        });
    });
    afterEach(async () => {
        await worker.shutdown().catch(() => undefined);
        for (const child of children) {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
    });
    it('forwards binary advertisements, preserves GATT semantics, exits before reopening and never reuses IDs', async () => {
        await worker.open(0);
        await worker.start(adv => advertisements.push(adv));
        await waitFor(() => advertisements.length > 0);
        expect(advertisements[0].manufacturerData).to.deep.equal(Buffer.from('3412', 'hex'));
        const first = await worker.connect(owner, {address});
        expect(first.connectionId).to.equal('gatt1');
        expect(await worker.read(owner, {...first, characteristic: 'fff1'})).to.equal('abcd');
        await worker.prepareBonding().then(
            () => { throw new Error('must not release an active GATT link'); },
            error => expect(error.code).to.equal('BONDING_BUSY'),
        );
        expect(children[0].signalCode).to.equal(null);
        await worker.disconnect(owner, first.connectionId);
        await worker.prepareBonding();
        expect(children[0].exitCode !== null || children[0].signalCode !== null).to.equal(true);
        expect(lost).to.deep.equal([]);
        const before = advertisements.length;
        await worker.open(0);
        await worker.start(adv => advertisements.push(adv));
        await waitFor(() => advertisements.length > before);
        const second = await worker.connect(owner, {address});
        expect(second.connectionId).to.equal('gatt2');
        await worker.read(owner, {...first, characteristic: 'fff1'}).then(
            () => { throw new Error('stale connection was accepted'); },
            error => expect(error.message).to.include('Unknown or closed connection'),
        );
        expect(await worker.read(owner, {...second, characteristic: 'fff1'})).to.equal('abcd');
    });

    it('refuses handover while an unsolicited native link or connect exists', async () => {
        const noble = new EventEmitter();
        noble._state = 'poweredOn';
        noble.startScanningAsync = async () => {};
        noble.stopScanningAsync = async () => {};
        noble._bindings = {
            _aclStreams: { 64: {} },
            _handles: { 64: address },
            _connectionQueue: [],
            _hci: { isUserChannel: () => false },
        };
        const events = [];
        const runtime = createWorkerRuntime(noble, event => events.push(event));
        await runtime.start();
        await runtime.prepareBonding().then(
            () => { throw new Error('native link was released'); },
            error => expect(error.code).to.equal('BONDING_BUSY'),
        );
        expect(events.filter(e => e.type === 'state').at(-1).scanning).to.equal(true);
        await runtime.shutdown();
    });

    it('owner cleanup is a harmless no-op during the proven-idle handover before worker exit', async () => {
        const noble = new EventEmitter();
        noble._state = 'poweredOn';
        noble.startScanningAsync = async () => {};
        let releaseStop;
        noble.stopScanningAsync = async () => new Promise(resolve => { releaseStop = resolve; });
        noble._bindings = {
            _aclStreams: {},
            _handles: {},
            _connectionQueue: [],
            _hci: { isUserChannel: () => false },
        };
        const runtime = createWorkerRuntime(noble, () => {});
        await runtime.start();
        const handover = runtime.prepareBonding();
        await waitFor(() => Boolean(releaseStop));
        expect(await runtime.request('dropOwner', [owner])).to.equal(0);
        await runtime.request('connect', [owner, {address}]).then(
            () => { throw new Error('new local GATT work must be rejected'); },
            error => expect(error.code).to.equal('BONDING_BUSY'),
        );
        releaseStop();
        await handover;
    });

    it('rejects pending requests and reports unexpected worker loss, without keeping an orphan', async () => {
        await worker.open(0);
        children[0].kill('SIGKILL');
        await waitFor(() => lost.length === 1);
        expect(worker.isPoweredOn()).to.equal(false);
        expect(worker.list()).to.deep.equal([]);
    });

    it('unload exits the raw worker and cancels all remaining connections', async () => {
        await worker.open(0);
        await worker.start(adv => advertisements.push(adv));
        await waitFor(() => advertisements.length > 0);
        await worker.connect(owner, {address});
        await worker.shutdown();
        expect(children[0].exitCode !== null || children[0].signalCode !== null).to.equal(true);
        expect(worker.list()).to.deep.equal([]);
        expect(lost).to.deep.equal([]);
    });
});
