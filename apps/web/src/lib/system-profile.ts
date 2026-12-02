const key = "beacon:system-profile";
export const systemProfileHeader = "x-beacon-system-profile";
function readSelection(): { id: string; operatorId: string } | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return typeof value?.id === "string" && typeof value.operatorId === "string" ? value : null;
  } catch { return null; }
}

const selection = readSelection();
export const systemProfileId = selection?.id;
export const systemProfileOperator = selection?.operatorId;

let switching = false;
export function switchSystemProfile(id?: string, operatorId?: string) {
  if (switching) return;
  if (id && operatorId) sessionStorage.setItem(key, JSON.stringify({ id, operatorId }));
  else sessionStorage.removeItem(key);
  switching = true;
  location.replace("/");
}

export function profileStorageKey(key: string) {
  return systemProfileOperator ? `${key}:${systemProfileOperator}` : key;
}

export function profileHeaders(): Record<string, string> {
  return systemProfileId ? { [systemProfileHeader]: systemProfileId } : {};
}

export function profileContentUrl(path: string) {
  if (!systemProfileId || !path.startsWith("/") || path.startsWith("//")) return path;
  const url = new URL(path, location.origin);
  if (!/^\/(media\/[^/]+|api\/storage\/content\/[^/]+|api\/(?:materials\/[^/]+|storage\/[^/]+\/card)\/(?:cover|content))$/.test(url.pathname))
    return path;
  url.searchParams.set("systemProfile", systemProfileId);
  return url.pathname + url.search + url.hash;
}

export async function profileFetch(input: string | URL | Request, init?: RequestInit) {
  if (!systemProfileId) return fetch(input, init);
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin !== location.origin ||
      !/^\/(?:api\/(?!auth(?:\/|$)|health$|integrations(?:\/|$))|media\/)/.test(url.pathname))
    return fetch(request);
  request.headers.set(systemProfileHeader, systemProfileId);
  const response = await fetch(request);
  if (response.status === 401) switchSystemProfile();
  return response;
}
