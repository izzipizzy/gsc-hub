// Browser side of /properties/site-groups. Errors come back as text for the UI.

async function call(url: string, method: string, body: unknown): Promise<Response> {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try {
      const j = await r.json();
      if (j?.message) msg = j.message;
    } catch { /* not JSON */ }
    throw new Error(msg);
  }
  return r;
}

export async function createGroup(name: string): Promise<{ id: number; name: string }> {
  const r = await call('/properties/site-groups', 'POST', { name });
  return (await r.json()).group;
}
export const renameGroup = (id: number, name: string) => call('/properties/site-groups', 'PATCH', { id, name });
export const deleteGroup = (id: number) => call('/properties/site-groups', 'DELETE', { id });
export const addToGroup = (group: number, sites: string[]) => call('/properties/site-groups/members', 'POST', { group, sites });
export const removeFromGroup = (group: number, sites: string[]) =>
  call('/properties/site-groups/members', 'DELETE', { group, sites });

/** Fixed placement under (or above) an anchor for a top-layer popover. */
export function placeUnder(anchor: HTMLElement, width = 240): string {
  const rect = anchor.getBoundingClientRect();
  const below = innerHeight - rect.bottom;
  const flip = below < 220 && rect.top > below;
  const left = Math.max(8, Math.min(rect.right - width, innerWidth - width - 8));
  const vertical = flip ? `bottom:${innerHeight - rect.top + 4}px` : `top:${rect.bottom + 4}px`;
  return `position:fixed;inset:auto;margin:0;left:${left}px;${vertical};width:${width}px;max-height:min(360px,80vh)`;
}
