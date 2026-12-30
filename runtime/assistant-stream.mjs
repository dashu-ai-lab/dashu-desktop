import { appendFileSync } from 'node:fs';

// Cordis adapter: subscribe to Harness' native live assistant frames, not its persisted final-message events.
// This plugin exports only public answer text for the exact active session. Never forward reasoning or tool data.
export default function desktopAssistantStream(ctx) {
  const path = process.env.ENTERPRISE_STREAM_FILE;
  const sessionId = process.env.ENTERPRISE_STREAM_SESSION;
  if (!path || !sessionId) throw new Error('Missing desktop stream configuration');
  let failed = false;
  const send = (value) => {
    if (failed) return;
    try {
      appendFileSync(path, JSON.stringify(value) + '\n', { encoding: 'utf8', mode: 0o600 });
    } catch {
      failed = true;
    }
  };
  ctx.on(
    'agent/assistant-stream',
    ({ agent, frame }) => {
      if (agent.session.id !== sessionId) return;
      if (frame.type === 'start') send({ kind: 'reset' });
      else if (
        frame.type === 'chunk' &&
        frame.chunk.type === 'text-delta' &&
        typeof frame.chunk.text === 'string' &&
        frame.chunk.text
      ) {
        send({ kind: 'delta', text: frame.chunk.text });
      }
    },
    { global: true },
  );
}
