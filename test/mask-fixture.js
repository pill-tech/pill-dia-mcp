// What a page without card fields answers to the commands that cover them before a capture (src/screenshot-redact.js).
// A mock socket that is not about them replies with this, and keeps them out of the commands it records.
const REPLIES = {
  'Page.getFrameTree': { frameTree: { frame: { id: 'MAIN', url: 'https://example.test/' } } },
  'Page.createIsolatedWorld': { executionContextId: 7 },
  'Target.setAutoAttach': {},
  'Runtime.callFunctionOn': { result: { type: 'object', value: { covered: 0, uncovered: 0, painted: true, addresses: [['https://mock.test/', '']] } } }
};
export const maskReply = method => Object.hasOwn(REPLIES, method) ? structuredClone(REPLIES[method]) : null;
