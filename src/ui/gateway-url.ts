/**
 * The address of one gateway route, built from `GATEWAY_URL`. A copy of the address is parsed, its user name,
 * password, query (`?…`) and fragment (`#…`) are cleared, and the route is joined onto its path, so a path prefix
 * such as `/factory` is kept and `/healthz` never lands inside a query. The user name and password are dropped, not
 * sent: the gateway reads only `Authorization: Bearer <read token>`, which the read routes already carry, and `fetch`
 * refuses an address that holds them. `route` starts with `/` and may end in its own `?query`. Throws when
 * `GATEWAY_URL` is not a valid web address, as `fetch` would.
 */
export function gatewayRequestUrl(gatewayUrl: string, route: string): string {
  const url = new URL(gatewayUrl.trim());
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  const queryAt = route.indexOf('?');
  const routePath = queryAt === -1 ? route : route.slice(0, queryAt);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${routePath}`;
  if (queryAt !== -1) url.search = route.slice(queryAt);
  return url.href;
}
