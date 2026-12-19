import { test } from 'node:test';
import assert from 'node:assert/strict';

// As in production, where the sound and picture only go through the relay.
Object.assign(process.env, { CALLS_RELAY_ONLY: 'true', TURN_URLS: 'turn:turn.example.com:3478', TURN_SECRET: 'x'.repeat(32) });
const { iceConfig, passOn } = await import('../src/modules/calls/calls.service.js');
await import('./setup/close.js');

const HOST = 'candidate:1 1 udp 2122260223 192.168.1.20 54321 typ host';
const RELAY = 'candidate:2 1 udp 41885439 203.0.113.5 50000 typ relay raddr 0.0.0.0 rport 0';
const part = (candidate) => ({ candidate, sdpMid: '0', sdpMLineIndex: 0 });

test('calls and voice rooms never pass on a phone’s own address when they go through the relay', () => {
  const sdp = passOn({ type: 'offer', sdp: ['v=0', `a=${HOST}`, `a=${RELAY}`, 'a=mid:0', ''].join('\r\n') }).sdp;
  assert.ok(!sdp.includes('192.168.1.20') && sdp.includes('203.0.113.5') && sdp.includes('a=mid:0'));
  assert.deepEqual(passOn({ type: 'candidates', candidates: [part(HOST), part(RELAY)] }), { type: 'candidates', candidates: [part(RELAY)] });
  assert.equal(passOn({ type: 'candidates', candidates: [part(HOST)] }), null, 'nothing is left to send');
  assert.equal(iceConfig('7').iceTransportPolicy, 'relay');
});
