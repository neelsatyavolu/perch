// Fixture pages are served from 127.0.0.1; without this the guard would treat them as the
// person's own dev server and never ask (permissions.ts, isLocalHost).
process.env.PERCH_GUARD_LOCALHOST = "0";
