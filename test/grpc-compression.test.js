'use strict';

// The invocation service (lock, unlock, ...) answers with gzip-compressed gRPC
// frames. Before decompression was added, decoding failed with
// "Unknown wire type 7" (0x1f, the first gzip byte, read as a protobuf tag).

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const zlib = require('node:zlib');

const grpc = require('../clone_modules/polestar-c3/grpc');
const codec = require('../clone_modules/polestar-c3/codec');
const { InvocationResponseEnvelopeSchema } = require('../clone_modules/polestar-c3/messages');

function invocationResponse(status) {
    const inner = codec.encode({
        id: { num: 1, type: 'string' },
        vin: { num: 2, type: 'string' },
        status: { num: 3, type: 'int32' },
    }, { id: 'abc', vin: 'VIN123', status });
    return codec.encode({ response: { num: 1, type: 'message' } }, { response: inner });
}

function frame(payload, compressed) {
    const body = compressed ? zlib.gzipSync(payload) : payload;
    const out = Buffer.alloc(5 + body.length);
    out[0] = compressed ? 1 : 0;
    out.writeUInt32BE(body.length, 1);
    body.copy(out, 5);
    return out;
}

/** Fake http2 session whose stream replays the given response. */
function fakeSession({ headers, chunks }) {
    return {
        request() {
            const req = new EventEmitter();
            req.close = () => {};
            req.end = () => {
                setImmediate(() => {
                    req.emit('response', headers);
                    for (const c of chunks) req.emit('data', c);
                    req.emit('trailers', { 'grpc-status': '0' });
                    req.emit('end');
                });
            };
            return req;
        },
    };
}

test('the old decoder fails on a gzip frame with "Unknown wire type 7"', () => {
    const gz = zlib.gzipSync(invocationResponse(4));
    assert.throws(() => codec.decode(InvocationResponseEnvelopeSchema, gz), /Unknown wire type 7/);
});

test('serverStreamFirst decompresses a gzip frame', async () => {
    const payload = invocationResponse(4);
    const session = fakeSession({
        headers: { ':status': 200, 'grpc-encoding': 'gzip' },
        chunks: [frame(payload, true)],
    });
    const got = await grpc.serverStreamFirst(session, '/svc/Unlock', Buffer.alloc(0));
    const env = codec.decode(InvocationResponseEnvelopeSchema, got);
    assert.equal(env.response.status, 4);
    assert.equal(env.response.vin, 'VIN123');
});

test('serverStreamFirst handles a compressed frame split over several chunks', async () => {
    const f = frame(invocationResponse(6), true);
    const session = fakeSession({
        headers: { ':status': 200, 'grpc-encoding': 'gzip' },
        chunks: [f.slice(0, 3), f.slice(3, 9), f.slice(9)],
    });
    const env = codec.decode(InvocationResponseEnvelopeSchema,
        await grpc.serverStreamFirst(session, '/svc/Lock', Buffer.alloc(0)));
    assert.equal(env.response.status, 6);
});

test('uncompressed frames are unchanged', async () => {
    const payload = invocationResponse(1);
    const session = fakeSession({ headers: { ':status': 200 }, chunks: [frame(payload, false)] });
    assert.deepEqual(await grpc.serverStreamFirst(session, '/svc/Lock', Buffer.alloc(0)), payload);
});

test('unaryUnary decompresses a gzip frame', async () => {
    const payload = invocationResponse(6);
    const session = fakeSession({
        headers: { ':status': 200, 'grpc-encoding': 'gzip' },
        chunks: [frame(payload, true)],
    });
    assert.deepEqual(await grpc.unaryUnary(session, '/svc/Get', Buffer.alloc(0)), payload);
});

test('parseFrames rejects an unknown encoding clearly', () => {
    assert.throws(() => grpc.parseFrames(frame(Buffer.from('x'), true), 'snappy'), /Unsupported gRPC message encoding: snappy/);
});

test('parseFrames with a limit ignores a broken later frame', () => {
    const good = frame(Buffer.from('first'), true);
    // compressed flag set, but the payload is not gzip
    const junk = Buffer.from('not gzip at all');
    const broken = Buffer.concat([Buffer.from([1, 0, 0, 0, junk.length]), junk]);
    const [first] = grpc.parseFrames(Buffer.concat([good, broken]), 'gzip', 1);
    assert.equal(first.toString(), 'first');
    assert.throws(() => grpc.parseFrames(Buffer.concat([good, broken]), 'gzip'));
});

test('a frame that inflates beyond the limit is refused', () => {
    const bomb = frame(Buffer.alloc(5 * 1024 * 1024), true);
    assert.throws(() => grpc.parseFrames(bomb, 'gzip'), /exceed|RangeError|buffer/i);
});
