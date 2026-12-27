// The patch is applied to noble's real HCI Gatt class; the ACL stream (the
// link to the device) is simulated: requests are recorded, responses injected.
const { EventEmitter } = require('node:events');
const { expect } = require('chai');
// The in-process adapter fixtures can patch the main cached Noble prototype
// before this suite runs. Load a fresh class, as the real raw child process does.
const gattPath = require.resolve('@stoprocent/noble/lib/hci-socket/gatt.js');
const originalGatt = require.cache[gattPath];
delete require.cache[gattPath];
const Gatt = require(gattPath);
if (originalGatt) require.cache[gattPath] = originalGatt;
else delete require.cache[gattPath];
const { applyNobleHciPatch, attErrorText, ATT_DEFAULT_MTU, RecentMtuRequests } = require('../../build/lib/noble-hci-patch');

const ATT_CID = 4;

class FakeAclStream extends EventEmitter {
    constructor() {
        super();
        this.sent = [];
        this.encryptCalls = 0;
    }
    write(cid, data) {
        this.sent.push(Buffer.from(data).toString('hex'));
    }
    encrypt() {
        this.encryptCalls++;
    }
}

function makeGatt(desiredMtu, address = 'aa:bb:cc:dd:ee:ff') {
    const acl = new FakeAclStream();
    const gatt = new Gatt(address, acl, desiredMtu);
    // one characteristic: declaration 0x000f, value 0x0010, CCCD 0x0011
    gatt._services = { fff0: {} };
    gatt._characteristics = { fff0: { fff1: { startHandle: 0x0f, valueHandle: 0x10, endHandle: 0x11, properties: 0x1a } } };
    const attErrors = [];
    gatt.on('attError', (_address, info) => attErrors.push(info));
    const respond = hex => acl.emit('data', ATT_CID, Buffer.from(hex, 'hex'));
    return { gatt, acl, attErrors, respond };
}

describe('noble HCI patch', () => {
    const ADDRESS = 'aa:bb:cc:dd:ee:ff';
    let recent;
    let now;
    let restored;
    beforeEach(() => {
        now = 0;
        restored = [];
        recent = new RecentMtuRequests(() => now);
    });
    before(() => {
        // Before any Gatt is created: the constructor binds onAclStreamData.
        expect(applyNobleHciPatch(Gatt.prototype, address => recent.take(address), mtu => restored.push(mtu))).to.equal(true);
    });

    it('is idempotent and refuses unknown prototypes', () => {
        expect(applyNobleHciPatch(Gatt.prototype)).to.equal(true);
        expect(applyNobleHciPatch({})).to.equal(false);
        expect(applyNobleHciPatch(null)).to.equal(false);
    });

    it('uses the smaller MTU when the device offers more than requested', () => {
        const { gatt, acl, respond } = makeGatt(256);
        const mtus = [];
        gatt.on('mtu', (_a, mtu) => mtus.push(mtu));
        gatt.exchangeMtu();
        expect(acl.sent).to.deep.equal(['020001']); // MTU request 256
        respond('030502'); // device: 517
        expect(gatt._mtu).to.equal(256);
        expect(mtus).to.deep.equal([256]);
    });

    describe('explicit MTU on late native completion', () => {
        it('preserves a normal 333 exchange and corrects a subsequent default/late exchange for that same address', () => {
            const settle = recent.begin(ADDRESS, 333, 15000);
            const first = makeGatt(333);
            first.gatt.exchangeMtu();
            expect(first.acl.sent).to.deep.equal(['024d01']);
            first.respond('034d01');
            expect(first.gatt._mtu).to.equal(333);
            expect(restored).to.deep.equal([]);
            settle(false); // native operation reported failure despite the successful HCI event
            now = 500;
            const late = makeGatt(undefined);
            late.gatt.exchangeMtu();
            expect(late.acl.sent).to.deep.equal(['024d01']); // retained explicit MTU, not Noble's default
            late.respond('034d01');
            expect(late.gatt._mtu).to.equal(333);
            expect(restored).to.deep.equal([333]);
            const unrelatedLaterLink = makeGatt(undefined);
            unrelatedLaterLink.gatt.exchangeMtu();
            expect(unrelatedLaterLink.acl.sent).to.deep.equal(['020001']); // one-shot
        });

        it('retains the peer cap of 256 even when a late MTU request is 333', () => {
            recent.begin(ADDRESS, 333, 15000)(false);
            const { gatt, acl, respond } = makeGatt(undefined);
            gatt.exchangeMtu();
            expect(acl.sent).to.deep.equal(['024d01']);
            respond('030001');
            expect(gatt._mtu).to.equal(256);
        });

        it('does not alter another address or an explicit non-default request', () => {
            recent.begin(ADDRESS, 333, 15000)(false);
            const unrelated = makeGatt(undefined, '11:22:33:44:55:66');
            unrelated.gatt.exchangeMtu();
            expect(unrelated.acl.sent).to.deep.equal(['020001']);
            const distinct = makeGatt(247);
            distinct.gatt.exchangeMtu();
            expect(distinct.acl.sent).to.deep.equal(['02f700']);
            const matching = makeGatt(undefined);
            matching.gatt.exchangeMtu();
            expect(matching.acl.sent).to.deep.equal(['024d01']);
        });

        it('expires failed and successfully resolved requests; a new omitted MTU clears old intent', () => {
            recent.begin(ADDRESS, 333, 15000)(false);
            now = 5001;
            const expired = makeGatt(undefined);
            expired.gatt.exchangeMtu();
            expect(expired.acl.sent).to.deep.equal(['020001']);
            recent.begin(ADDRESS, 333, 15000)(true);
            const successful = makeGatt(undefined);
            successful.gatt.exchangeMtu();
            expect(successful.acl.sent).to.deep.equal(['020001']);
            recent.begin(ADDRESS, 333, 15000)(false);
            recent.clear(ADDRESS);
            const omitted = makeGatt(undefined);
            omitted.gatt.exchangeMtu();
            expect(omitted.acl.sent).to.deep.equal(['020001']);
        });

        it('bounds intents, isolates instances, and an older completion cannot clear a new intent', () => {
            const first = recent.begin(ADDRESS, 333, 15000);
            const second = recent.begin(ADDRESS, 400, 15000);
            first(true);
            expect(new RecentMtuRequests(() => now).take(ADDRESS)).to.equal(undefined);
            expect(recent.take(ADDRESS)).to.equal(400);
            second(false);
            expect(recent.take(ADDRESS)).to.equal(undefined);
            for (let i = 0; i < 65; i++) {
                recent.begin(`11:22:33:44:55:${i.toString(16).padStart(2, '0')}`, 333, 15000);
            }
            expect(recent.take('11:22:33:44:55:00')).to.equal(undefined);
            expect(recent.take('11:22:33:44:55:40')).to.equal(333);
        });
    });

    it('uses the device MTU when it is smaller', () => {
        const { gatt, respond } = makeGatt(333);
        gatt.exchangeMtu();
        respond('03f700'); // device: 247
        expect(gatt._mtu).to.equal(247);
    });

    it('keeps the default MTU and goes on when the device rejects the MTU exchange', () => {
        const { gatt, acl, attErrors, respond } = makeGatt(256);
        gatt.exchangeMtu();
        gatt.read('fff0', 'fff1');
        respond('0102000006'); // request not supported
        expect(gatt._mtu).to.equal(ATT_DEFAULT_MTU);
        expect(attErrors).to.have.length(1);
        expect(acl.sent[1]).to.equal('0a1000'); // the read went out
    });

    it('completes a request rejected with "Invalid PDU" instead of stalling the link', () => {
        const { gatt, acl, attErrors, respond } = makeGatt(256);
        gatt.write('fff0', 'fff1', Buffer.from('0102', 'hex'), false);
        gatt.read('fff0', 'fff1');
        expect(acl.sent).to.deep.equal(['1210000102']);
        respond('0112100004');
        expect(attErrors).to.deep.equal([{ requestOpcode: 0x12, handle: 0x10, code: 0x04 }]);
        expect(acl.sent[1]).to.equal('0a1000');
    });

    it('reports a characteristic without CCCD when notifications are enabled', () => {
        const { gatt, acl, attErrors, respond } = makeGatt(256);
        let notified = false;
        gatt.on('notify', () => (notified = true));
        gatt.notify('fff0', 'fff1', true);
        gatt.read('fff0', 'fff1');
        expect(acl.sent).to.deep.equal(['080f0011000229']); // find the CCCD in 0x000f…0x0011
        respond('01080f000a'); // attribute not found
        expect(attErrors).to.deep.equal([{ requestOpcode: 0x08, handle: 0x0f, code: 0x0a }]);
        expect(notified).to.equal(false);
        expect(acl.sent[1]).to.equal('0a1000');
    });

    it('reports a rejected write and does not report it as written', () => {
        const { gatt, attErrors, respond } = makeGatt(256);
        let written = false;
        gatt.on('write', () => (written = true));
        gatt.write('fff0', 'fff1', Buffer.from('01', 'hex'), false);
        respond('011210000d');
        expect(attErrors).to.deep.equal([{ requestOpcode: 0x12, handle: 0x10, code: 0x0d }]);
        expect(written).to.equal(false);
    });

    it('drops the rest of a failed long write and cancels the prepared parts', () => {
        const { gatt, acl, attErrors, respond } = makeGatt(); // MTU 23: 18 bytes per part
        let written = false;
        gatt.on('write', () => (written = true));
        gatt.write('fff0', 'fff1', Buffer.alloc(40, 0xaa), false); // 3 parts + execute
        gatt.read('fff0', 'fff1');
        expect(acl.sent).to.have.length(1);
        expect(acl.sent[0].slice(0, 10)).to.equal('1610000000'); // prepare, offset 0
        respond(`1710000000${'aa'.repeat(18)}`);
        expect(acl.sent[1].slice(0, 10)).to.equal('1610001200'); // prepare, offset 18
        respond('0116100009'); // prepare queue full
        expect(attErrors).to.deep.equal([{ requestOpcode: 0x16, handle: 0x10, code: 0x09 }]);
        // no third part, no commit: the prepared writes are cancelled
        expect(acl.sent[2]).to.equal('1800');
        respond('19');
        expect(acl.sent[3]).to.equal('0a1000');
        expect(acl.sent).to.have.length(4);
        expect(written).to.equal(false);
    });

    it('still completes a long write that succeeds', () => {
        const { gatt, acl, attErrors, respond } = makeGatt();
        let written = false;
        gatt.on('write', () => (written = true));
        gatt.write('fff0', 'fff1', Buffer.alloc(21, 0xbb), false); // 21 + 3 > 23: 2 parts + execute
        respond(`1710000000${'bb'.repeat(18)}`);
        respond(`1710001200${'bb'.repeat(3)}`);
        expect(acl.sent[2]).to.equal('1801'); // commit
        respond('19');
        expect(written).to.equal(true);
        expect(attErrors).to.have.length(0);
    });

    for (const code of [0x05, 0x08, 0x0f]) {
        it(`reports security error 0x${code.toString(16)} without interrupting noble's encryption retry`, () => {
            const { gatt, acl, attErrors, respond } = makeGatt(256);
            const required = [];
            const resolved = [];
            gatt.on('attSecurityRequired', (_address, info) => required.push(info));
            gatt.on('attSecurityResolved', (_address, info) => resolved.push(info));
            gatt.write('fff0', 'fff1', Buffer.from('01', 'hex'), false);
            respond(`01121000${code.toString(16).padStart(2, '0')}`);
            expect(acl.encryptCalls).to.equal(1);
            expect(attErrors).to.have.length(0);
            expect(required).to.deep.equal([{ requestOpcode: 0x12, handle: 0x10, code }]);
            expect(gatt._currentCommand).to.not.equal(null);
            acl.emit('encrypt', true);
            respond('13'); // successful write retry
            expect(resolved[0]).to.equal(required[0]);
            expect(attErrors).to.have.length(0);
            expect(gatt._currentCommand).to.equal(null);
        });
    }

    describe('characteristics of a service', () => {
        // Entry of a characteristic declaration: handle, properties, value handle, 16-bit UUID.
        const entry = (handle, uuid) => {
            const b = Buffer.alloc(7);
            b.writeUInt16LE(handle, 0);
            b[2] = 0x12;
            b.writeUInt16LE(handle + 1, 3);
            b.writeUInt16LE(uuid, 5);
            return b.toString('hex');
        };
        function discover() {
            const { gatt, acl, respond } = makeGatt(256);
            gatt._services = { 1800: { uuid: '1800', startHandle: 1, endHandle: 5 } };
            gatt._characteristics = {};
            const found = [];
            gatt.on('characteristicsDiscover', (_a, _s, list) => found.push(list.map(c => c.uuid)));
            gatt.discoverCharacteristics('1800', []);
            expect(acl.sent).to.deep.equal(['08010005000328']); // 0x0001…0x0005
            return { gatt, acl, respond, found };
        }

        it('leaves out what a device returns beyond the requested handles', () => {
            const { gatt, acl, respond, found } = discover();
            respond(`0907${entry(2, 0x2a00)}${entry(0x11, 0xfff1)}${entry(0x14, 0xfff2)}`);
            expect(acl.sent[1]).to.equal('08040005000328'); // goes on after 0x0003, not after 0x0015
            respond(`0907${entry(0x11, 0xfff1)}${entry(0x14, 0xfff2)}`);
            expect(found).to.deep.equal([['2a00']]);
            expect(Object.keys(gatt._characteristics['1800'])).to.deep.equal(['2a00']);
            expect(gatt._characteristics['1800']['2a00'].endHandle).to.equal(5);
            expect(gatt._currentCommand).to.equal(null);
        });

        it('keeps everything a correct device returns', () => {
            const { respond, found } = discover();
            respond(`0907${entry(2, 0x2a00)}${entry(4, 0x2a01)}`); // value handle 5 = end of the service
            expect(found).to.deep.equal([['2a00', '2a01']]);
        });
    });

    it('names ATT errors', () => {
        expect(attErrorText(0x0d)).to.equal('ATT error 0x0d (invalid attribute value length)');
        expect(attErrorText(0x80)).to.equal('ATT error 0x80 (application error)');
    });
});
