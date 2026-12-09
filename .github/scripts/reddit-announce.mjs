#!/usr/bin/env node
// Announce a parser release on Reddit: posts the version's CHANGELOG.md entry
// as a self-post to r/geml, under the account the refresh token belongs to.
//
// No workflow runs it: the Reddit secrets are not set up, and publish-npm has
// no announce job until they are (docs/PUBLISHING.geml, the prerequisites).
// Reads the version from geml-parser/package.json and its
// `## [x.y.z] — date` section from CHANGELOG.md.
//
// Environment:
//   REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET, REDDIT_REFRESH_TOKEN
//       the Reddit app's credentials and a refresh token with scope `submit`
//       (make one with .github/scripts/reddit-refresh-token.mjs)
//   REDDIT_SUBREDDIT   default "geml"
//   GITHUB_REPOSITORY  owner/name, used to make the entry's relative links absolute
//   GITHUB_SHA         commit the links point at (default: main)
//   DRY_RUN=1          print the post instead of sending it; needs no credentials
//
// Exit status: 0 posted (or dry run), 1 anything else. A failure says what
// failed and never prints a credential.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const USER_AGENT = "linux:geml-release-announcer:1.0 (GitHub Actions)";
const MAX_BODY = 40000; // Reddit's self-post limit

export function changelogEntry(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const head = `## [${version}]`;
  const start = lines.findIndex((l) => l.startsWith(head));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  if (end < 0) end = lines.length;
  const heading = lines[start];
  const body = lines.slice(start + 1, end).join("\n").trim();
  const date = heading.slice(head.length).replace(/^\s*—\s*/, "").trim();
  return { heading, date, body };
}

// Relative links (`spec/GEML-spec.md`, `GOVERNANCE.md#versioning`) resolve
// against the repository on GitHub; absolute, anchor and mailto links stay.
export function absoluteLinks(markdown, repo, ref) {
  return markdown.replace(/\]\(([^)\s]+)\)/g, (whole, target) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target)) return whole;
    const path = target.replace(/^\.\//, "");
    return `](https://github.com/${repo}/blob/${ref}/${path})`;
  });
}

export function buildPost({ version, entry, repo, ref }) {
  const title = `GEML parser ${version} released${entry.date ? ` (${entry.date})` : ""}`;
  const footer = [
    "",
    "---",
    "",
    `npm: [@geml/geml@${version}](https://www.npmjs.com/package/@geml/geml/v/${version})`,
    `· full changelog: [CHANGELOG.md](https://github.com/${repo}/blob/${ref}/CHANGELOG.md)`,
    "",
    "`npm i -g @geml/geml` to update.",
  ].join("\n");
  let body = absoluteLinks(entry.body, repo, ref);
  if (body.length + footer.length > MAX_BODY) {
    const room = MAX_BODY - footer.length - 80;
    body = body.slice(0, body.lastIndexOf("\n", room)) + "\n\n*(entry truncated; see the full changelog below)*";
  }
  return { title, text: `${body}\n${footer}` };
}

async function accessToken({ clientId, clientSecret, refreshToken }) {
  const res = await fetch("https://www.reddit.com/api/v1/access_token", {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(`Reddit token request failed: HTTP ${res.status}${json.error && json.error !== res.status ? ` ${json.error}` : ""}`.trim());
  }
  if (!String(json.scope ?? "").split(/[ ,]/).includes("submit")) {
    throw new Error(`Reddit token lacks the "submit" scope (has: ${json.scope ?? "none"})`);
  }
  return json.access_token;
}

async function submit(token, { subreddit, title, text }) {
  const res = await fetch("https://oauth.reddit.com/api/submit", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body: new URLSearchParams({ sr: subreddit, kind: "self", title, text, api_type: "json", resubmit: "true" }),
  });
  const json = await res.json().catch(() => ({}));
  const errors = json?.json?.errors ?? [];
  if (!res.ok || errors.length) {
    const why = errors.map((e) => e.join(": ")).join("; ") || `HTTP ${res.status}`;
    throw new Error(`Reddit submit failed: ${why}`);
  }
  return json.json.data?.url;
}

async function main() {
  const env = process.env;
  const version = JSON.parse(readFileSync(join(ROOT, "geml-parser", "package.json"), "utf8")).version;
  if (!SEMVER.test(version)) throw new Error(`package.json version is not semver: ${JSON.stringify(version)}`);

  const subreddit = env.REDDIT_SUBREDDIT || "geml";
  if (!/^[A-Za-z0-9_]{2,21}$/.test(subreddit)) throw new Error(`bad subreddit name: ${JSON.stringify(subreddit)}`);
  const repo = env.GITHUB_REPOSITORY || "geml-spec/geml";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`bad GITHUB_REPOSITORY: ${JSON.stringify(repo)}`);
  const ref = /^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? "") ? env.GITHUB_SHA : "main";

  const entry = changelogEntry(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"), version);
  if (!entry || !entry.body) throw new Error(`CHANGELOG.md has no "## [${version}]" entry`);
  const post = buildPost({ version, entry, repo, ref });

  if (env.DRY_RUN === "1") {
    process.stdout.write(`r/${subreddit}\n${post.title}\n\n${post.text}\n`);
    return;
  }

  const creds = {
    clientId: env.REDDIT_CLIENT_ID,
    clientSecret: env.REDDIT_CLIENT_SECRET,
    refreshToken: env.REDDIT_REFRESH_TOKEN,
  };
  const missing = Object.entries({ REDDIT_CLIENT_ID: creds.clientId, REDDIT_CLIENT_SECRET: creds.clientSecret, REDDIT_REFRESH_TOKEN: creds.refreshToken })
    .filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error(`missing secret(s): ${missing.join(", ")}`);

  const token = await accessToken(creds);
  const url = await submit(token, { subreddit, ...post });
  process.stdout.write(`posted ${post.title} → ${url ?? "(no url returned)"}\n`);
  if (env.GITHUB_STEP_SUMMARY) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(env.GITHUB_STEP_SUMMARY, `Announced on Reddit: [${post.title}](${url})\n`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    process.stderr.write(`reddit-announce: ${err.message}\n`);
    process.exit(1);
  });
}
