// Unit test for the server-up usage report. Needs `npm run build` first.
import assert from "node:assert/strict";
import { UsageService, PLAYBACK_WINDOW_MS, UPLOAD_WINDOW_MS } from "../dist/services/usage.service.js";

let t = 1_000_000;
let rooms = 0, busy = false;
const u = new UsageService({ roomConnections: () => rooms, transcodeBusy: () => busy }, () => t);

let r = u.getUsage();
assert.equal(r.inUse, false); assert.equal(r.lastActivityAt, undefined);

u.recordActivity();
r = u.getUsage();
assert.equal(r.inUse, false, "browsing alone is activity, not in-flight use");
assert.ok(r.lastActivityAt);

u.recordPlayback("a|x"); u.recordPlayback("b|y");
r = u.getUsage(); assert.equal(r.inUse, true); assert.equal(r.activeSessions, 2);
t += PLAYBACK_WINDOW_MS + 1;
assert.equal(u.getUsage().inUse, false, "viewers expire");

rooms = 3; assert.deepEqual([u.getUsage().inUse, u.getUsage().activeSessions], [true, 3]); rooms = 0;
busy = true; assert.equal(u.getUsage().inUse, true); busy = false;
u.recordUpload(); assert.equal(u.getUsage().inUse, true);
t += UPLOAD_WINDOW_MS + 1; assert.equal(u.getUsage().inUse, false);
console.log("usage: ok");
