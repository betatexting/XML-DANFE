const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const express = require("express");
const { chromium } = require("playwright-core");
const { installAuth } = require("../src/authRoutes");
const { createCompanyCatalog, installCompanyRoutes } = require("../src/companyCatalog");

test("calendar model handles real weekdays, leap centuries and Bahia date boundaries", async () => {
  const { calendarMonth, calendarToday, selectCalendarDate, calendarQueryPeriod, companyCalendarPeriod } = await import("../public/calendar-period-model.mjs");
  assert.equal(calendarMonth(2026, 1).firstWeekday, 4);
  assert.equal(calendarMonth(2026, 2).weeks, 4);
  assert.equal(calendarMonth(2026, 2).days, 28);
  assert.equal(calendarMonth(2026, 8).weeks, 6);
  assert.equal(calendarMonth(2026, 8).firstWeekday, 6);
  assert.equal(calendarMonth(2028, 2).days, 29);
  assert.equal(calendarMonth(1900, 2).days, 28);
  assert.equal(calendarMonth(2000, 2).days, 29);
  assert.equal(calendarMonth(2100, 2).days, 28);
  for (const [year, month] of [[2026, 1], [2026, 8], [2028, 2], [2027, 12]]) {
    const model = calendarMonth(year, month), dates = model.cells.filter(Boolean);
    assert.equal(dates.length, model.days);
    assert.equal(dates[0].day, 1);
    assert.equal(dates.at(-1).day, model.days);
    assert.equal(new Set(dates.map((cell) => cell.date)).size, model.days);
  }
  assert.deepEqual(calendarToday(new Date("2026-11-20T01:30:00Z")), { year: 2026, month: 11, day: 19 });
  assert.throws(() => calendarMonth(2026, 13));
  let period = { year: 2026, month: 11, startDate: null, endDate: null };
  assert.deepEqual(calendarQueryPeriod(period), { year: 2026, month: 11, startDate: "2026-11-01", endDate: "2026-11-30", mode: "month", available: true });
  assert.equal(calendarQueryPeriod(period, "2026-11-19").endDate, "2026-11-19");
  period = selectCalendarDate(period, "2026-11-15");
  period = selectCalendarDate(period, "2026-11-05");
  assert.equal(period.startDate, "2026-11-05"); assert.equal(period.endDate, "2026-11-15");
  period = selectCalendarDate(period, "2026-11-08");
  assert.equal(period.startDate, "2026-11-08"); assert.equal(period.endDate, null);
  period = selectCalendarDate(period, "2026-11-08");
  assert.equal(calendarQueryPeriod(period).mode, "month");
  assert.throws(() => selectCalendarDate(period, "2026-10-31"));
  const now = new Date("2026-11-19T15:00:00Z");
  assert.equal(companyCalendarPeriod(period, null, now).available, true);
  assert.equal(companyCalendarPeriod(period, null, now).processedEndDate, null);
  assert.equal(companyCalendarPeriod(period, { lastCompletedQueryAt: "2026-10-31T15:00:00Z" }, now).lastCompletedDate, "2026-10-31");
  assert.equal(companyCalendarPeriod(period, { lastCompletedQueryAt: "2026-10-31T15:00:00Z" }, now).processedEndDate, null);
  assert.equal(companyCalendarPeriod(period, { lastCompletedQueryAt: "2026-11-20T15:00:00Z" }, now).processedEndDate, null);
  assert.equal(companyCalendarPeriod(period, { lastCompletedQueryAt: "2026-11-18T01:00:00Z" }, now).processedEndDate, "2026-11-17");
  assert.equal(companyCalendarPeriod({ ...period, month: 10 }, null, now).endDate, "2026-10-31");
  const afterLastQuery = companyCalendarPeriod({ ...period, startDate: "2026-11-18", endDate: "2026-11-19" }, { lastCompletedQueryAt: "2026-11-17T15:00:00Z" }, now);
  assert.equal(afterLastQuery.available, true);
  assert.equal(afterLastQuery.startDate, "2026-11-18");
  assert.equal(afterLastQuery.endDate, "2026-11-19");
  assert.equal(afterLastQuery.processedEndDate, null);
});

test("calendar popup selects inclusive dates and searches the processed archive without external lookup", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "calendar-ui-"));
  const app = express(); app.use(express.json());
  const cookie = await require("./helpers/auth").authenticateTestApp(app, directory);
  const company = { id: "company-a", legalName: "Empresa de teste", cnpj: "14078646000104", lastCompletedQueryAt: "2026-11-15T15:00:00Z" };
  const filePath = path.join(directory, "companies.json");
  await fs.writeFile(filePath, JSON.stringify({ companies: [company], selectedCompanyId: company.id }));
  installAuth(app); app.locals.companyCatalog = createCompanyCatalog({ filePath }); installCompanyRoutes(app);
  const periods = [];
  app.get("/api/companies/:id/fiscal-xml/archive", (req, res) => {
    periods.push({ id: req.params.id, ...req.query });
    res.json({ documents: req.params.id === company.id ? [
      { type: "nfse", key: "5".repeat(50), direction: "saida" },
      { type: "nfe", key: "1".repeat(44), direction: "entrada" },
      { type: "cte", key: "2".repeat(44), direction: "saida" },
      { type: "nfe", key: "3".repeat(44), direction: "saida" },
      { type: "nfce", key: "7".repeat(44), direction: "saida" },
      { type: "mdfe", key: "8".repeat(44), direction: "saida" }
    ] : [] });
  });
  app.use(express.static(path.resolve("public")));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const browser = await chromium.launch({ executablePath: path.resolve(".playwright-browsers/chromium_headless_shell-1228/chrome-headless-shell-win64/chrome-headless-shell.exe"), headless: true });
  t.after(async () => { await browser.close(); await new Promise((resolve) => server.close(resolve)); await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const context = await browser.newContext({ viewport: { width: 1052, height: 589 } });
  const base = `http://127.0.0.1:${server.address().port}`;
  await context.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=")[1], url: base }]);
  await context.addInitScript(() => { window.consultaDanfeDesktop = { isDesktop: true, minimizeWindow() {}, closeWindow() {} }; });
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date("2026-11-19T15:00:00Z"));
  const errors = [], queries = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => { if (request.url().includes("/api/process")) queries.push(request.url()); });
  await page.goto(base + "/notas-automaticas");
  await page.waitForFunction(() => document.querySelector("#companySelectLabel").textContent === "Empresa de teste");
  const icon = page.getByRole("button", { name: "Calendário", exact: true });
  const popup = page.locator("#calendar_period_selector");
  await icon.hover();
  assert.equal(await popup.isVisible(), true);
  assert.equal(await page.locator(".calendar-weekdays").textContent().then((s) => s.replace(/\s/g, "")), "DSTQQSS");
  assert.equal(await page.locator(".calendar-day").count(), 30);
  assert.equal(await page.getByRole("button", { name: "Mês", exact: true }).textContent(), "Nov");
  assert.equal(await page.locator('.calendar-day[aria-current="date"]').textContent(), "19");
  assert.equal(await page.locator('.calendar-day:not(:disabled)').count(), 30);
  assert.match(await page.locator('#calendarPeriodMessage').textContent(), /15\/11\/2026/);
  await page.evaluate(() => {
    window.initialCalendarRequest = null;
    document.addEventListener("calendar-period:search", (event) => window.initialCalendarRequest = event.detail, { once: true });
  });
  await page.locator('#calendarSearchButton').click();
  assert.equal(await page.evaluate(() => window.initialCalendarRequest.period.endDate), "2026-11-30");
  assert.equal(await page.evaluate(() => window.initialCalendarRequest.period.processedEndDate), "2026-11-15");
  await page.locator('[data-date="2026-11-25"]').click();
  await page.locator('[data-date="2026-11-10"]').click();
  assert.equal(await page.locator('.calendar-day[aria-pressed="true"]').count(), 16);
  assert.match(await page.locator('#calendarPeriodMessage').textContent(), /Última busca concluída.*15\/11\/2026/);
  await page.evaluate(() => document.addEventListener("calendar-period:search", (event) => window.rangeRequest = event.detail, { once: true }));
  await page.locator('#calendarSearchButton').click();
  assert.equal(await page.evaluate(() => window.rangeRequest.period.startDate), "2026-11-10");
  assert.equal(await page.evaluate(() => window.rangeRequest.period.endDate), "2026-11-25");
  assert.equal(await page.evaluate(() => window.rangeRequest.period.processedEndDate), "2026-11-15");
  await page.locator("#calendarPeriodResult").filter({ hasText: "4 com XML" }).waitFor();
  assert.deepEqual(periods.slice(0, 2), [
    { id: company.id, format: "documents", from: "2026-11-01", to: "2026-11-19" },
    { id: company.id, format: "documents", from: "2026-11-10", to: "2026-11-19" }
  ]);
  await page.setViewportSize({ width: 480, height: 400 });
  await icon.hover();
  const currentBox = await popup.boundingBox(), currentPanel = await page.locator('.automatic-notes-panel').boundingBox();
  assert.ok(currentBox.y >= currentPanel.y && currentBox.y + currentBox.height <= currentPanel.y + currentPanel.height);
  await fs.mkdir(path.resolve('tmp-calendar-selector'), { recursive: true });
  await page.screenshot({ path: path.resolve('tmp-calendar-selector/current-month-warning.png'), omitBackground: true });
  await page.setViewportSize({ width: 1052, height: 589 });
  assert.equal(JSON.parse(await fs.readFile(filePath, "utf8")).companies[0].lastCompletedQueryAt, company.lastCompletedQueryAt);
  await fs.writeFile(filePath, JSON.stringify({ companies: [company, { id: "company-b", legalName: "Outra empresa" }], selectedCompanyId: company.id }));
  await page.evaluate(async () => {
    const { companyContext } = await import("/company-context.js");
    await companyContext.refresh(); await companyContext.select("company-b");
  });
  assert.equal(await page.locator('.calendar-day:not(:disabled)').count(), 30);
  assert.equal(await page.locator('#calendarSearchButton').isDisabled(), false);
  await page.locator('[data-date="2026-11-30"]').click();
  assert.equal(await page.locator('[data-date="2026-11-30"]').getAttribute('aria-pressed'), 'true');
  assert.match(await page.locator('#calendarPeriodMessage').textContent(), /Nenhuma busca concluída/);
  await page.evaluate(async () => (await import("/company-context.js")).companyContext.select("company-a"));
  assert.equal(await page.locator('.calendar-day:not(:disabled)').count(), 30);
  for (const selector of [".calendar-hover-bridge", "#calendar_period_selector", ".calendar-day", ".calendar-select-button", ".calendar-select-options"]) assert.equal(await page.locator(selector).first().evaluate((node) => getComputedStyle(node).getPropertyValue("-webkit-app-region")), "no-drag");
  const box = await popup.boundingBox();
  await page.mouse.move(box.x + 80, box.y + 50, { steps: 25 });
  assert.equal(await popup.isVisible(), true);
  async function choose(label, option) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  }
  await choose("Ano", "2028"); await choose("Mês", "Fevereiro");
  assert.equal(await page.locator(".calendar-day").count(), 29);
  assert.equal(await page.locator("#calendarDays > :first-child").getAttribute("class"), "calendar-empty");
  await page.locator('[data-date="2028-02-29"]').click();
  assert.equal(await page.locator('[data-date="2028-02-29"]').getAttribute("aria-pressed"), "true");
  await page.evaluate(() => {
    window.calendarRequests = [];
    document.addEventListener("calendar-period:search", (event) => window.calendarRequests.push(event.detail));
  });
  await page.getByRole("button", { name: "Buscar", exact: true }).click();
  const [request] = await page.evaluate(() => window.calendarRequests);
  assert.deepEqual(request.period, { year: 2028, month: 2, startDate: "2028-02-29", endDate: "2028-02-29", mode: "range", available: true });
  assert.equal(request.company.id, company.id);
  await page.locator('[data-date="2028-02-10"]').click();
  assert.equal(await page.locator('.calendar-day[aria-pressed="true"]').count(), 20);
  await page.getByRole("button", { name: "Buscar", exact: true }).click();
  assert.equal(await page.evaluate(() => window.calendarRequests.at(-1).period.startDate), "2028-02-10");
  assert.equal(await page.evaluate(() => window.calendarRequests.at(-1).period.endDate), "2028-02-29");
  await choose("Ano", "2026");
  assert.equal(await page.locator(".calendar-day").count(), 28);
  assert.equal(await page.locator('.calendar-day[aria-pressed="true"]').count(), 0);
  const artifacts = path.resolve("tmp-calendar-selector"); await fs.mkdir(artifacts, { recursive: true });
  const febBox = await popup.boundingBox(); await page.mouse.move(febBox.x + 5, febBox.y + 5);
  await popup.screenshot({ path: path.join(artifacts, "february-2026.png"), omitBackground: true });
  await choose("Mês", "Agosto");
  assert.equal(await page.locator("#calendarDays > *").count(), 42);
  await page.setViewportSize({ width: 480, height: 400 });
  await icon.hover();
  const small = await popup.boundingBox(), panel = await page.locator(".automatic-notes-panel").boundingBox();
  assert.ok(small.y >= panel.y && small.y + small.height <= panel.y + panel.height);
  assert.ok(small.x + small.width <= panel.x + panel.width);
  await page.screenshot({ path: path.join(artifacts, "six-weeks-small-window.png"), omitBackground: true });
  await page.getByRole("button", { name: "Empresas", exact: true }).hover();
  assert.equal(await popup.isVisible(), false);
  await icon.hover();
  assert.equal(await page.locator("#companyPopover").isVisible(), false);
  await page.mouse.move(470, 390);
  await page.waitForFunction(() => document.querySelector("#calendar_period_selector").hidden);
  await page.setViewportSize({ width: 1052, height: 589 });
  await icon.hover();
  await page.getByRole("button", { name: "Buscar", exact: true }).click();
  await page.locator("#calendarPeriodResult").filter({ hasText: "4 com XML" }).waitFor();
  await page.mouse.move(900, 500);
  await page.waitForFunction(() => document.querySelector("#calendar_period_selector").hidden);
  const table = page.getByRole("table", { name: "XMLs do período" });
  assert.deepEqual(await page.locator("#calendarResultType option").allTextContents(), ["Todos os tipos", "NF-e", "NFS-e", "CT-e"]);
  const keys = () => table.locator("tbody td:nth-child(2)").allTextContents();
  const byType = table.getByRole("button", { name: "Tipo de nota" });
  const byDirection = table.getByRole("button", { name: "Entrada / Saída" });
  await byType.click();
  assert.deepEqual(await keys(), ["2".repeat(44), "1".repeat(44), "3".repeat(44), "5".repeat(50)]);
  await byDirection.click();
  assert.deepEqual(await keys(), ["1".repeat(44), "2".repeat(44), "3".repeat(44), "5".repeat(50)]);
  await page.getByLabel("Tipo de nota", { exact: true }).selectOption("nfe");
  assert.deepEqual(await keys(), ["1".repeat(44), "3".repeat(44)]);
  await byDirection.click();
  assert.deepEqual(await keys(), ["3".repeat(44), "1".repeat(44)]);
  await byDirection.click();
  assert.deepEqual(await keys(), ["1".repeat(44), "3".repeat(44)]);
  const searchCompany = page.getByRole("combobox", { name: "Pesquisar empresa" });
  await searchCompany.fill("outra");
  await page.getByRole("option", { name: "Outra empresa", exact: true }).click();
  await page.getByText("Nenhum XML processado no período.", { exact: false }).waitFor();
  assert.equal(await page.getByLabel("Tipo de nota", { exact: true }).inputValue(), "nfe");
  assert.equal(periods.at(-1).id, "company-b");
  assert.equal(periods.at(-1).from, "2026-08-01");
  let officialUpdated = false;
  await page.route("**/api/companies/company-b/fiscal-xml/archive?**", (route) => route.fulfill({ json: {
    documents: officialUpdated ? [{ type: "nfe", key: "6".repeat(44), direction: "entrada", missing: true }] : [],
    sources: { nfe: { completeAt: officialUpdated ? "2026-11-19T15:00:00Z" : null } }
  } }));
  await page.route("**/api/key-collections", (route) => {
    assert.deepEqual(route.request().postDataJSON(), { companyId: "company-b", from: "2026-08-01", to: "2026-08-31" });
    return route.fulfill({ status: 202, json: { id: "calendar-test", status: "queued" } });
  });
  await page.route("**/api/key-collections/calendar-test", (route) => {
    officialUpdated = true;
    return route.fulfill({ json: { status: "completed" } });
  });
  await icon.hover();
  await page.getByRole("button", { name: "Buscar", exact: true }).click();
  const pending = table.locator('tr[data-missing="true"]');
  await pending.waitFor();
  assert.equal(await pending.locator("td:nth-child(2)").textContent(), "6".repeat(44));
  const shadows = await pending.locator("td").evaluateAll((cells) => cells.map((cell) => getComputedStyle(cell).textShadow));
  assert.equal(shadows[0], "none");
  assert.notEqual(shadows[1], "none");
  assert.equal(shadows[2], "none");
  assert.match(await page.locator("#calendarSourceStatus").textContent(), /NF-e conferidas na SEFAZ-BA/);
  assert.deepEqual(queries, []);
  assert.deepEqual(errors, []);
});
