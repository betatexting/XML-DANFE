const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const AdmZip = require("adm-zip");
const { parseXml } = require("./localXml");
const { identifyCte } = require("./cteDistribution");
const { getUserDataDir, getFiscalDownloadsDir } = require("./runtimePaths");
const { storageBase } = require("./storageDirectories");
const { cteDirection, fiscalArchivePath } = require("./fiscalXmlPaths");
const { validateManifestXml } = require("./mdfeDownload");

const types = new Set(["nfe", "nfce", "nfse", "cte", "mdfe"]);
const monthPattern = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const datePattern = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const validDate = (date) => typeof date === "string" && datePattern.test(date) &&
  new Date(date + "T00:00:00Z").toISOString().slice(0, 10) === date;
const child = (node, name) => node?.children.find((item) => item.name === name);
const value = (node, name) => child(node, name)?.text.trim() || "";
const identity = (node) => value(node, "cnpj") || value(node, "cpf");
const calendarDirection = (direction) => direction === "saidas" ? "saida" :
  ["entradas", "tomadas"].includes(direction) ? "entrada" : "";
function descendant(node, name) {
  if (node?.name === name) return node;
  for (const entry of node?.children || []) {
    const found = descendant(entry, name);
    if (found) return found;
  }
}
function identifyExportXml(xml, document, sourceType) {
  const root = parseXml(xml);
  if (["nfeproc", "procnfe"].includes(root.name) && !sourceType) {
    const info = child(child(root, "nfe"), "infnfe");
    const protocol = child(child(root, "protnfe"), "infprot");
    const model = value(child(info, "ide"), "mod");
    if (!["55", "65"].includes(model) || !["100", "150"].includes(value(protocol, "cstat")) ||
        !["emit", "dest"].some((tag) => identity(child(info, tag)) === document)) return null;
    return { type: model === "55" ? "nfe" : "nfce", key: value(protocol, "chnfe"), date: value(child(info, "ide"), "dhemi") || value(child(info, "ide"), "demi"),
      direction: identity(child(info, "emit")) === document ? "saidas" : "entradas" };
  }
  if (root.name === "cteproc" && (!sourceType || sourceType === "cte")) {
    const note = identifyCte(xml, document);
    const info = child(child(root, "cte"), "infcte"), protocol = child(child(root, "protcte"), "infprot");
    if (identity(child(info, "emit")) === document && ["100", "150"].includes(value(protocol, "cstat"))) {
      return { type: "cte", key: value(protocol, "chcte"), date: value(child(info, "ide"), "dhemi"), direction: "saidas" };
    }
    if (note) return { type: "cte", key: note.key, date: note.issuedAt, direction: cteDirection(note.roles) };
  }
  if (root.name === "mdfeproc" && (!sourceType || sourceType === "mdfe")) {
    const info = child(child(root, "mdfe"), "infmdfe"), protocol = child(child(root, "protmdfe"), "infprot");
    if (identity(child(info, "emit")) === document && value(protocol, "cstat") === "100") {
      return { type: "mdfe", key: value(protocol, "chmdfe"), date: value(child(info, "ide"), "dhemi"), direction: "saidas" };
    }
  }
  if (["nfse", "compnfse"].includes(root.name) && (!sourceType || sourceType === "nfse")) {
    const info = descendant(root, "infnfse");
    if (!info || !(value(info, "nnfse") || value(info, "numero"))) return null;
    const dps = child(child(info, "dps"), "infdps");
    const municipalActors = ["prestadorservico", "tomadorservico", "intermediarioservico"]
      .map((tag) => child(info, tag) || descendant(child(info, "declaracaoprestacaoservico"), tag));
    const matches = (tag, index) => identity(child(dps, tag)) === document ||
      ["cnpj", "cpf"].some((id) => descendant(municipalActors[index], id)?.text.trim() === document);
    const direction = identity(child(info, "emit")) === document || matches("prest", 0) ? "saidas" :
      matches("toma", 1) ? "tomadas" : matches("interm", 2) ? "entradas" : "";
    if (sourceType !== "nfse" && !direction) return null;
    const key = Object.values(info.attributes).find(({ local }) => local === "Id")?.value.replace(/^NFS/i, "");
    return { type: "nfse", key, date: value(info, "dhproc") || value(info, "dataemissao") || value(dps, "dhemi"), direction };
  }
  return null;
}

async function* xmlFiles(directory) {
  let entries;
  try { entries = await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  for (const entry of entries) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory() && !["diagnosticos", "diagnostics"].includes(entry.name.toLowerCase())) yield* xmlFiles(filename);
    if (entry.isFile() && /\.xml$/i.test(entry.name)) yield filename;
  }
}

function installFiscalArchiveRoutes(app, { getDownloadsDir, getLegacyDirectories = () => [],
  dataDir = getUserDataDir(), archiveRoot = getFiscalDownloadsDir(), legacyArchiveRoot, getNfeCalendarEvidence }) {
  async function exportArchive(req, res) {
    res.setHeader("Cache-Control", "no-store");
    try {
      const { type = "all", month = "", format = "zip", from, to } = req.query;
      const requestedKeys = req.method === "POST" ? req.body?.keys : undefined;
      if (req.method === "POST" && (!Array.isArray(requestedKeys) || requestedKeys.some((key) =>
        typeof key !== "string" || !/^\d{44}(?:\d{6})?$/.test(key)))) {
        return res.status(400).json({ error: "Informe as chaves dos XMLs da consulta." });
      }
      const selection = requestedKeys && new Set(requestedKeys);
      if (selection?.size === 0) return res.status(404).json({ error: "A consulta não retornou XMLs para baixar." });
      if ((type !== "all" && !types.has(type)) || typeof month !== "string" || (month && !monthPattern.test(month))) {
        return res.status(400).json({ error: "Selecione um tipo fiscal e um mês válidos." });
      }
      const listKeys = format === "selection" && req.method === "GET";
      const summarize = format === "summary" && req.method === "GET";
      const listDocuments = format === "documents" && req.method === "GET";
      const hasPeriod = from !== undefined || to !== undefined;
      if ((summarize || listDocuments || hasPeriod) && (!validDate(from) || !validDate(to) || from > to)) {
        return res.status(400).json({ error: "Informe um intervalo de datas válido." });
      }
      if (format !== "zip" && !listKeys && !summarize && !listDocuments && (format !== "keys" || type !== "mdfe" || !month)) {
        return res.status(400).json({ error: "Selecione uma competência para exportar as chaves de MDF-e." });
      }
      const { companies } = await app.locals.companyCatalog.list();
      const company = companies.find(({ id }) => id === req.params.id);
      if (!company) return res.status(404).json({ error: "Empresa não encontrada." });
      const document = String(company.cnpj || company.document || "").replace(/[.\/\s-]/g, "");
      if (!/^(?:\d{11}|\d{14})$/.test(document)) return res.status(400).json({ error: "Confira o CPF ou CNPJ da empresa." });
      const expected = new Map(), available = new Set(), sourcesStatus = {};
      if (listDocuments && (type === "all" || type === "nfe") && getNfeCalendarEvidence) {
        try {
          const evidence = await getNfeCalendarEvidence({ companyId: company.id, from, to });
          sourcesStatus.nfe = { completeAt: evidence.completeAt, jobId: evidence.jobId };
          for (const note of evidence.documents) expected.set(`nfe:${note.key}`, note);
        } catch { sourcesStatus.nfe = { error: "A lista de chaves da SEFAZ-BA está indisponível." }; }
      }
      if (listDocuments && (type === "all" || type === "cte")) {
        try {
          const { documents } = JSON.parse(await fs.readFile(path.join(dataDir, "cte-distribution", document, "state.json"), "utf8"));
          for (const note of documents) {
            const date = note.issuedAt?.slice(0, 10);
            if (!date || date < from || date > to || !/^\d{44}$/.test(note.key)) continue;
            expected.set(`cte:${note.key}`, {
              type: "cte", key: note.key, direction: calendarDirection(cteDirection(note.roles))
            });
          }
          sourcesStatus.cte = { historical: true };
        } catch (error) {
          if (error.code !== "ENOENT") sourcesStatus.cte = { error: "O histórico do CT-e está indisponível." };
        }
      }
      const roots = [...new Set([getDownloadsDir(), archiveRoot, ...getLegacyDirectories()].map(storageBase))];
      const sources = roots.map((directory) => [directory, null]);
      for (const sourceType of ["nfse", "cte", "mdfe"]) {
        if (type !== "all" && type !== sourceType) continue;
        for (const root of [archiveRoot, legacyArchiveRoot].filter(Boolean)) {
          sources.push([path.join(root, document, sourceType), sourceType]);
        }
      }
      for (const sourceType of ["cte", "nfse", "mdfe"]) {
        if (type === "all" || type === sourceType) sources.push([path.join(dataDir, sourceType + "-distribution", document), sourceType]);
      }
      const zip = format === "zip" ? new AdmZip() : null;
      const added = new Set();
      const includedKeys = new Set();
      const availableMonths = new Set();
      const counts = {};
      const documents = [];
      for (const [directory, sourceType] of sources) {
        for await (const file of xmlFiles(directory)) {
          let buffer;
          try {
            if ((await fs.stat(file)).size > 12 * 1024 * 1024) continue;
            buffer = await fs.readFile(file);
          } catch (error) {
            if (error.code === "ENOENT") continue;
            throw error;
          }
          let note;
          try {
            const xml = buffer.toString("utf8");
            note = identifyExportXml(xml, document, sourceType);
            if (!note && selection && type === "mdfe" && document.length === 14) {
              const key = file.match(/(\d{44})\.xml$/i)?.[1];
              if (key && selection.has(key) && key.slice(6, 14) === document.slice(0, 8)) {
                note = identifyExportXml(xml, key.slice(6, 20), sourceType);
              }
            }
          }
          catch { continue; }
          if (!note || (type !== "all" && note.type !== type) || (selection && !selection.has(note.key))) continue;
          const identity = `${note.type}:${note.key}`;
          if (listDocuments && expected.has(identity)) available.add(identity);
          if (format === "keys") {
            try { validateManifestXml(buffer, note.key); }
            catch { continue; }
          }
          const issuedMonth = note.date.slice(0, 7);
          if (monthPattern.test(issuedMonth)) availableMonths.add(issuedMonth);
          if (month && issuedMonth !== month) continue;
          const issuedDate = note.date.slice(0, 10);
          if (hasPeriod && (!datePattern.test(issuedDate) || issuedDate < from || issuedDate > to)) continue;
          if (listKeys) {
            if (/^\d{44}(?:\d{6})?$/.test(note.key || "")) added.add(note.key);
            continue;
          }
          if (selection && includedKeys.has(note.key)) continue;
          includedKeys.add(note.key);
          if (format === "keys") {
            added.add(note.key);
            continue;
          }
          if (listDocuments) {
            if (!/^\d{44}(?:\d{6})?$/.test(note.key || "")) continue;
            if (added.has(identity)) continue;
            added.add(identity);
            documents.push({ type: note.type, key: note.key, direction: calendarDirection(note.direction) });
            continue;
          }
          const key = /^\d{44}(?:\d{6})?$/.test(note.key || "") ? note.key : createHash("sha256").update(buffer).digest("hex");
          const name = fiscalArchivePath({ document, ...note, filename: key });
          if (added.has(name)) continue;
          if (summarize) counts[note.type] = (counts[note.type] || 0) + 1;
          else zip.addFile(name, buffer);
          added.add(name);
        }
      }
      if (listKeys) return res.json({ keys: [...added] });
      if (summarize) return res.json({ total: added.size, counts });
      if (listDocuments) {
        for (const [identity, note] of expected) {
          if (!added.has(identity)) documents.push({ ...note, missing: !available.has(identity) });
        }
        return res.json({ documents, sources: sourcesStatus });
      }
      if (!added.size) {
        const months = [...availableMonths].sort().reverse();
        const periods = months.map((value) => `${value.slice(5)}/${value.slice(0, 4)}`);
        const error = selection ? "Nenhum XML da consulta está disponível para os filtros selecionados." :
          periods.length ? `Nenhum XML no mês selecionado. Meses disponíveis: ${periods.join(", ")}.` :
          "Nenhum XML salvo corresponde à empresa e aos filtros selecionados.";
        return res.status(404).json({ error, availableMonths: months });
      }
      if (format === "keys") {
        return res.attachment(`chaves-mdfe-${month}.txt`).type("text/plain").send([...added].sort().join("\r\n") + "\r\n");
      }
      if (selection) res.setHeader("X-Fiscal-Xml-Count", String(includedKeys.size));
      res.attachment(`xml-${type}-${month || "todos-os-meses"}.zip`).type("application/zip").send(zip.toBuffer());
    } catch {
      res.status(500).json({ error: "Não foi possível exportar os documentos fiscais salvos." });
    }
  }
  const endpoint = "/api/companies/:id/fiscal-xml/archive";
  app.get(endpoint, exportArchive);
  app.post(endpoint, exportArchive);
}

module.exports = { installFiscalArchiveRoutes, identifyExportXml };
