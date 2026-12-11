// Imported by every test file that makes requests. The fake server speaks
// plain http on 127.0.0.1, so any https request in a test is a request to
// the real Cloudflare: refuse it before it leaves the machine.

import https from 'node:https';

https.request = (target) => {
  const host = typeof target === 'string' ? new URL(target).host : target.host || target.hostname;
  throw new Error(`test tried to reach ${host} over https; tests must stay on the local fake server`);
};
