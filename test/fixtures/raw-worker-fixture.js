const { EventEmitter } = require('node:events');
const { createWorkerRuntime, serveWorker } = require('../../build/lib/raw-controller-worker');
const noble = new EventEmitter();
noble._state = 'poweredOn';
noble._bindings = {
    _aclStreams: {},
    _handles: {},
    _connectionQueue: [],
    _hci: { isUserChannel: () => false },
};
const peripheral = new EventEmitter();
Object.assign(peripheral, {
    address: 'aa:bb:cc:dd:ee:ff',
    state: 'disconnected',
    addressType: 'public',
    connectable: true,
    rssi: -50,
    advertisement: { localName: 'Fixture', manufacturerData: Buffer.from('3412', 'hex') },
    connectAsync: async () => { peripheral.state = 'connected'; },
    disconnectAsync: async () => { peripheral.state = 'disconnected'; },
    discoverAllServicesAndCharacteristicsAsync: async () => ({
        characteristics: [{
            uuid: 'fff1', _serviceUuid: 'fff0', properties: ['read'],
            readAsync: async () => Buffer.from('abcd', 'hex'),
        }],
    }),
});
noble.startScanningAsync = async () => { setImmediate(() => noble.emit('discover', peripheral)); };
noble.stopScanningAsync = async () => {};
const emit = message => process.send(message);
const runtime = createWorkerRuntime(noble, emit, Number(process.argv[3]));
serveWorker(runtime, emit);
