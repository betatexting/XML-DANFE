import { calendarQueryPeriod, calendarToday } from "./calendar-period-model.mjs";

const types = { nfe: "NF-e", nfse: "NFS-e", cte: "CT-e" };
const directions = { entrada: "Entrada", saida: "Saída" };
const searchText = (value) => String(value || "").normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
const readableDate = (date) => date.split("-").reverse().join("/");
const collator = new Intl.Collator("pt-BR");
const terminal = new Set(["completed", "empty", "partial", "failed", "cancelled", "interrupted"]);
const sourceDate = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Bahia", dateStyle: "short", timeStyle: "short" });

export function initializeCalendarResults(companyContext, { onOpen }) {
  const panel = document.querySelector("#calendarResults");
  const companyInput = document.querySelector("#calendarResultCompany");
  const companyOptions = document.querySelector("#calendarCompanyOptions");
  const typeFilter = document.querySelector("#calendarResultType");
  const rows = document.querySelector("#calendarResultRows");
  const status = document.querySelector("#calendarPeriodResult");
  const sourceStatus = document.querySelector("#calendarSourceStatus");
  const refreshOfficial = document.querySelector("#calendarRefreshOfficial");
  const captcha = document.querySelector("#calendarCaptchaForm");
  const captchaAnswer = document.querySelector("#calendarCaptchaAnswer");
  const sortButtons = [...panel.querySelectorAll("[data-calendar-sort]")];
  const sort = { type: 0, direction: 0 };
  let sortPriority = ["type", "direction"];
  let period;
  let documents = [];
  let request;
  let loadedCompany;
  let notice = "";
  let periodLabel = "";
  let challenge;

  function renderRows() {
    const visible = documents.filter((item) => !typeFilter.value || item.type === typeFilter.value);
    visible.sort((a, b) => {
      for (const column of sortPriority) {
        if (!sort[column]) continue;
        const values = column === "type" ? types : directions;
        const left = values[a[column]], right = values[b[column]];
        const order = !left || !right ? Number(!left) - Number(!right) : sort[column] * collator.compare(left, right);
        if (order) return order;
      }
      return 0;
    });
    for (const button of sortButtons) {
      const column = button.dataset.calendarSort;
      button.querySelector("span").textContent = sort[column] === 1 ? " ↑" : sort[column] === -1 ? " ↓" : "";
      const heading = button.closest("th");
      if (sort[column] && sortPriority.find((entry) => sort[entry]) === column) {
        heading.setAttribute("aria-sort", sort[column] === 1 ? "ascending" : "descending");
      } else heading.removeAttribute("aria-sort");
    }
    const result = document.createDocumentFragment();
    for (const item of visible) {
      const row = result.appendChild(document.createElement("tr"));
      if (item.missing) {
        row.dataset.missing = "true";
        row.title = "XML faltante no acervo";
        row.setAttribute("aria-label", `XML faltante · ${item.key}`);
      }
      for (const value of [types[item.type] || item.type, item.key, directions[item.direction] || "—"]) {
        row.insertCell().textContent = value;
      }
    }
    rows.replaceChildren(result);
    const missing = visible.filter((item) => item.missing).length;
    const summary = notice || (visible.length ? `${visible.length - missing} com XML · ${missing} faltante(s)` :
      documents.length ? "Nenhum XML corresponde ao tipo selecionado." : "Nenhum XML processado no período.");
    status.textContent = [periodLabel, summary].filter(Boolean).join(" · ");
  }

  function closePicker() {
    companyOptions.hidden = true;
    companyInput.setAttribute("aria-expanded", "false");
    companyInput.removeAttribute("aria-activedescendant");
    companyInput.value = companyContext.selectedCompany?.legalName || "";
  }
  function showCompanies(phrase = "") {
    const text = searchText(phrase.trim());
    const digits = phrase.replace(/\D/g, "");
    const candidates = companyContext.state.companies.filter((company) =>
      searchText(company.legalName).includes(text) || (digits && (company.cnpj || company.document || "").includes(digits)));
    companyOptions.replaceChildren(...candidates.map((company, index) => {
      const option = document.createElement("button");
      option.type = "button";
      option.id = `calendar-company-option-${index}`;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(company.id === companyContext.selectedCompany?.id));
      option.textContent = [company.legalName, company.cnpj || company.document].filter(Boolean).join(" · ");
      option.addEventListener("click", () => chooseCompany(company));
      return option;
    }));
    if (!candidates.length) {
      const empty = document.createElement("p");
      empty.textContent = "Nenhuma empresa encontrada.";
      companyOptions.append(empty);
    }
    companyInput.removeAttribute("aria-activedescendant");
    companyOptions.hidden = false;
    companyInput.setAttribute("aria-expanded", "true");
  }
  async function chooseCompany(company) {
    closePicker();
    try {
      companyInput.value = company.legalName;
      if (company.id !== companyContext.selectedCompany?.id) await companyContext.select(company.id);
    } catch (error) {
      closePicker();
      notice = error.message;
      renderRows();
    }
  }
  companyInput.addEventListener("focus", () => { companyInput.select(); showCompanies(); });
  companyInput.addEventListener("click", () => { if (companyOptions.hidden) showCompanies(); });
  companyInput.addEventListener("input", () => showCompanies(companyInput.value));
  panel.querySelector(".calendar-company-picker").addEventListener("focusout", (event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) closePicker();
  });
  companyInput.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { closePicker(); return; }
    if (!["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
    if (companyOptions.hidden) showCompanies();
    const options = [...companyOptions.querySelectorAll("button")];
    const current = options.findIndex((option) => option.id === companyInput.getAttribute("aria-activedescendant"));
    if (!options.length) return;
    event.preventDefault();
    if (event.key === "Enter") { options[Math.max(0, current)].click(); return; }
    const index = current < 0 ? (event.key === "ArrowDown" ? 0 : options.length - 1) :
      (current + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
    companyInput.setAttribute("aria-activedescendant", options[index].id);
    options.forEach((option, position) => option.classList.toggle("is-focused", position === index));
    options[index].scrollIntoView({ block: "nearest" });
  });
  typeFilter.addEventListener("change", renderRows);
  for (const button of sortButtons) button.addEventListener("click", () => {
    const column = button.dataset.calendarSort;
    sort[column] = sort[column] === 0 ? 1 : sort[column] === 1 ? -1 : 0;
    sortPriority = [column, ...sortPriority.filter((entry) => entry !== column)];
    renderRows();
  });

  function clearChallenge() {
    challenge = undefined;
    captcha.hidden = true;
    captchaAnswer.value = "";
  }
  async function json(url, signal, body) {
    const response = await fetch(url, body === undefined ? { signal } : {
      signal, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
  }
  captcha.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!challenge) return;
    const current = challenge;
    const submit = captcha.querySelector("button");
    submit.disabled = true;
    try {
      await json(`/api/key-collections/${encodeURIComponent(current.jobId)}/captcha`, request.signal, {
        token: current.token, answer: captchaAnswer.value.trim()
      });
      if (challenge === current) clearChallenge();
    } catch (error) {
      if (challenge === current) sourceStatus.textContent = error.message;
    } finally { submit.disabled = false; }
  });
  refreshOfficial.addEventListener("click", () => load(companyContext.selectedCompany, true));

  async function load(company, force = false) {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    clearChallenge();
    refreshOfficial.disabled = true;
    sourceStatus.textContent = "";
    loadedCompany = company?.id;
    documents = [];
    const query = calendarQueryPeriod(period);
    const today = calendarToday();
    const todayDate = `${today.year}-${String(today.month).padStart(2, "0")}-${String(today.day).padStart(2, "0")}`;
    const end = query.endDate < todayDate ? query.endDate : todayDate;
    periodLabel = `${readableDate(query.startDate)} a ${readableDate(query.endDate)}`;
    if (!company || query.startDate > end) {
      notice = company ? "O intervalo selecionado ainda não começou." : "Selecione uma empresa.";
      renderRows();
      return;
    }
    if (end !== query.endDate) periodLabel += ` (conferência até ${readableDate(end)})`;
    notice = "Consultando os XMLs já processados…";
    renderRows();
    const filters = new URLSearchParams({ format: "documents", from: query.startDate, to: end });
    const archive = `/api/companies/${encodeURIComponent(company.id)}/fiscal-xml/archive?${filters}`;
    const showArchive = (data) => {
      documents = data.documents.filter(({ type }) => Object.hasOwn(types, type));
      notice = "";
      renderRows();
      const nfe = data.sources?.nfe;
      const date = Date.parse(nfe?.completeAt);
      sourceStatus.textContent = [
        Number.isFinite(date) ? `NF-e conferidas na SEFAZ-BA em ${sourceDate.format(date)}` : nfe?.error || "NF-e sem conferência oficial completa no período",
        data.sources?.cte?.historical ? "CT-e pelo histórico oficial já coletado" : "",
        "NFS-e pelo acervo"
      ].filter(Boolean).join(" · ");
      return nfe;
    };
    try {
      const data = await json(archive, controller.signal);
      if (controller.signal.aborted) return;
      const nfe = showArchive(data);
      if (!nfe || nfe.error) return;
      const fresh = Date.now() - Date.parse(nfe.completeAt) < 5 * 60 * 1000;
      if (!force && fresh && !nfe.jobId) return;
      sourceStatus.textContent = "Consultando as chaves de NF-e na SEFAZ-BA…";
      let job = nfe.jobId ? { id: nfe.jobId } : await json("/api/key-collections", controller.signal, {
        companyId: company.id, from: query.startDate, to: end
      });
      while (!controller.signal.aborted && !terminal.has(job.status)) {
        job = await json(`/api/key-collections/${encodeURIComponent(job.id)}`, controller.signal);
        if (controller.signal.aborted) return;
        if (job.challenge && job.challenge.token !== challenge?.token) {
          const image = document.querySelector("#calendarCaptchaImage");
          captcha.hidden = true;
          sourceStatus.textContent = "Carregando a imagem de verificação da SEFAZ-BA…";
          image.src = job.challenge.image;
          await image.decode();
          if (controller.signal.aborted) return;
          challenge = { jobId: job.id, token: job.challenge.token };
          captchaAnswer.value = "";
          captcha.hidden = false;
        } else if (!job.challenge) clearChallenge();
        sourceStatus.textContent = job.challenge ? (job.challenge.attempt > 1
          ? "A SEFAZ-BA recusou o código anterior. Digite o novo código da imagem."
          : "A SEFAZ-BA solicitou o código da imagem.") :
          job.recognizingCaptcha ? "Reconhecendo o código solicitado pela SEFAZ-BA…" : "Consultando as chaves de NF-e na SEFAZ-BA…";
        if (!terminal.has(job.status)) await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (controller.signal.aborted) return;
      clearChallenge();
      const updated = await json(archive, controller.signal);
      if (controller.signal.aborted) return;
      showArchive(updated);
      if (!["completed", "empty"].includes(job.status)) {
        const message = job.code === "captcha_image_unavailable" ? "A SEFAZ-BA enviou a imagem do código em branco. Tente atualizar novamente."
          : `A conferência da SEFAZ-BA ficou incompleta${job.code ? ` (${job.code})` : ""}.`;
        sourceStatus.textContent = `${message} ${sourceStatus.textContent}`;
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      clearChallenge();
      const message = error.name === "SyntaxError" ? "Não foi possível concluir a consulta." : error.message;
      if (notice) notice = message;
      else sourceStatus.textContent = `Conferência oficial indisponível. ${message}`;
      renderRows();
    } finally {
      if (!controller.signal.aborted) refreshOfficial.disabled = false;
    }
  }
  companyContext.subscribe(() => {
    closePicker();
    if (!panel.hidden && period && companyContext.selectedCompany?.id !== loadedCompany) load(companyContext.selectedCompany);
  });
  document.addEventListener("calendar-period:search", ({ detail }) => {
    const { year, month, mode, startDate, endDate } = detail.period;
    period = { year, month, startDate: mode === "month" ? null : startDate, endDate: mode === "month" ? null : endDate };
    onOpen();
    panel.hidden = false;
    closePicker();
    load(detail.company);
  });
  return {
    close() {
      if (panel.hidden) return;
      request?.abort();
      clearChallenge();
      closePicker();
      panel.hidden = true;
    }
  };
}
