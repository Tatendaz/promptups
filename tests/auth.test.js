import test from "node:test";
import assert from "node:assert/strict";
import { authFetch, authHeaders, token } from "../public/auth.js";

// node:test has no `document`, so the page starts with no token here. That is
// the same position as a page whose token went out of date: the first request
// is refused, and the helper has to fetch the page again to get the current one.

const page = (value) => ({
  status: 200,
  text: async () => `<head>\n  <meta name="promptups-token" content="${value}" />\n</head>`,
});

// A fake fetch that accepts one token and records every call.
function server(validToken, pageResponse) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, authorization: init.headers?.authorization, cache: init.cache });
    if (url === "/") return pageResponse();
    return { status: init.headers?.authorization === `Bearer ${validToken}` ? 200 : 401 };
  };
  return { calls, fetchImpl };
}

test("authHeaders adds nothing when the page has no token", () => {
  assert.equal(token(), "");
  assert.deepEqual(authHeaders({ "content-type": "application/json" }), {
    "content-type": "application/json",
  });
});

test("authFetch returns the 401 when the page has no token to offer", async () => {
  const { calls, fetchImpl } = server("abc", () => ({ status: 200, text: async () => "<head></head>" }));
  const res = await authFetch("/api/session", { method: "POST" }, fetchImpl);
  assert.equal(res.status, 401);
  assert.deepEqual(calls.map((c) => c.url), ["/api/session", "/"], "one look at the page, no retry loop");
});

test("authFetch returns the 401 when the page cannot be read", async () => {
  const { fetchImpl } = server("abc", () => {
    throw new Error("server offline");
  });
  const res = await authFetch("/api/session", { method: "POST" }, fetchImpl);
  assert.equal(res.status, 401);
});

test("authFetch reads the new token from the page and tries once more", async () => {
  const { calls, fetchImpl } = server("new-token", () => page("new-token"));
  const res = await authFetch(
    "/api/session",
    { method: "POST", headers: { "content-type": "application/json" } },
    fetchImpl
  );
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [
    { url: "/api/session", authorization: undefined, cache: undefined },
    { url: "/", authorization: undefined, cache: "no-store" },
    { url: "/api/session", authorization: "Bearer new-token", cache: undefined },
  ]);
});

test("the new token is kept for the next request", async () => {
  const { calls, fetchImpl } = server("new-token", () => page("new-token"));
  assert.equal(token(), "new-token");
  const res = await authFetch("/api/quip?moment=done", {}, fetchImpl);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1, "no second look at the page");
});

test("authFetch does not loop when the page still has the token that was refused", async () => {
  const { calls, fetchImpl } = server("another-token", () => page("new-token"));
  const res = await authFetch("/api/session", { method: "POST" }, fetchImpl);
  assert.equal(res.status, 401);
  assert.deepEqual(calls.map((c) => c.url), ["/api/session", "/"]);
});
