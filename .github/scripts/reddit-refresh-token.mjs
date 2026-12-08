#!/usr/bin/env node
// One-time, on your own machine: get a Reddit refresh token (scope `submit`
// only) for the account that will post release announcements, and print it
// to stdout so it can be piped straight into a repository secret:
//
//   REDDIT_CLIENT_ID=… REDDIT_CLIENT_SECRET=… \
//     node .github/scripts/reddit-refresh-token.mjs | gh secret set REDDIT_REFRESH_TOKEN
//
// The Reddit app (https://www.reddit.com/prefs/apps) must list the redirect
// URI http://localhost:65010/reddit_callback. Open the URL this prints, sign in
// as the posting account and press Allow. The token is never written to disk
// or shown on the terminal; everything but the token goes to stderr.
//
// A refresh token with scope `submit` can post as you and nothing else (no
// reading messages, no account settings). Revoke it any time at
// https://www.reddit.com/prefs/apps (the app's "revoke access").

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const PORT = 65010;
const REDIRECT = `http://localhost:${PORT}/reddit_callback`;
const USER_AGENT = "geml-release-announcer-setup:1.0";
const TIMEOUT_MS = 5 * 60 * 1000;

const clientId = process.env.REDDIT_CLIENT_ID;
const clientSecret = process.env.REDDIT_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  process.stderr.write("Set REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET first.\n");
  process.exit(1);
}

const state = randomBytes(16).toString("hex");
const authorize = new URL("https://www.reddit.com/api/v1/authorize");
authorize.search = new URLSearchParams({
  client_id: clientId,
  response_type: "code",
  state,
  redirect_uri: REDIRECT,
  duration: "permanent",
  scope: "submit",
}).toString();

async function exchange(code) {
  const res = await fetch("https://www.reddit.com/api/v1/access_token", {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.refresh_token) {
    throw new Error(`token exchange failed: HTTP ${res.status}${json.error && json.error !== res.status ? ` ${json.error}` : ""}`.trim());
  }
  return json.refresh_token;
}

// The browser may resolve `localhost` to 127.0.0.1 or to ::1 and not every
// browser falls back from one to the other, so listen on both loopbacks — and
// on nothing else: the callback is never reachable from another machine.
const servers = [];
let finished = false;
let exchanging = false; // one code exchange only, even if the browser retries

function finish(error) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  for (const s of servers) s.close();
  if (error) {
    process.stderr.write(`${error}\n`);
    process.exitCode = 1;
  }
}

async function handle(req, res) {
  const url = new URL(req.url ?? "/", REDIRECT);
  const reply = (status, message) =>
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(message);
  if (url.pathname !== "/reddit_callback") return reply(404, "Not found.");
  if (finished || exchanging) return reply(410, "Already handled; this page can be closed.");
  // A request without our state is not Reddit's answer to this run: refuse it
  // and keep waiting, so a stray request cannot end the flow.
  if (url.searchParams.get("state") !== state) return reply(400, "State mismatch; open the URL the terminal printed.");
  const refused = url.searchParams.get("error");
  if (refused) {
    reply(400, `Reddit said: ${refused}`);
    return finish(`authorization refused: ${refused}`);
  }
  const code = url.searchParams.get("code");
  if (!code) {
    reply(400, "No code in the callback.");
    return finish("no code in the callback");
  }
  exchanging = true;
  try {
    const token = await exchange(code);
    process.stdout.write(token);
    reply(200, "Done. The refresh token went to the terminal's pipe; you can close this tab.");
    process.stderr.write("Refresh token received.\n");
    finish();
  } catch (err) {
    reply(500, "Token exchange failed; see the terminal.");
    finish(err.message);
  }
}

const timer = setTimeout(() => finish("Timed out waiting for the browser."), TIMEOUT_MS);

for (const host of ["127.0.0.1", "::1"]) {
  const server = createServer(handle);
  servers.push(server);
  server.on("error", (err) => {
    // No IPv6 loopback on this machine is fine as long as IPv4 listens.
    if (host === "::1" && err.code === "EADDRNOTAVAIL") return;
    finish(err.code === "EADDRINUSE"
      ? `port ${PORT} is in use on ${host}; close whatever holds it and run this again`
      : `cannot listen on ${host}:${PORT}: ${err.message}`);
  });
  server.listen(PORT, host, () => {
    if (host !== "127.0.0.1") return;
    process.stderr.write(
      `Listening on ${REDIRECT} until the browser comes back (keep this running).\n` +
      `Open this URL, sign in as the posting account and press Allow:\n\n${authorize}\n\n`,
    );
  });
}
