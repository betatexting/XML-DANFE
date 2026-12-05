const querySelections = new Map();

export function rememberFiscalQuery(companyId, type, keys) {
  const id = `fiscal-query:${companyId}:${type}`;
  const selection = [...new Set(keys)];
  querySelections.set(id, selection);
  try { sessionStorage.setItem(id, JSON.stringify(selection)); } catch { /* In-memory session still works. */ }
}

export function fiscalQueryKeys(companyId, type) {
  const id = `fiscal-query:${companyId}:${type}`;
  if (querySelections.has(id)) return querySelections.get(id);
  try { return JSON.parse(sessionStorage.getItem(id)) ?? undefined; } catch { return undefined; }
}

export async function downloadFiscalXml(companyId, type, month, format = "zip", isActive = () => true, keys) {
  const query = new URLSearchParams({ type, month, format });
  const response = await fetch(`/api/companies/${encodeURIComponent(companyId)}/fiscal-xml/archive?${query}`, keys === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keys })
  });
  if (!response.ok) throw Object.assign(new Error((await response.json()).error), { status: response.status });
  const blob = await response.blob();
  if (!isActive()) return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = format === "keys" ? `chaves-${type}-${month}.txt` : `xml-${type}-${month || "todos-os-meses"}.zip`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return Number(response.headers.get("X-Fiscal-Xml-Count") ?? keys?.length ?? 0);
}
