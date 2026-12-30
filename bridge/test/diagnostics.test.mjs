import test from 'node:test';
import assert from 'node:assert/strict';
import { protocolHeader } from '../src/diagnostics.mjs';

test('protocol diagnostics never retain content, IDs, credentials or error messages', () => {
  const line = JSON.stringify(protocolHeader('backend_to_desktop', {
    id: 'private-chat-id', result: { text: 'sensitive conversation' }, params: { token: 'secret-token' },
    error: { code: -32001, message: 'confidential error details' },
  }, 'thread/read'));
  for (const text of ['private-chat-id', 'sensitive conversation', 'secret-token', 'confidential error details']) assert.equal(line.includes(text), false);
  assert.equal(JSON.parse(line).method, 'thread/read');
  assert.equal(JSON.parse(line).errorCode, -32001);
});
