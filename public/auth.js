// The page's half of the capability token.
//
// server.js injects <meta name="promptups-token"> into index.html as it serves
// it. A cross-origin page cannot read our HTML, so holding this value is proof
// the holder was served the page by the local server.
//
// Everything here is lazy and guarded: coach.js imports this module and is unit
// tested under node:test, where `document` does not exist. Reading the meta tag
// at module scope would break that suite on import.

const META = /<meta name="promptups-token" content="([^"]*)"/;

// Set when the page has had to fetch a newer token than the one in its own HTML.
let refreshed = null;

export function token() {
  if (refreshed !== null) return refreshed;
  if (typeof document === "undefined") return "";
  return document.querySelector('meta[name="promptups-token"]')?.content || "";
}

const withToken = (extra, value) =>
  value ? { ...extra, authorization: `Bearer ${value}` } : { ...extra };

// Merge the Authorization header into a fetch init's headers. Returns the extra
// headers unchanged when there is no token, so a page served by an older build
// degrades to the previous behaviour instead of sending `Bearer undefined`.
export function authHeaders(extra = {}) {
  return withToken(extra, token());
}

// fetch() with the token on it. The server mints a new token every time it
// starts, and an open page reconnects to a restarted server by itself, so the
// token in the page can be an old one. On a 401 this reads the page again for
// the current token and tries once more. Without it, sets done after a restart
// would not be saved, and nothing would say so.
export async function authFetch(url, init = {}, fetchImpl = fetch) {
  const used = token();
  const res = await fetchImpl(url, { ...init, headers: withToken(init.headers, used) });
  if (res.status !== 401) return res;

  // Two requests can be refused at the same moment (the set and the coach line
  // both go out when a set ends). Compare with the token this request sent, not
  // with the current one: the other request may already have fetched a new one.
  let current = token();
  if (current === used) {
    try {
      // The caller's abort signal covers this fetch too, so a page that does
      // not answer cannot hold the caller past its own timeout.
      const page = await fetchImpl("/", { cache: "no-store", signal: init.signal });
      const found = META.exec(await page.text());
      if (!found || !found[1] || found[1] === used) return res;
      refreshed = current = found[1];
    } catch {
      return res;
    }
  }
  return fetchImpl(url, { ...init, headers: withToken(init.headers, current) });
}
