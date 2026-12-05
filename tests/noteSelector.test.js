const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const express = require("express");
const AdmZip = require("adm-zip");
const { chromium } = require("playwright-core");
const { createCompanyCatalog, installCompanyRoutes } = require("../src/companyCatalog");
const { installAuth } = require("../src/authRoutes");
const { installFiscalArchiveRoutes } = require("../src/fiscalXmlArchive");
const { identifyDownloadedNote, readNoteInventory, installNoteInventoryRoutes } = require("../src/noteInventory");
const a = { id: "a", legalName: "Odonto Marques", cnpj: "14078646000104" };
const b = { id: "b", legalName: "Empresa B", cnpj: "14078646000368" };
const c = { id: "c", legalName: "Sem notas", cnpj: "14078646000449" };
const xml = (cnpj, model = "55") => `<nfeProc><NFe><infNFe><ide><mod>${model}</mod></ide><emit><CNPJ>${cnpj}</CNPJ></emit><dest><CNPJ>${c.cnpj}</CNPJ></dest></infNFe></NFe><protNFe><infProt><cStat>100</cStat></infProt></protNFe></nfeProc>`;
test("inventory lists registered emitters by downloaded type and ignores drafts, summaries and invalid XML", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "note-inventory-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, "nested"));
  await fs.writeFile(path.join(directory, "nested", "nfe.xml"), xml(a.cnpj));
  await fs.writeFile(path.join(directory, "nfc.xml"), xml(b.cnpj, "65"));
  await fs.writeFile(path.join(directory, "other.xml"), xml("00000000000000"));
  await fs.writeFile(path.join(directory, "invalid.xml"), "broken");
  const result = await readNoteInventory({ companies: [a, b, c], downloadsDir: directory });
  assert.deepEqual(result.companies.map(({ id, notes }) => ({ id, notes })), [{ id: "a", notes: { nfe: 1, nfs: 0, nfc: 0 } }, { id: "b", notes: { nfe: 0, nfs: 0, nfc: 1 } }]);
  assert.equal(identifyDownloadedNote(xml(a.cnpj).replace("<cStat>100", "<cStat>110")), null);
  assert.equal(identifyDownloadedNote(`<resNFe><CNPJ>${a.cnpj}</CNPJ></resNFe>`), null);
  assert.equal(identifyDownloadedNote(`<Rps><CNPJ>${a.cnpj}</CNPJ></Rps>`), null);
  assert.deepEqual(identifyDownloadedNote(`<CompNfse><Nfse><InfNfse><Numero>1</Numero><PrestadorServico><IdentificacaoPrestador><Cnpj>${a.cnpj}</Cnpj></IdentificacaoPrestador></PrestadorServico></InfNfse></Nfse></CompNfse>`), { cnpj: a.cnpj, type: "nfs" });
  assert.deepEqual(identifyDownloadedNote(`<NFSe><infNFSe><nNFSe>1</nNFSe><emit><CNPJ>${a.cnpj}</CNPJ></emit></infNFSe></NFSe>`), { cnpj: a.cnpj, type: "nfs" });
  await fs.rm(path.join(directory, "nested", "nfe.xml"));
  assert.equal((await readNoteInventory({ companies: [a], downloadsDir: directory })).companies.length, 0);
});

test("note selector shares company and opens NF-e even without downloaded XML", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "note-selector-"));
  const downloads = path.join(directory, "downloads"); await fs.mkdir(downloads);
  await fs.writeFile(path.join(downloads, "a.xml"), xml(a.cnpj).replace("</ide>", "<dhEmi>2026-11-01T12:00:00-03:00</dhEmi></ide>"));
  const nfcKey = "29261114078646000368650010000000011000000010";
  await fs.writeFile(path.join(downloads, "b.xml"), xml(b.cnpj, "65")
    .replace("</ide>", "<dhEmi>2026-11-01T12:00:00-03:00</dhEmi></ide>")
    .replace("<cStat>100</cStat>", `<cStat>100</cStat><chNFe>${nfcKey}</chNFe>`));
  const app = express(); app.use(express.json());
  const cookie = await require("./helpers/auth").authenticateTestApp(app, directory);
  const calls = [];
  const key = "29261014078646000104550010000000011000000010";
  const secondKey = "29261014078646000104550010000000021000000010";
  const finishLookup = Promise.withResolvers();
  const filePath = path.join(directory, "companies.json");
  await fs.writeFile(filePath, JSON.stringify({ companies: [a, b, c], selectedCompanyId: a.id }));
  installAuth(app); app.locals.companyCatalog = createCompanyCatalog({ filePath }); installCompanyRoutes(app);
  app.post("/api/process-items", async (req, res) => {
    assert.deepEqual(req.body.items, [{ key }, { key: secondKey }]);
    calls.push("process");
    res.type("application/x-ndjson");
    const result = { status: "success", key };
    const failed = { status: "error", key: secondKey };
    res.write(JSON.stringify({ type: "result", result, completed: 1, total: 2 }) + "\n");
    await finishLookup.promise;
    const collected = (value) => xml(a.cnpj).replace("</ide>", "<dhEmi>2026-10-01T12:00:00-03:00</dhEmi></ide>")
      .replace("<cStat>100</cStat>", `<cStat>100</cStat><chNFe>${value}</chNFe>`);
    await fs.writeFile(path.join(downloads, "collected.xml"), collected(key));
    await fs.writeFile(path.join(downloads, "not-in-query.xml"), collected("3".repeat(44)));
    res.end(JSON.stringify({ type: "complete", results: [result, failed] }) + "\n");
  });
  installFiscalArchiveRoutes(app, { getDownloadsDir: () => downloads, dataDir: directory, archiveRoot: downloads });
  installNoteInventoryRoutes(app, { getDownloadsDir: () => downloads }); app.use(express.static(path.resolve("public")));
  const server = app.listen(0, "127.0.0.1"); await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + "/api/note-filter")).status, 401);
  const browser = await chromium.launch({ executablePath: path.resolve(".playwright-browsers/chromium_headless_shell-1228/chrome-headless-shell-win64/chrome-headless-shell.exe"), headless: true });
  t.after(async () => { await browser.close(); await new Promise((resolve) => server.close(resolve)); await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const context = await browser.newContext({ viewport: { width: 1052, height: 589 } });
  await context.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=")[1], url: base }]);
  await context.addInitScript(() => {
    window.beeps = 0; window.actions = [];
    window.consultaDanfeDesktop = { isDesktop: true, minimizeWindow() {}, closeWindow() {} };
    window.AudioContext = class {
      currentTime = 0; destination = {};
      async resume() {} async close() {}
      createOscillator() { return { frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, start() { window.beeps++; }, stop() { this.onended?.(); } }; }
      createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
    };
    document.addEventListener("note-filter:request", (event) => window.actions.push(event.detail));
  });
  const page = await context.newPage(); const errors = []; page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(base + "/notas-automaticas");
  await page.waitForFunction(() => document.querySelector('#companySelectLabel').textContent === 'Odonto Marques');
  const icon = page.getByRole("button", { name: "Filtro de notas", exact: true }), popup = page.locator("#notePopover");
  await icon.hover(); await page.waitForFunction(() => document.querySelector('#noteSelectLabel').textContent === 'Odonto Marques');
  const box = await popup.boundingBox(); await page.mouse.move(box.x + 70, box.y + 65, { steps: 25 });
  assert.equal(await popup.isVisible(), true);
  for (const selector of ['.note-hover-bridge', '#notePopover', '[data-note-type]']) assert.equal(await page.locator(selector).first().evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-app-region')), 'no-drag');
  await page.locator('[data-note-type="nfc"]').click({ force: true });
  await page.waitForFunction(() => window.beeps === 1);
  assert.equal(await page.evaluate(() => window.actions.length), 0);
  await page.locator('[data-note-type="nfe"]').click();
  await page.getByRole("heading", { name: "NF-e", exact: true }).waitFor();
  assert.equal(await page.locator("#nfeCompany").textContent(), a.legalName);
  await page.locator("#nfeArchiveMonth").fill("2026-11");
  const zip = page.waitForEvent("download");
  await page.getByRole("button", { name: "Baixar XMLs de NF-e (ZIP)" }).click();
  assert.equal((await zip).suggestedFilename(), "xml-nfe-2026-11.zip");
  await icon.hover();
  await page.locator('#noteSelectButton').click(); assert.equal(await page.locator('#noteOptions button').count(), 3);
  await page.getByRole('option', { name: 'Empresa B', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#companySelectLabel').textContent === 'Empresa B');
  await page.locator('[data-note-type="nfc"]').click();
  assert.equal(await page.evaluate(() => window.actions[0].company.id), 'b');
  await page.locator("#nfceArchiveMonth").fill("2026-11");
  await page.getByRole("button", { name: "Consultar NFC-e no acervo" }).click();
  await page.getByText("1 XML(s) de NFC-e encontrado(s) no acervo.", { exact: true }).waitFor();
  const [nfcZip] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Baixar XMLs de NFC-e (ZIP)" }).click()
  ]);
  assert.deepEqual(new AdmZip(await nfcZip.path()).getEntries().map((entry) => path.basename(entry.entryName)), [nfcKey + ".xml"]);
  await icon.click();
  await page.locator('[data-note-type="nfe"]').focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement.id === "nfeTitle");
  assert.equal(await page.locator("#nfeCompany").textContent(), b.legalName);
  await icon.click();
  const artifacts = path.resolve('tmp-note-selector'); await fs.mkdir(artifacts, { recursive: true });
  await popup.screenshot({ path: path.join(artifacts, 'note-popup.png'), omitBackground: true });
  await page.setViewportSize({ width: 480, height: 400 }); await icon.hover();
  const small = await popup.boundingBox(), panel = await page.locator('.automatic-notes-panel').boundingBox();
  assert.ok(small.y >= panel.y && small.y + small.height <= panel.y + panel.height);
  assert.ok(small.x + small.width <= panel.x + panel.width);
  await page.getByRole('button', { name: 'Calendário', exact: true }).hover(); assert.equal(await popup.isVisible(), false);
  await fs.rm(path.join(downloads, 'a.xml')); await fs.rm(path.join(downloads, 'b.xml'));
  await icon.hover();
  await page.getByText("Esta empresa ainda não tem notas baixadas.").waitFor();
  assert.equal(await page.locator("#noteSelectLabel").textContent(), b.legalName);
  await page.locator("#noteSelectButton").click();
  await page.locator("#noteOptions").getByRole("option", { name: c.legalName, exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#companySelectLabel").textContent === "Sem notas");
  await page.locator('[data-note-type="nfe"]').click();
  await page.waitForFunction(() => document.activeElement.id === "nfeTitle");
  assert.equal(await page.locator("#nfeCompany").textContent(), c.legalName);
  await page.route("**/api/key-sheet-keys?*", (route) => {
    calls.push("keys");
    return route.fulfill({ json: { keys: calls.includes("captcha") ? [key, secondKey] : [] } });
  });
  await page.route("**/api/key-sheets?*", (route) => route.fulfill({ json: { jobs: [], sheets: [] } }));
  await page.route("**/api/key-collections", (route) => {
    assert.deepEqual(route.request().postDataJSON(), { companyId: "c", from: "2026-10-01", to: "2026-10-31" });
    calls.push("start");
    return route.fulfill({ json: { id: "job", status: "queued" } });
  });
  await page.route("**/api/key-collections/job", (route) => {
    if (!calls.includes("captcha")) return route.fulfill({ json: { id: "job", status: "awaiting_captcha", challenge: { token: "challenge", image: "data:image/png;base64," } } });
    calls.push("poll");
    return route.fulfill({ json: { id: "job", status: "completed" } });
  });
  await page.route("**/api/key-collections/job/captcha", (route) => {
    assert.deepEqual(route.request().postDataJSON(), { token: "challenge", answer: "ABC123" });
    calls.push("captcha");
    return route.fulfill({ json: { ok: true } });
  });
  await page.locator("#nfeArchiveMonth").fill("2026-10");
  await page.getByRole("button", { name: "Consultar NF-e", exact: true }).click();
  await page.getByLabel("Código da imagem", { exact: true }).fill("ABC123");
  await page.getByRole("button", { name: "Confirmar código" }).click();
  try {
    await page.getByText("1 de 2 processadas · 50%", { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await page.getByRole("progressbar").getAttribute("value"), "1");
  } finally {
    finishLookup.resolve();
  }
  await page.locator("#nfeProgress").waitFor({ state: "hidden" });
  const [automaticZip] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Baixar XMLs de NF-e (ZIP)" }).click()
  ]);
  assert.equal(automaticZip.suggestedFilename(), "xml-nfe-2026-10.zip");
  assert.deepEqual(new AdmZip(await automaticZip.path()).getEntries().map((entry) => path.basename(entry.entryName)), [key + ".xml"]);
  assert.deepEqual(calls, ["keys", "start", "captcha", "poll", "keys", "process"]);
  await page.mouse.move(470, 390); await page.waitForFunction(() => document.querySelector('#notePopover').hidden);
  await icon.hover();
  await page.getByRole("button", { name: "NFS-e", exact: true }).click();
  await page.getByRole("heading", { name: "NFS-e Nacional" }).waitFor();
  assert.equal(await page.locator("#nfseCompany").textContent(), c.legalName);
  assert.equal(await page.locator("#nfeQueries").isVisible(), false);
  assert.equal(await popup.isVisible(), false);
  await icon.hover();
  await page.getByRole("button", { name: "NF-e", exact: true }).click();
  await page.getByRole("button", { name: "Abrir coleta de chaves NF-e" }).click();
  await page.waitForURL("**/planilhas-chaves");
  await page.waitForFunction(() => document.querySelector("#sheetCompany").value === "c");
  assert.deepEqual(errors, []);
});
